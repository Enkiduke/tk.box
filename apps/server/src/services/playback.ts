import type { Db } from '../persistence/database.js';
import type { PlexAdapter, PlexGrant } from '../providers/plex.js';
import { requireThat } from '../errors.js';
import { opaque } from '../security/vault.js';
import { PlaybackStore, type PlaybackRecord } from '../persistence/playback-store.js';

// direct: original file bytes; remux: Plex HLS with copied video; transcode: Plex HLS with a CPU video encode.
export type VodDelivery = 'direct' | 'remux' | 'transcode';
export type { PlaybackRecord };
export class PlaybackService {
  private store: PlaybackStore;
  // Cached duration and library section per playback session so 10-second progress heartbeats skip Plex metadata fetches.
  private meta = new Map<string, { duration: number; librarySectionID: string }>();
  constructor(db: Db, private plex: PlexAdapter) { this.store = new PlaybackStore(db); }
  createVod(sessionHash: string, ratingKey: string, startOffsetMs = 0, delivery: VodDelivery = 'direct', meta?: { duration: number; librarySectionID: string }) {
    // How many streams a viewer may hold is the playback session registry's (services/playback-sessions.ts).
    const id = opaque();
    this.store.insert({ id, session_hash: sessionHash, mode: 'plex_vod', rating_key: ratingKey, expires: Date.now() + 2 * 60 * 60 * 1000 });
    if (meta) {
      if (this.meta.size >= 1000) this.meta.delete(this.meta.keys().next().value!);
      this.meta.set(id, meta);
    }
    return { id, mode: 'plex_vod' as const, startOffsetMs, delivery, streamUrl: `/api/v1/playback/sessions/${id}/${delivery === 'direct' ? 'file' : 'hls/start.m3u8'}` };
  }
  owned(id: string, sessionHash: string) {
    const s = this.store.owned(id, sessionHash, Date.now());
    requireThat(s, 'SESSION_NOT_FOUND', 'Playback session is unavailable.', 404); return s;
  }
  async progress(id: string, sessionHash: string, grant: PlexGrant, timeMs: number, state: 'playing' | 'paused' | 'stopped') {
    const s = this.owned(id, sessionHash);
    requireThat(s.mode === 'plex_vod', 'HISTORY_WRITE_FORBIDDEN', 'Only on-demand playback can update Plex history.', 403);
    let cached = this.meta.get(id);
    if (cached) {
      requireThat(grant.libraries.some(l => l.key === cached!.librarySectionID), 'PLEX_ACCESS_DENIED', 'Media is not accessible to this account.', 403);
    } else {
      const item = await this.plex.metadata(grant, s.rating_key);
      cached = { duration: item.duration, librarySectionID: item.librarySectionID };
      if (this.meta.size >= 1000) this.meta.delete(this.meta.keys().next().value!);
      this.meta.set(id, cached);
    }
    requireThat(timeMs <= cached.duration, 'INVALID_PROGRESS', 'Progress is beyond the media duration.');
    await this.plex.reportVod(grant, s.rating_key, timeMs, state, cached.duration);
  }
  stop(id: string, hash: string) { this.owned(id, hash); this.meta.delete(id); this.store.delete(id); }
}
