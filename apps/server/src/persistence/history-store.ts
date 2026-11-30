import type { Db } from './database.js';
import Database from 'better-sqlite3';
import { prepared } from './statements.js';
import type { PlexMetadata } from '../providers/plex.js';

export type HistoryMedia = {
  serverId: string;
  ratingKey: string;
  libraryId: string;
  title: string;
  type: 'movie' | 'episode';
  durationMs: number;
  year?: number;
  showId?: string;
  showTitle?: string;
  seasonId?: string;
  season?: number;
  episode?: number;
};
export function plexHistoryMedia(serverId: string, item: PlexMetadata): HistoryMedia {
  return { serverId, ratingKey: item.ratingKey, libraryId: item.librarySectionID, title: item.title,
    type: item.type, durationMs: item.duration, year: item.year, showId: item.grandparentRatingKey,
    showTitle: item.grandparentTitle, seasonId: item.parentRatingKey, season: item.parentIndex, episode: item.index };
}
export type HistoryDelivery = 'direct' | 'remux' | 'transcode';
export type HistoryChannel = { type: 'channel'; serverId: 'iptv' | 'custom'; ratingKey: string; title: string; number: number };
export type HistoryTarget = HistoryMedia | HistoryChannel;
export type HistoryAiring = {
  id: string; start: number; end: number; media?: HistoryMedia; delivery?: HistoryDelivery;
  guide?: { title: string; subtitle?: string; category?: string; estimated: true };
};
export type LiveAllocation = { day: string; feedId: string; airing?: HistoryAiring; watchMs: number };
export type HistoryDay = Record<HistoryDelivery, number>;
export type HistoryEnd = 'ended' | 'stopped' | 'replacing' | 'idle' | 'interrupted' | 'revoked' | 'admin';
export type HistorySession = {
  source?: 'plex';
  id: string;
  generation: string;
  media: HistoryTarget;
  accountId: string;
  accountName?: string;
  client: string;
  ip?: string;
  stream: { delivery: HistoryDelivery; video?: string; audio?: string; sourceHeight?: number; sourceWidth?: number; outputHeight?: number; maxHeight?: number };
  startedAt: number;
  observedAt: number;
  positionMs: number;
  watchMs: number;
  end?: HistoryEnd;
};
type Checkpoint = { session: HistorySession; days: ReadonlyMap<string, HistoryDay>; live?: Iterable<LiveAllocation> };
type ResumeRow = Omit<HistorySession, 'media' | 'stream'> & Pick<HistoryMedia, 'serverId' | 'ratingKey'> & { metadata: string; stream: string };
// A movie's or episode's TMDB and TVDB ids (an episode's: its show's), from the title identity.
export type TitleIdsOf = (media: HistoryMedia) => { tmdb: number; tvdb?: number } | undefined;

export class HistoryStore {
  private db?: Db;

  constructor(private appDb: Db, private titleIds: TitleIdsOf = () => undefined) {}

  private connection() {
    // History retries busy writes in the scheduler. Streaming uses the app connection's own timeout.
    if (!this.db) {
      this.db = this.appDb.memory ? this.appDb : new Database(this.appDb.name, { fileMustExist: true, timeout: 5 });
      if (this.db !== this.appDb) this.db.pragma('foreign_keys = ON');
    }
    return this.db;
  }

  close() {
    if (this.db && this.db !== this.appDb) this.db.close();
    this.db = undefined;
  }

  // Clean Up: each account's latest watch of each movie, show and season on this Plex server, in tk.box's player or
  // Plex's own apps. Any time watched counts; channels don't.
  latestWatches(serverId: string) {
    return prepared(this.appDb, `WITH w AS (SELECT m.rating_key AS rk,json_extract(m.metadata,'$.type') AS type,
        json_extract(m.metadata,'$.showId') AS show,json_extract(m.metadata,'$.seasonId') AS season,s.account_id AS account,s.started_at AS at
        FROM history_sessions s JOIN history_media m ON m.id=s.media_id WHERE s.source IN ('vod','plex') AND s.watch_ms>0 AND m.server_id=?)
      SELECT 'movie' AS scope,rk AS ratingKey,account,MAX(at) AS at FROM w WHERE type='movie' GROUP BY rk,account
      UNION ALL SELECT 'show',show,account,MAX(at) FROM w WHERE type='episode' AND show IS NOT NULL GROUP BY show,account
      UNION ALL SELECT 'season',season,account,MAX(at) FROM w WHERE type='episode' AND season IS NOT NULL GROUP BY season,account`)
      .all(serverId) as { scope: 'movie' | 'show' | 'season'; ratingKey: string; account: string; at: number }[];
  }

  // Explore's suggestions: one account's movies and shows on this Plex server, in tk.box's player or Plex's own apps,
  // with the latest watch, how many sessions (episodes count toward their show) and the year (a show's earliest
  // episode's), newest first.
  accountWatches(serverId: string, account: string, limit = 200) {
    return prepared(this.appDb, `WITH w AS (SELECT json_extract(m.metadata,'$.type') AS type,
        CASE WHEN json_extract(m.metadata,'$.type')='movie' THEN m.rating_key ELSE json_extract(m.metadata,'$.showId') END AS rk,
        CASE WHEN json_extract(m.metadata,'$.type')='movie' THEN json_extract(m.metadata,'$.title') ELSE json_extract(m.metadata,'$.showTitle') END AS title,
        json_extract(m.metadata,'$.year') AS year,m.tmdb_id AS tmdb,s.started_at AS at
        FROM history_sessions s JOIN history_media m ON m.id=s.media_id
        WHERE s.source IN ('vod','plex') AND m.server_id=? AND s.account_id=?
          AND (
            s.watch_ms >= 300000
            OR (
              CAST(json_extract(m.metadata,'$.durationMs') AS REAL) > 0
              AND (
                s.watch_ms * 1.0 / CAST(json_extract(m.metadata,'$.durationMs') AS REAL) >= 0.25
                OR s.position_ms * 1.0 / CAST(json_extract(m.metadata,'$.durationMs') AS REAL) >= 0.25
              )
            )
          ))
      SELECT CASE WHEN type='movie' THEN 'movie' ELSE 'show' END AS kind,rk AS ratingKey,MAX(tmdb) AS tmdb,MAX(title) AS title,MIN(year) AS year,MAX(at) AS at,COUNT(*) AS plays
      FROM w WHERE rk IS NOT NULL AND type IN ('movie','episode') GROUP BY kind,rk ORDER BY at DESC LIMIT ?`)
      .all(serverId, account, limit) as { kind: 'movie' | 'show'; ratingKey: string; tmdb: number | null; title: string | null; year: number | null; at: number; plays: number }[];
  }

  // Rows recorded before their title could be identified (the title-ids migration, or Plex's index not yet read), for
  // `identify` to fill. Channels have no title ids.
  unidentified(serverId: string) {
    return (prepared(this.appDb, `SELECT id,rating_key AS ratingKey,metadata FROM history_media
        WHERE server_id=? AND tmdb_id IS NULL AND json_extract(metadata,'$.type') IN ('movie','episode')`)
      .all(serverId) as { id: number; ratingKey: string; metadata: string }[])
      .map(({ id, ratingKey, metadata }) => ({ id, media: { ...JSON.parse(metadata), serverId, ratingKey } as HistoryMedia }));
  }
  // Fills the title ids of the rows `unidentified` returned, where `titleIds` now knows them. Returns how many.
  identify(rows: { id: number; media: HistoryMedia }[]) {
    const db = this.connection(), write = prepared(db, 'UPDATE history_media SET tmdb_id=?,tvdb_id=? WHERE id=? AND tmdb_id IS NULL');
    return db.transaction(() => {
      let filled = 0;
      for (const { id, media } of rows) {
        const ids = this.titleIds(media);
        if (ids) filled += write.run(ids.tmdb, ids.tvdb ?? null, id).changes;
      }
      return filled;
    })();
  }

  // Watch dates saved from the old watch-history service, by scope and rating key; account '' is anyone.
  importedWatches(serverId: string) {
    return (prepared(this.appDb, `SELECT scope,rating_key AS ratingKey,account,at,tmdb_id AS tmdb,tvdb_id AS tvdb FROM history_imported_watches WHERE server_id=?`)
      .all(serverId) as { scope: 'movie' | 'show' | 'season'; ratingKey: string; account: string; at: number; tmdb: number | null; tvdb: number | null }[]);
  }
  // Saved movies and shows with no title ids yet (seasons have none: their show's is the show row's), for
  // `identifyImports` to fill.
  unidentifiedImports(serverId: string) {
    return prepared(this.appDb, `SELECT DISTINCT scope,rating_key AS ratingKey FROM history_imported_watches
        WHERE server_id=? AND tmdb_id IS NULL AND scope IN ('movie','show')`).all(serverId) as { scope: 'movie' | 'show'; ratingKey: string }[];
  }
  identifyImports(serverId: string, rows: { scope: 'movie' | 'show'; ratingKey: string; tmdb: number; tvdb?: number }[]) {
    const db = this.connection(), write = prepared(db, 'UPDATE history_imported_watches SET tmdb_id=?,tvdb_id=? WHERE server_id=? AND scope=? AND rating_key=? AND tmdb_id IS NULL');
    return db.transaction(() => rows.reduce((n, r) => n + write.run(r.tmdb, r.tvdb ?? null, serverId, r.scope, r.ratingKey).changes, 0))();
  }

  recover(since: number): HistorySession[] {
    const db = this.connection();
    return db.transaction(() => {
      prepared(db, "UPDATE history_sessions SET ended_at=observed_at,end_reason='interrupted' WHERE ended_at IS NULL").run();
      const rows = prepared(db, `SELECT s.id,s.generation,CASE WHEN s.source='plex' THEN 'plex' END AS source,s.account_id AS accountId,s.account_name AS accountName,s.client,s.ip,s.started_at AS startedAt,
        s.observed_at AS observedAt,s.position_ms AS positionMs,s.watch_ms AS watchMs,s.end_reason AS end,
        m.server_id AS serverId,m.rating_key AS ratingKey,m.metadata,s.stream
        FROM history_sessions s JOIN history_media m ON m.id=s.media_id
        WHERE s.observed_at>=? AND s.end_reason IN ('interrupted','replacing','idle')
        ORDER BY s.observed_at DESC LIMIT 512`).all(since) as ResumeRow[];
      return rows.map(({ serverId, ratingKey, metadata, stream, ...session }) => ({
        ...session, media: { ...JSON.parse(metadata), serverId, ratingKey }, stream: JSON.parse(stream)
      }));
    })();
  }

  checkpoint(batch: Checkpoint[]) {
    const db = this.connection();
    const media = prepared(db, `INSERT INTO history_media(server_id,rating_key,metadata,tmdb_id,tvdb_id) VALUES(?,?,?,?,?)
      ON CONFLICT(server_id,rating_key,metadata) DO UPDATE SET tmdb_id=COALESCE(history_media.tmdb_id,excluded.tmdb_id),
      tvdb_id=COALESCE(history_media.tvdb_id,excluded.tvdb_id) WHERE history_media.tmdb_id IS NULL AND excluded.tmdb_id IS NOT NULL`);
    const findMedia = prepared(db, 'SELECT id FROM history_media WHERE server_id=? AND rating_key=? AND metadata=?');
    const writeSession = prepared(db, `INSERT INTO history_sessions
      (id,source,account_id,account_name,media_id,client,ip,stream,generation,started_at,observed_at,ended_at,end_reason,watch_ms,position_ms)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      stream=excluded.stream,generation=excluded.generation,observed_at=excluded.observed_at,ended_at=excluded.ended_at,
      end_reason=excluded.end_reason,watch_ms=excluded.watch_ms,position_ms=excluded.position_ms`);
    const writeDay = prepared(db, `INSERT INTO history_days(session_id,day,direct_ms,remux_ms,transcode_ms) VALUES(?,?,?,?,?)
      ON CONFLICT(session_id,day) DO UPDATE SET direct_ms=direct_ms+excluded.direct_ms,
      remux_ms=remux_ms+excluded.remux_ms,transcode_ms=transcode_ms+excluded.transcode_ms`);
    const writeLive = prepared(db, `INSERT INTO history_live_allocations(session_id,day,feed_id,airing_id,media_id,details,watch_ms)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(session_id,day,feed_id,airing_id) DO UPDATE SET watch_ms=watch_ms+excluded.watch_ms`);
    const targetId = (target: HistoryTarget) => {
      const { serverId, ratingKey, ...snapshot } = target;
      const metadata = JSON.stringify(snapshot);
      const ids = target.type === 'channel' ? undefined : this.titleIds(target);
      media.run(serverId, ratingKey, metadata, ids?.tmdb ?? null, ids?.tvdb ?? null);
      return (findMedia.get(serverId, ratingKey, metadata) as { id: number }).id;
    };
    db.transaction(() => {
      for (const { session: s, days, live } of batch) {
        const source = s.source ?? (s.media.type === 'channel' ? s.media.serverId : 'vod');
        writeSession.run(s.id, source, s.accountId, s.accountName ?? null, targetId(s.media), s.client, s.ip ?? null, JSON.stringify(s.stream), s.generation,
          s.startedAt, s.observedAt, s.end ? s.observedAt : null, s.end ?? null, s.watchMs, s.positionMs);
        for (const [day, time] of days) writeDay.run(s.id, day, time.direct, time.remux, time.transcode);
        for (const { day, feedId, airing, watchMs } of live ?? []) {
          const details = airing?.guide && JSON.stringify({ start: airing.start, end: airing.end, guide: airing.guide });
          writeLive.run(s.id, day, feedId, airing?.id ?? '', airing?.media ? targetId(airing.media) : null, details ?? null, watchMs);
        }
      }
    })();
  }
}
