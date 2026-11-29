import { requireThat } from '../errors.js';
import { remoteJson } from './remote-json.js';
import { tmdbImage } from './explore-images.js';
import type { CalendarEpisodeLabel, CalendarEntry } from '../../../../packages/contracts/src/index.js';

// The one TMDB client (ModuleContext.tmdb), with the TMDB key from Admin › Connections: the library, requests, Explore,
// the calendar and Artwork (Collections' search and posters, title pictures) read through it. Answers are kept for a day.
export type TitleKind = 'movie' | 'tv';
export type TitleCard = { tmdb_id: number; title: string; year?: number; poster?: string };
export type TitleMember = { rating_key?: string; tmdb_id?: number; imdb_id?: string; title?: string; year?: number };
type Row = { id?: unknown; title?: unknown; name?: unknown; release_date?: unknown; first_air_date?: unknown; poster_path?: unknown };
const DAY_MS = 86400000, MAX_CACHED = 3000;
type Cached = { until: number; savedAt?: number; data?: unknown; pending?: Promise<unknown> };
type TitleCached = { baseSavedAt: number; notFound: boolean; fields: Map<string, number>; data?: Record<string, unknown> };
type PendingTitle = { fields: Set<string>; promise: Promise<unknown> };
const TITLE_DETAIL_PATH = /^\/(?:movie|tv)\/\d+$/;
const parseAppend = (raw: string | undefined) => raw ? [...new Set(raw.split(',').map(s => s.trim()).filter(Boolean))].sort() : [];

export class TmdbTitles {
  private cache = new Map<string, Cached>();
  private titleCache = new Map<string, TitleCached>();
  private titlePending = new Map<string, PendingTitle[]>();
  private credential?: string;
  private generation = 0;
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(private key: () => string | undefined, private transport: typeof fetch = fetch, private now = Date.now) {}
  credentialGeneration() {
    const key = this.key();
    if (this.credential !== key) {
      this.credential = key;
      this.cache.clear();
      this.titleCache.clear();
      this.titlePending.clear();
      this.generation++;
    }
    return this.generation;
  }
  configured() { this.credentialGeneration(); return !!this.credential; }
  private async limited<T>(read: () => Promise<T>): Promise<T> {
    if (this.active < 6) this.active++;
    else {
      requireThat(this.waiting.length < 120, 'CATALOG_UNAVAILABLE', 'TMDB is busy. Try again in a moment.', 502);
      await new Promise<void>(resolve => this.waiting.push(resolve));
    }
    try { return await read(); }
    finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
  async get(path: string, params: Record<string, string> = {}, ttl = DAY_MS): Promise<unknown> {
    const generation = this.credentialGeneration(), key = this.credential;
    requireThat(key, 'TMDB_KEY_MISSING', 'Add a TMDB key in Admin › Connections.', 409);
    const normalizedParams = params.append_to_response ? { ...params, append_to_response: parseAppend(params.append_to_response).join(',') } : params;
    const cacheQuery = new URLSearchParams(normalizedParams); cacheQuery.sort();
    const id = `${path}?${cacheQuery}`, hit = this.cache.get(id), now = this.now();
    if (hit?.pending) return hit.pending;
    if (hit && hit.until > now) return hit.data;
    const isTitleDetail = TITLE_DETAIL_PATH.test(path) && [...cacheQuery.keys()].every(k => k === 'append_to_response');
    const appendFields = isTitleDetail ? parseAppend(normalizedParams.append_to_response) : [];
    if (isTitleDetail) {
      const merged = this.titleCache.get(path);
      if (merged && merged.baseSavedAt + ttl > now && (merged.notFound || appendFields.every(f => (merged.fields.get(f) ?? 0) + ttl > now))) {
        return merged.notFound ? undefined : merged.data;
      }
      const inflight = this.titlePending.get(path)?.find(p => appendFields.every(f => p.fields.has(f)));
      if (inflight) return inflight.promise;
    }
    const query = new URLSearchParams(params); query.sort();
    const url = new URL(`https://api.themoviedb.org/3${path}`);
    url.search = query.toString(); url.searchParams.set('api_key', key);
    const entry: Cached = { until: 0, savedAt: hit?.savedAt, data: hit?.data };
    const pendingItem: PendingTitle | undefined = isTitleDetail ? { fields: new Set(appendFields), promise: undefined! } : undefined;
    entry.pending = this.limited(async () => {
      requireThat(this.credentialGeneration() === generation, 'TMDB_KEY_CHANGED', 'TMDB settings changed. Try again.', 409);
      const r = await remoteJson(url, {}, 'TMDB', this.transport, 10000);
      requireThat(r.status !== 401 && r.status !== 403, 'TMDB_KEY_REJECTED', 'TMDB refused the API key. Check Admin › Connections.', 502);
      requireThat(r.status === 404 || (r.status === 200 && r.data !== undefined), 'CATALOG_UNAVAILABLE', `TMDB answered ${r.status}.`, 502);
      return r.status === 404 ? undefined : r.data;
    }).then(data => {
      requireThat(this.credentialGeneration() === generation, 'TMDB_KEY_CHANGED', 'TMDB settings changed. Try again.', 409);
      entry.savedAt = this.now(); entry.until = entry.savedAt + ttl; entry.data = data;
      if (isTitleDetail) this.rememberTitle(path, appendFields, data, entry.savedAt);
      return data;
    }).catch(error => {
      if (this.credentialGeneration() === generation && error?.code === 'CATALOG_UNAVAILABLE' &&
          entry.savedAt !== undefined && this.now() - entry.savedAt <= ttl + DAY_MS) {
        entry.until = this.now() + 60000;
        return entry.data;
      }
      if (this.cache.get(id) === entry) this.cache.delete(id);
      throw error;
    }).finally(() => {
      entry.pending = undefined;
      if (pendingItem) {
        const list = this.titlePending.get(path);
        if (list) {
          const idx = list.indexOf(pendingItem);
          if (idx >= 0) list.splice(idx, 1);
          if (!list.length) this.titlePending.delete(path);
        }
      }
      this.trim();
    });
    if (pendingItem) {
      pendingItem.promise = entry.pending;
      const list = this.titlePending.get(path);
      if (list) list.push(pendingItem); else this.titlePending.set(path, [pendingItem]);
    }
    this.cache.delete(id); this.cache.set(id, entry);
    this.trim();
    return entry.pending;
  }
  private rememberTitle(path: string, appendFields: string[], data: unknown, savedAt: number) {
    if (data === undefined) {
      this.titleCache.delete(path);
      this.titleCache.set(path, { baseSavedAt: savedAt, notFound: true, fields: new Map() });
    } else if (data && typeof data === 'object' && !Array.isArray(data)) {
      const prior = this.titleCache.get(path);
      const fields = prior && !prior.notFound ? new Map(prior.fields) : new Map<string, number>();
      for (const f of appendFields) fields.set(f, savedAt);
      const mergedData = prior && !prior.notFound && prior.data ? { ...prior.data, ...(data as Record<string, unknown>) } : { ...(data as Record<string, unknown>) };
      this.titleCache.delete(path);
      this.titleCache.set(path, { baseSavedAt: savedAt, notFound: false, fields, data: mergedData });
    }
    while (this.titleCache.size > MAX_CACHED) this.titleCache.delete(this.titleCache.keys().next().value!);
  }
  private trim() {
    if (this.cache.size <= MAX_CACHED) return;
    for (const [id, entry] of this.cache) {
      if (!entry.pending) this.cache.delete(id);
      if (this.cache.size <= MAX_CACHED) break;
    }
  }
  private card(row: Row | undefined): TitleCard | null {
    if (!row || typeof row.id !== 'number') return null;
    const title = typeof row.title === 'string' ? row.title : typeof row.name === 'string' ? row.name : '';
    const year = Number(String(row.release_date || row.first_air_date || '').slice(0, 4)) || undefined;
    const poster = tmdbImage(typeof row.poster_path === 'string' ? row.poster_path : undefined, 'w342');
    return { tmdb_id: row.id, title, ...(year ? { year } : {}), ...(poster ? { poster } : {}) };
  }
  private async results(kind: TitleKind, query: string, year?: number) {
    const data = await this.get(`/search/${kind}`, { query, include_adult: 'false', ...(year ? { [kind === 'movie' ? 'year' : 'first_air_date_year']: String(year) } : {}) }) as { results?: Row[] } | undefined;
    return (Array.isArray(data?.results) ? data.results : []).map(r => this.card(r)).filter((c): c is TitleCard => !!c);
  }
  search(kind: TitleKind, query: string) { return this.results(kind, query).then(r => r.slice(0, 20)); }

  async episodeFinales(ids: CalendarEntry['ids'], season: number, episodes: number[]): Promise<Map<number, CalendarEpisodeLabel>> {
    const labels = new Map<number, CalendarEpisodeLabel>();
    if (!this.configured()) return labels;
    let series = ids.tmdb;
    if (!series && (ids.tvdb || ids.imdb)) {
      const found = await this.get(`/find/${ids.tvdb ?? ids.imdb}`, {external_source: ids.tvdb ? 'tvdb_id' : 'imdb_id'}) as {tv_results?: Row[]} | undefined;
      const matches = found?.tv_results;
      const match = matches?.length === 1 ? matches[0]?.id : undefined;
      if (typeof match === 'number' && Number.isSafeInteger(match) && match > 0) series = match;
    }
    if (!series) return labels;
    const path = `/tv/${series}`;
    const details = await this.get(`${path}/season/${season}`) as {episodes?: {episode_number: number; episode_type?: string}[]} | undefined;
    const scheduled = new Set(episodes);
    for (const episode of details?.episodes ?? []) {
      if (episode.episode_type === 'finale' && scheduled.has(episode.episode_number)) labels.set(episode.episode_number, 'season-finale');
    }
    if (!labels.size) return labels;
    // A season finale is also a series finale only when the show is over and this is its confirmed last episode.
    const show = await this.get(path).catch(() => undefined) as {status?: string; last_episode_to_air?: {season_number: number; episode_number: number}} | undefined;
    const last = show?.last_episode_to_air;
    if (show?.status === 'Ended' && last?.season_number === season && labels.has(last.episode_number)) {
      labels.set(last.episode_number, 'series-finale');
    }
    return labels;
  }
  // One card per member, in order; null where TMDb has no match (or the member is a Plex ID, which TMDb can't answer).
  async lookup(kind: TitleKind, members: TitleMember[]): Promise<(TitleCard | null)[]> {
    const one = async (m: TitleMember): Promise<TitleCard | null> => {
      if (m.tmdb_id) return this.card(await this.get(`/${kind}/${m.tmdb_id}`) as Row | undefined);
      if (m.imdb_id) {
        const found = await this.get(`/find/${m.imdb_id}`, { external_source: 'imdb_id' }) as Record<string, Row[] | undefined> | undefined;
        return this.card(found?.[kind === 'movie' ? 'movie_results' : 'tv_results']?.[0]);
      }
      if (m.title) {
        const rows = await this.results(kind, m.title, m.year), name = m.title.toLocaleLowerCase();
        return rows.find(r => r.title.toLocaleLowerCase() === name) ?? null;
      }
      return null;
    };
    const out: (TitleCard | null)[] = new Array(members.length).fill(null);
    let next = 0;
    const worker = async () => { while (next < members.length) { const i = next++; try { out[i] = await one(members[i]!); } catch { out[i] = null; } } };
    await Promise.all(Array.from({ length: Math.min(8, members.length) }, worker));
    return out;
  }
}
