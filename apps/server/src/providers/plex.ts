import { z } from 'zod';
import {createHash} from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import {ArtworkCache} from './artwork-cache.js';
import {remoteJson} from './remote-json.js';
import type { Config } from '../config.js';
import { AppError, readOnly, requireThat, requireWritable } from '../errors.js';
import {type CatalogNode,catalogContainer,catalogDto,catalogQuery,groupRecentEpisodes,applyCatalogFilters,artworkPath,logoPath,versioned,type ArtworkKind,collectionsContainer,collectionDto,collectionArtwork,sortIndex,promotedHubs,promotedCollectionIds,type CatalogQuery,type CatalogAction,type CatalogCollection} from './plex-catalog.js';
import {languageKey,type CatalogItem,type CatalogPage} from '../../../../packages/contracts/src/index.js';
import { TtlCache } from '../lib/ttl-cache.js';
import { readPlexUsers } from './plex-users.js';

export type ExploreLibraryTitle = Pick<CatalogItem,'title'|'year'|'genres'|'addedAt'|'tmdbId'> & {kind:'movie'|'show'};
export type ExploreWatchedTitle = ExploreLibraryTitle & {tmdbId:number};
// Plex dates are seconds since 1970.
export type PlexAvailability = {titles:{kind:'movie'|'show';ratingKey:string;section?:string;tmdbId?:number;tvdbId?:number;addedAt?:number;updatedAt?:number;leafCount?:number}[];seasons:{showKey:string;season:number;addedAt?:number;updatedAt?:number;leafCount?:number;ratingKey?:string}[];complete:boolean};
// A collection in a Plex library, for Clean Up's Leaving Soon collection.
export type PlexSectionCollection = {ratingKey:string;title:string;smart:boolean;addedAt?:number};
export type ExploreLocalWatch = ExploreWatchedTitle & {lastViewedAt:number; userRating?:number};
// One of Plex's copies of a title (the Plex index's `copies`), and the library it is in.
export type PlexCopy = {ratingKey:string;section?:string};
// The rating keys of the copies in libraries the viewer can see (a copy with no known library is left to Plex to check).
export const viewerCopies = (grant:Pick<PlexGrant,'libraries'>,copies:readonly PlexCopy[]) =>
  copies.filter(c=>!c.section||grant.libraries.some(l=>l.key===c.section)).map(c=>c.ratingKey);
const communityItem = z.object({id:z.string(),guid:z.string().nullish(),type:z.string()});
const communityHistory = z.object({data:z.object({user:z.object({watchHistory:z.object({
  nodes:z.array(z.object({metadataItem:communityItem.extend({grandparent:communityItem.nullish()}).nullish()}).nullable()),
  pageInfo:z.object({hasNextPage:z.boolean(),endCursor:z.string().max(2048).nullish()})
})})})});

const accountSchema = z.object({ id: z.union([z.string(), z.number()]).transform(String), username: z.string().max(200).optional(), title: z.string().max(200).optional() });
const pinSchema = z.object({ id: z.number().int(), code: z.string(), expiresIn: z.number().positive(), authToken: z.string().nullable().optional() });
const resourceSchema = z.array(z.object({ clientIdentifier: z.string(), provides: z.string(), owned: z.boolean(), accessToken: z.string().min(1).optional() }));
const num = z.coerce.number().optional().catch(undefined), str = z.coerce.string().max(500).optional().catch(undefined);
// Plex's now-playing list. Every field is optional: clients report what they can, and one odd value must not hide every stream.
const sessionsSchema = z.object({ MediaContainer: z.object({ Metadata: z.array(z.object({
  type: str, title: str, grandparentTitle: str, parentTitle: str, ratingKey: str, grandparentRatingKey: str, parentRatingKey: str,
  year: num, index: num, parentIndex: num, duration: num, viewOffset: num, live: num, sessionKey: str, librarySectionID: str,
  User: z.object({ id: str, title: str }).optional().catch(undefined),
  Player: z.object({ title: str, product: str, platform: str, state: str, address: str, remotePublicAddress: str, local: z.union([z.boolean(), z.coerce.number()]).optional().catch(undefined), machineIdentifier: str }).optional().catch(undefined),
  Session: z.object({ id: str, bandwidth: num, location: str }).optional().catch(undefined),
  Media: z.array(z.object({ videoCodec: str, audioCodec: str, width: num, height: num, container: str, bitrate: num, videoResolution: str,
    Part: z.array(z.object({ decision: str })).optional().catch(undefined) })).optional().catch(undefined),
  TranscodeSession: z.object({ videoDecision: str, audioDecision: str, sourceVideoCodec: str, sourceAudioCodec: str, videoCodec: str, audioCodec: str, container: str, sourceContainer: str,
    width: num, height: num, speed: num, throttled: z.union([z.boolean(), z.coerce.number()]).optional().catch(undefined) }).optional().catch(undefined)
})).default([]) }) });
export type PlexSession = z.infer<typeof sessionsSchema>['MediaContainer']['Metadata'][number];
const librariesSchema =z.object({ MediaContainer: z.object({ Directory: z.array(z.object({ key: z.string(), title: z.string(), type: z.string() })).default([]) }) });
export const metadataSchema = z.object({
  ratingKey: z.string(), librarySectionID: z.union([z.string(), z.number()]).transform(String),
  title: z.string(), duration: z.number().positive(), type: z.enum(['movie', 'episode']),
  year: z.number().int().optional(), grandparentTitle: z.string().max(500).optional(), grandparentRatingKey: z.union([z.string(), z.number()]).transform(String).optional(),
  parentRatingKey: z.union([z.string(), z.number()]).transform(String).optional().catch(undefined),
  parentIndex: z.number().int().nonnegative().optional(), index: z.number().int().nonnegative().optional(),
  viewOffset: z.number().optional(),
  viewCount: z.number().int().nonnegative().optional(), lastViewedAt: z.number().optional(),
  // Plex's detected intro and credits sections (requested with includeMarkers); `final` marks the closing credits.
  Marker: z.array(z.object({ type: z.string().max(40), startTimeOffset: z.number().nonnegative(), endTimeOffset: z.number().nonnegative(), final: z.union([z.boolean(), z.number()]).optional() })).max(50).optional(),
  Media: z.array(z.object({ container: z.string(), videoCodec: z.string(), audioCodec: z.string().optional(), bitrate: z.number().positive().optional(),
    width: z.number().positive().optional(), height: z.number().positive().optional(),
    // `file` is the part's absolute path on the Plex host; same-host mode (LocalMedia) may read it from disk.
    Part: z.array(z.object({ key: z.string(), file: z.string().min(1).max(4096).optional(), Stream: z.array(z.object({ id: z.union([z.string(), z.number()]).transform(String), streamType: z.number(), codec: z.string().optional(), bitDepth: z.number().int().positive().optional(), languageCode: z.string().optional(), selected: z.union([z.boolean(), z.number()]).optional(),
      // Track menu details. `key` is present only for sidecar subtitle files; `index` is the container stream index.
      key: z.string().optional(), index: z.number().int().nonnegative().optional(), language: z.string().max(100).optional(), title: z.string().max(200).optional(),
      displayTitle: z.string().max(200).optional(), extendedDisplayTitle: z.string().max(300).optional(), forced: z.union([z.boolean(), z.number()]).optional(), default: z.union([z.boolean(), z.number()]).optional(), channels: z.number().int().positive().optional() })).optional() })) }))
});
// Text formats FFmpeg converts to WebVTT. Image subtitles (PGS, VobSub) would need a video encode to burn in.
const textSubtitleFormats: Record<string, string> = { srt: 'srt', subrip: 'srt', ass: 'ass', ssa: 'ass', vtt: 'webvtt', webvtt: 'webvtt', mov_text: 'mov_text', text: 'srt' };
export const subtitleInputFormat = (codec?: string) => codec ? textSubtitleFormats[codec.toLowerCase()] : undefined;
// The track a browser plays from the original file (container default, else the first),
// and the one Plex's transcoder uses (the account's persisted selection).
export function audioStreams(item: PlexMetadata) {
  const audio = (item.Media[0]?.Part[0]?.Stream ?? []).filter(s => s.streamType === 2);
  return { audio, fileDefault: audio.find(s => s.default) ?? audio[0], plexSelected: audio.find(s => s.selected) };
}
// The track for a viewer's preferred audio language, when the one that would play is in another language:
// the file's default among that language's tracks, else the first. Undefined keeps the usual choice.
export function audioForLanguage(item: PlexMetadata, language: string) {
  const { audio, fileDefault, plexSelected } = audioStreams(item), wanted = languageKey(language), current = plexSelected ?? fileDefault;
  if (!current || languageKey(current.languageCode) === wanted) return undefined;
  const matching = audio.filter(s => languageKey(s.languageCode) === wanted);
  return matching.find(s => s.default) ?? matching[0];
}
// The FFmpeg map for a custom channel's audio: English (the file's default English track first), else the file's
// default, else the first track. Plex's stream index is the file's stream index.
export function customAudioMap(item: PlexMetadata) {
  const { audio, fileDefault } = audioStreams(item), english = audio.filter(s => /^en(g)?$/i.test(s.languageCode ?? ''));
  const pick = english.find(s => s.default) ?? english[0] ?? fileDefault;
  return pick?.index === undefined ? '0:a:0?' : `0:${pick.index}`;
}
// `playingAudio` replaces Plex's selection flag with the track this session actually delivers.
export function mediaTracks(item: PlexMetadata, playingAudio?: string) {
  const streams = item.Media[0]?.Part[0]?.Stream ?? [], label = (s: (typeof streams)[number]) => s.extendedDisplayTitle ?? s.displayTitle ?? s.title ?? s.language ?? 'Unknown';
  return {
    audio: streams.filter(s => s.streamType === 2).map(s => ({ id: s.id, label: label(s), language: s.languageCode, selected: playingAudio === undefined ? !!s.selected : s.id === playingAudio })),
    subtitles: streams.filter(s => s.streamType === 3).map(s => ({ id: s.id, label: label(s), language: s.languageCode, forced: !!s.forced, selected: !!s.selected, supported: !!subtitleInputFormat(s.codec) && (!!s.key || s.index !== undefined) })),
  };
}
// The intro and credits sections the player offers to skip, in playback order. Commercial markers and empty ranges are dropped.
export function mediaMarkers(item: PlexMetadata) {
  return (item.Marker ?? []).flatMap(m => (m.type === 'intro' || m.type === 'credits') && m.endTimeOffset > m.startTimeOffset
    ? [{ type: m.type as 'intro' | 'credits', startMs: m.startTimeOffset, endMs: Math.min(m.endTimeOffset, item.duration), final: !!m.final }] : [])
    .sort((a, b) => a.startMs - b.startMs);
}
const decisionSchema = z.object({ MediaContainer: z.object({
  generalDecisionCode: z.coerce.number().optional(),
  Metadata: z.array(z.object({ Media: z.array(z.object({ Part: z.array(z.object({ Stream: z.array(z.object({ id: z.union([z.string(), z.number()]).transform(String).optional(), streamType: z.coerce.number(), decision: z.string().optional() })).default([]) })).default([]) })).default([]) })).default([])
}) });
// Plex's universal transcoder namespace. Every proxied path stays below one session directory.
export const transcodeRoot = '/video/:/transcode/universal/';
export type TranscodeProfile = { videoCodecs: string[]; audioCodecs: string[]; maxWidth?: number; maxHeight?: number; maxBitrateKbps?: number };
export type PlexMetadata = z.infer<typeof metadataSchema>;
const plexId = z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform(String);
const leafContainer = z.object({ MediaContainer: z.object({ librarySectionID: plexId.optional(), totalSize: z.coerce.number().int().nonnegative().optional(), Metadata: z.array(z.object({
  ratingKey: plexId, type: z.string(), title: z.string().max(500), librarySectionID: plexId.optional(), duration: z.number().nonnegative().optional(),
  year: z.number().int().optional(), originallyAvailableAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), index: z.number().int().nonnegative().optional(), parentIndex: z.number().int().nonnegative().optional(),
  grandparentTitle: z.string().max(500).optional(), grandparentRatingKey: plexId.optional(), parentRatingKey: plexId.optional(), addedAt: z.number().int().optional().catch(undefined),
  Media: z.array(z.object({ duration: z.number().nonnegative().optional(), videoCodec: z.string().max(40).optional(), width: z.number().positive().optional(), height: z.number().positive().optional(), container: z.string().max(40).optional() })).default([]),
})).default([]) }) });
type Leaf = z.infer<typeof leafContainer>['MediaContainer']['Metadata'][number];
const tooLarge = 'That selection has more than 5,000 programs. Pick a smaller collection, category or show.';
const collectionContainer = z.object({ MediaContainer: z.object({ librarySectionID: plexId.optional(), Metadata: z.array(z.object({
  ratingKey: plexId, type: z.string(), title: z.string().max(500), subtype: z.string().max(20).optional(), librarySectionID: plexId.optional(), childCount: z.coerce.number().int().nonnegative().optional(),
})).max(1000).default([]) }) });
// What a channel selection was: one title, or a group (show, season, collection or category) that expands into many.
export type ChannelRoot = { id: string; type: 'movie' | 'show' | 'season' | 'episode' | 'collection' | 'genre'; title: string; season?: number };
export type ChannelMedia = { mediaId: string; kind: 'movie' | 'episode'; title: string; showTitle?: string; showId?: string; seasonId?: string; season?: number; episode?: number; year?: number; date?: string; durationMs: number;
  video?: { codec?: string; width?: number; height?: number; container?: string } };
// `name` is the Plex account's display name, for Admin › Activity.
export type PlexGrant = { accountId: string; name?: string; role: 'owner' | 'viewer'; serverToken: string; libraries: { key: string; title: string; type: string }[] };
type CalendarMedia = {id: string; showId?: string; posterUrl?: string; backdropUrl?: string; season?: number; episode?: number};

// Cache keys name a viewer's server token by digest, never the token itself.
const SORTED_INDEX='sorted-index:';
const tokenScope=(grant:PlexGrant)=>createHash('sha256').update(grant.serverToken).digest('hex');
export class PlexAdapter {
  // Artwork paths end in when the art last changed, so one path at one size is always the same picture,
  // whoever asked for it: viewers share these bytes once their own metadata read has authorized the path.
  private images=new ArtworkCache(256*1024*1024,5000,24*3600000);
  private imageRequests=new Map<string,Promise<{bytes:Buffer;type:string}>>();
  // Metadata reads behind artwork and collections, per viewer token, reused briefly so a grid of posters asks Plex once per
  // title. Library scope is still checked against the grant on every use.
  private nodes=new TtlCache<Promise<unknown>>(5000);
  constructor(private config: Config, private clientId: string, private transport: typeof fetch = fetch) {}
  private headers(token?: string) {
    return { Accept: 'application/json', 'X-Plex-Product': 'tk.box', 'X-Plex-Version': '0.0.1',
      'X-Plex-Client-Identifier': this.clientId, ...(token ? { 'X-Plex-Token': token } : {}) };
  }
  // `sameOrigin` follows redirects that stay on the requested origin (Discover adds the viewer's preferred
  // services to some shelves that way); any other redirect is refused, so the token never leaves that host.
  // Told the duration and outcome of every Plex API read (server metrics).
  observe?: (ms: number, ok: boolean) => void;
  private json(url: URL, token?: string, method = 'GET', sameOrigin = false) {
    return this.request(url, token, method, sameOrigin);
  }
  private async request(url: URL, token: string | undefined, method: string, sameOrigin: boolean, xml = false) {
    const started = performance.now();
    try {
      const result = await this.readResponse(url, token, method, sameOrigin, xml);
      this.observe?.(performance.now() - started, true);
      return result;
    } catch (e) { this.observe?.(performance.now() - started, false); throw e; }
  }
  private async readResponse(url: URL, token: string | undefined, method: string, sameOrigin: boolean, xml: boolean) {
    try {
      const headers = this.headers(token);
      if (xml) headers.Accept = 'application/xml';
      let response = await this.transport(url, { method, headers, redirect: sameOrigin ? 'manual' : 'error', signal: AbortSignal.timeout(10000) });
      for (let hops = 0; sameOrigin && response.status >= 300 && response.status < 400; hops++) {
        const next = new URL(response.headers.get('location') ?? '', url);
        await response.body?.cancel();
        if (hops >= 3 || next.origin !== url.origin) throw new AppError('PLEX_UNAVAILABLE', 'Plex redirected the request elsewhere.', 502);
        response = await this.transport(next, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(10000) });
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new AppError(response.status === 401 || response.status === 403 ? 'PLEX_ACCESS_DENIED' : 'PLEX_UNAVAILABLE', 'Plex request could not be completed.', response.status === 401 || response.status === 403 ? 403 : 502);
      }
      const chunks: Uint8Array[] = []; let size = 0;
      const reader = response.body?.getReader();
      if (reader) try {
        while (true) {
          const {done, value: chunk} = await reader.read(); if (done) break;
          size += chunk.length;
          if (size > 4 * 1024 * 1024) { await reader.cancel(); throw new AppError('PLEX_RESPONSE_LIMIT', 'Plex response exceeded its size limit.', 502); }
          chunks.push(chunk);
        }
      } finally { reader.releaseLock(); }
      // Discover's watchlist actions answer with an empty body.
      const text = Buffer.concat(chunks).toString('utf8');
      return (xml ? text : text ? JSON.parse(text) : {}) as unknown;
    } catch (e) {
      if (e instanceof AppError) throw e;
      throw new AppError('PLEX_UNAVAILABLE', 'Plex is unavailable or returned invalid data.', 502);
    }
  }
  async createPin() {
    return pinSchema.parse(await this.json(new URL('https://plex.tv/api/v2/pins?strong=true'), undefined, 'POST'));
  }
  async pollPin(id: number, code: string) {
    const url = new URL(`https://plex.tv/api/v2/pins/${id}`); url.searchParams.set('code', code);
    const pin = pinSchema.parse(await this.json(url));
    requireThat(pin.id === id && pin.code === code, 'INVALID_PIN', 'Plex linking challenge mismatch.', 403);
    return pin.authToken;
  }
  authUrl(code: string) {
    const q = new URLSearchParams({ clientID: this.clientId, code, 'context[device][product]': 'tk.box' });
    // No caller-controlled redirect or untrusted Host header participates in account linking.
    return `https://app.plex.tv/auth#?${q}`;
  }
  async serverIdentity(token?: string) {
    return z.object({MediaContainer:z.object({machineIdentifier:z.string().min(1)})}).parse(await this.json(new URL('/identity',this.config.PLEX_URL),token)).MediaContainer.machineIdentifier;
  }
  // Local setup only: derive the bootstrap administrator from verified ownership
  // of this fixed server, never from the first account that happens to sign in.
  async discoverOwner(accountToken: string) {
    const account=accountSchema.parse(await this.json(new URL('https://plex.tv/api/v2/user'),accountToken));
    const resources=resourceSchema.parse(await this.json(new URL('https://plex.tv/api/v2/resources?includeHttps=1'),accountToken));
    const machineId=await this.serverIdentity();
    requireThat(!this.config.PLEX_MACHINE_ID||this.config.PLEX_MACHINE_ID===machineId,'PLEX_SERVER_MISMATCH','Configured Plex server identity does not match.',403);
    const matches=resources.filter(r=>r.clientIdentifier===machineId&&r.provides.split(',').includes('server'));
    requireThat(matches.length===1&&matches[0]!.owned&&matches[0]!.accessToken,'PLEX_OWNER_REQUIRED','Sign in with the Plex account that owns the configured server.',403);
    requireThat(!this.config.PLEX_OWNER_ACCOUNT_ID||this.config.PLEX_OWNER_ACCOUNT_ID===account.id,'PLEX_OWNER_MISMATCH','Setup cannot replace an already configured owner.',403);
    const serverToken=matches[0]!.accessToken!;
    requireThat(await this.serverIdentity(serverToken)===machineId,'PLEX_SERVER_MISMATCH','Plex server identity changed during setup.',403);
    const libraries=librariesSchema.parse(await this.json(new URL('/library/sections',this.config.PLEX_URL),serverToken)).MediaContainer.Directory.filter(l=>['movie','show'].includes(l.type));
    requireThat(libraries.some(l=>l.type==='movie')&&libraries.some(l=>l.type==='show'),'PLEX_LIBRARIES_REQUIRED','The configured server must expose Movies and TV libraries to its owner.',403);
    const required=this.config.requiredLibraries.length?this.config.requiredLibraries:libraries.map(l=>l.key);
    requireThat(required.every(id=>libraries.some(l=>l.key===id))&&required.some(id=>libraries.some(l=>l.key===id&&l.type==='movie'))&&required.some(id=>libraries.some(l=>l.key===id&&l.type==='show')),'PLEX_LIBRARIES_REQUIRED','Required library IDs must identify accessible Movies and TV libraries.',403);
    requireThat(/^\d+$/.test(account.id)&&required.every(id=>/^\d+$/.test(id)),'PLEX_INVALID_ID','Plex returned invalid account or library identifiers.',502);
    return {ownerAccountId:account.id,machineId,requiredLibraryIds:required,libraries};
  }
  async accountAccess(accountToken: string) {
    requireThat(this.config.plexConfigured, 'SETUP_REQUIRED', 'Configure Plex owner, machine and library IDs first.', 503);
    const [accountData,resourceData]=await Promise.all([this.json(new URL('https://plex.tv/api/v2/user'),accountToken),this.json(new URL('https://plex.tv/api/v2/resources?includeHttps=1'),accountToken)]);
    const account=accountSchema.parse(accountData),resources=resourceSchema.parse(resourceData);
    const matches = resources.filter(r => r.clientIdentifier === this.config.PLEX_MACHINE_ID && r.provides.split(',').includes('server'));
    requireThat(matches.length === 1 && matches[0]?.accessToken, 'PLEX_ACCESS_DENIED', 'This Plex account has no verified access to the configured server.', 403);
    const resource = matches[0]!, isOwner = account.id === this.config.PLEX_OWNER_ACCOUNT_ID;
    requireThat(!isOwner || resource.owned, 'PLEX_ACCESS_DENIED', 'Configured owner does not own this Plex server.', 403);
    const name = account.title || account.username;
    return { accountId: account.id, name, isOwner, serverToken: resource.accessToken! };
  }
  async serverAccess(serverToken: string) {
    const [identityData,libraryData]=await Promise.all([this.json(new URL('/identity',this.config.PLEX_URL),serverToken),this.json(new URL('/library/sections',this.config.PLEX_URL),serverToken)]);
    const identity = z.object({ MediaContainer: z.object({ machineIdentifier: z.string() }) }).parse(identityData);
    requireThat(identity.MediaContainer.machineIdentifier === this.config.PLEX_MACHINE_ID, 'PLEX_SERVER_MISMATCH', 'Configured Plex server identity does not match.', 403);
    const libraries = librariesSchema.parse(libraryData).MediaContainer.Directory;
    requireThat(this.config.requiredLibraries.every(id => libraries.some(l => l.key === id && ['movie', 'show'].includes(l.type))), 'PLEX_ACCESS_DENIED', 'Required Movies and TV library grants are missing.', 403);
    return libraries;
  }
  async authorize(accountToken: string): Promise<PlexGrant> {
    const { accountId, name, isOwner, serverToken } = await this.accountAccess(accountToken);
    const libraries = await this.serverAccess(serverToken);
    return { accountId, ...(name ? { name } : {}), role: isOwner ? 'owner' : 'viewer', serverToken, libraries };
  }
  async plexUsers(accountToken: string) {
    try {
      return await readPlexUsers(
        path => this.request(new URL(path, 'https://clients.plex.tv'), accountToken, 'GET', false, path === '/api/users'),
        path => this.json(new URL(path, 'https://plex.tv'), accountToken),
        this.config.PLEX_MACHINE_ID!,
      );
    } catch {
      throw new AppError('PLEX_USERS_UNAVAILABLE', 'Plex could not load the server’s sharing settings.', 502);
    }
  }
  async revokePlexShare(accountToken: string, path: string) {
    requireWritable();
    requireThat(/^\/api\/v2\/(?:shared_servers|shared_items|shared_sources)\/\d{1,20}$/.test(path), 'INVALID_REQUEST', 'Invalid Plex share.');
    const response = await this.transport(new URL(path, 'https://clients.plex.tv'), {
      method: 'DELETE', headers: this.headers(accountToken), redirect: 'error', signal: AbortSignal.timeout(10000),
    }).catch(() => undefined);
    await response?.body?.cancel();
    requireThat(response?.ok, 'PLEX_REVOKE_FAILED', 'Plex could not remove all access. Refresh the list and try again.', 502);
  }
  // Plex's cloud catalog (watchlist, Discover shelves, search), read with the viewer's own Plex account token.
  async discover(accountToken: string, path: string, query: Record<string, string | number> = {}, method = 'GET') {
    if (method !== 'GET') requireWritable();
    const url = new URL(path, 'https://discover.provider.plex.tv');
    requireThat(url.origin === 'https://discover.provider.plex.tv', 'INVALID_REQUEST', 'Discover requests stay on Plex.');
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    return this.json(url, accountToken, method, true);
  }
  // Read the signed-in account's Plex Profile history, including titles outside this server.
  async exploreAccountHistory(grant:PlexGrant,token:string):Promise<ExploreWatchedTitle[]> {
    const account=z.object({id:accountSchema.shape.id,uuid:z.string().regex(/^[\w-]{1,64}$/)}).parse(
      await this.json(new URL('https://plex.tv/api/v2/user'),token));
    requireThat(account.id===grant.accountId,'PLEX_ACCESS_DENIED','Plex account does not match this session.',403);
    const items=new Map<string,'movie'|'show'>();
    let after:string|undefined;
    for(let page=0;page<3&&items.size<40;page++){
      const result=await remoteJson(new URL('https://community.plex.tv/api'),{method:'POST',headers:this.headers(token),body:{
        operationName:'GetWatchHistoryHub',variables:{uuid:account.uuid,first:50,after},
        query:`query GetWatchHistoryHub($uuid: ID!, $first: PaginationInt!, $after: String) {
          user(id: $uuid) {
            watchHistory(first: $first, after: $after) {
              nodes { metadataItem { id guid type grandparent { id guid type } } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`
      }},'Plex history',this.transport,5000);
      const history=communityHistory.safeParse(result.data);
      if(result.status!==200||!history.success)break;
      const {nodes,pageInfo}=history.data.data.user.watchHistory;
      for(const entry of nodes){
        const metadata=entry?.metadataItem;
        const item=metadata?.type.toLowerCase()==='episode'?metadata.grandparent:metadata;
        const kind=item?.type.toLowerCase();
        if(kind!=='movie'&&kind!=='show')continue;
        const id=/^plex:\/\/(?:movie|show)\/([\w-]{1,64})$/.exec(item?.guid??'')?.[1]??item?.id;
        if(id&&/^[\w-]{1,64}$/.test(id))items.set(id,kind);
        if(items.size>=40)break;
      }
      if(!pageInfo.hasNextPage||!pageInfo.endCursor||pageInfo.endCursor===after)break;
      after=pageInfo.endCursor;
    }
    return this.resolveWatchedTitles(token,items);
  }
  private async resolveWatchedTitles(token:string,items:Map<string,'movie'|'show'>):Promise<ExploreWatchedTitle[]> {
    const ids=[...items.keys()];
    const results=await Promise.allSettled(Array.from({length:Math.ceil(ids.length/20)},(_,index)=>{
      const batch=ids.slice(index*20,index*20+20);
      return this.discover(token,`/library/metadata/${batch.join(',')}`,{includeGuids:1,'X-Plex-Container-Size':batch.length});
    }));
    const found=new Map<string,ExploreWatchedTitle>();
    for(const result of results)if(result.status==='fulfilled'){
      const container=z.object({MediaContainer:z.object({Metadata:z.array(z.object({
        ratingKey:z.string(),type:z.string(),title:z.string(),year:z.number().optional(),Genre:z.array(z.object({tag:z.string()})).optional(),
        Guid:z.array(z.object({id:z.string()})).optional()
      }).nullable()).default([])})}).safeParse(result.value);
      for(const item of container.data?.MediaContainer.Metadata??[]){
        if(!item)continue;
        const kind=items.get(item.ratingKey);
        const tmdbId=Number(item.Guid?.map(g=>/^tmdb:\/\/(\d{1,10})$/.exec(g.id)?.[1]).find(Boolean));
        if(kind===item.type&&Number.isSafeInteger(tmdbId)&&tmdbId>0)found.set(item.ratingKey,{kind,title:item.title,year:item.year,genres:item.Genre?.map(g=>g.tag)??[],tmdbId});
      }
    }
    return ids.flatMap(id=>found.get(id)??[]);
  }
  // The Calendar's copies of a title on this server (from the title identity), read with the viewer's own Plex grant:
  // only copies in the viewer's libraries are read, and one gone from Plex gives none. A show's episodes come from
  // every copy the viewer can see.
  calendarMedia(grant: PlexGrant, kind: 'movie' | 'show', copies: readonly PlexCopy[]): Promise<CalendarMedia[]> {
    const ids = viewerCopies(grant, copies);
    if (!ids.length) return Promise.resolve([]);
    return this.remembered<CalendarMedia[]>(`calendar:${tokenScope(grant)}:${kind}:${ids.join(',')}`, async () => {
      const resolved: (CalendarMedia[] | undefined)[] = new Array(ids.length);
      let next = 0;
      const worker = async () => {
        while (next < ids.length) {
          const i = next++, id = ids[i]!;
          const found = await this.catalogNode(grant, id).catch(error => {
            if (error instanceof AppError && (error.status === 403 || error.status === 404)) return undefined;
            throw error;
          });
          if (!found || found.node.type !== kind) continue;
          const {node, section} = found, {posterUrl, backdropUrl} = catalogDto(node, section);
          if (kind === 'movie') { resolved[i] = [{id, posterUrl, backdropUrl}]; continue; }
          const episodes = await this.leaves(grant, `/library/metadata/${id}/allLeaves`, section, { excludeElements: 'Media,Role,Director,Writer,Country,Guid,Collection,Producer,Genre,Similar,Field' });
          const out: CalendarMedia[] = [];
          for (const episode of episodes) {
            if (episode.type === 'episode' && episode.grandparentRatingKey === id && episode.parentIndex !== undefined && episode.index !== undefined) {
              out.push({id: episode.ratingKey, showId: id, posterUrl, backdropUrl, season: episode.parentIndex, episode: episode.index});
            }
          }
          resolved[i] = out;
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
      if (kind === 'movie') return resolved.find(r => r?.length) ?? [];
      return resolved.flatMap(r => r ?? []);
    });
  }
  async metadata(grant: PlexGrant, ratingKey: string, options: { markers?: boolean } = {}) {
    requireThat(/^\d+$/.test(ratingKey), 'INVALID_MEDIA', 'Invalid Plex media identifier.');
    const url = new URL(`/library/metadata/${ratingKey}`, this.config.PLEX_URL); if (options.markers) url.searchParams.set('includeMarkers', '1');
    const result = z.object({ MediaContainer: z.object({ Metadata: z.array(metadataSchema) }) }).parse(await this.json(url, grant.serverToken));
    const item = result.MediaContainer.Metadata[0];
    requireThat(item && item.ratingKey === ratingKey && grant.libraries.some(l => l.key === item.librarySectionID), 'PLEX_ACCESS_DENIED', 'Media is not accessible to this account.', 403);
    return item;
  }
  private library(grant:PlexGrant,id:string) {
    requireThat(/^\d+$/.test(id),'INVALID_LIBRARY','Invalid library identifier.');
    const library=grant.libraries.find(l=>l.key===id&&['movie','show'].includes(l.type));
    requireThat(library,'PLEX_ACCESS_DENIED','Library is not accessible to this account.',403);return library;
  }
  private remembered<T>(key:string,read:()=>Promise<T>,ttl=60000,now=Date.now()):Promise<T> {
    return this.nodes.remember(key,ttl,read,now);
  }
  // Drops remembered metadata (scoped to what changed so unrelated expensive caches survive).
  forgetMetadata(by?: 'artwork' | 'cleanup') {
    if (by === 'artwork') {
      this.nodes.deleteWhere(key => key.startsWith('item:') || key.startsWith('collection:') || key.startsWith('collections:') || key.startsWith('genre-art:'));
    } else if (by === 'cleanup') {
      this.nodes.deleteWhere(key => !key.startsWith('genre-art:'));
    } else {
      this.nodes.clear();
    }
  }
  // Drops caches affected by a single title's file import or removal, keeping genre-art and collections intact.
  forgetTitleChanges() {
    this.nodes.deleteWhere(key => key.startsWith(SORTED_INDEX) || key.startsWith('item:') || key.startsWith('calendar:'));
  }
  // Drops remembered sort indexes (after Plex reports a finished library scan or newly processed titles).
  forgetIndexes() {this.nodes.deleteWhere(key=>key.startsWith(SORTED_INDEX));}
  private async catalogNode(grant:PlexGrant,id:string,includeGuids=false) {
    requireThat(/^\d+$/.test(id),'INVALID_MEDIA','Invalid Plex media identifier.');
    const url=new URL(`/library/metadata/${id}`,this.config.PLEX_URL);
    if(includeGuids)url.searchParams.set('includeGuids','1');
    const container=catalogContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
    const node=container.Metadata[0];requireThat(container.Metadata.length===1&&node?.ratingKey===id,'MEDIA_NOT_FOUND','Media is unavailable.',404);
    let section=node.librarySectionID??container.librarySectionID,ancestor=node.parentRatingKey;const visited=new Set([id]);
    // Some Plex versions omit the section on seasons; resolve only through actual
    // metadata ancestors, never a client-supplied library claim.
    for(let depth=0;!section&&ancestor&&depth<2;depth++) {
      requireThat(!visited.has(ancestor),'PLEX_ACCESS_DENIED','Invalid media ancestry.',403);visited.add(ancestor);
      const parent=catalogContainer.parse(await this.json(new URL(`/library/metadata/${ancestor}`,this.config.PLEX_URL),grant.serverToken)).MediaContainer;
      const record=parent.Metadata[0];requireThat(parent.Metadata.length===1&&record?.ratingKey===ancestor,'PLEX_ACCESS_DENIED','Media ancestry is unavailable.',403);
      section=record.librarySectionID??parent.librarySectionID;ancestor=record.parentRatingKey;
    }
    requireThat(section,'PLEX_ACCESS_DENIED','Media library could not be verified.',403);this.library(grant,section);
    return {node,section};
  }
  async catalogItem(grant:PlexGrant,id:string) {
    const {node,section}=await this.catalogNode(grant,id),item=catalogDto(node,section);
    // Plex tags a title with its collections' names only, so they are matched to the library's Collections by name.
    // The list is kept five minutes per viewer; when it can't be read the title simply shows no collections.
    const names=new Set(node.Collection?.map(c=>c.tag));
    if(!names.size||(node.type!=='movie'&&node.type!=='show'))return item;
    try {
      const {collections}=await this.remembered(`collections:${tokenScope(grant)}:${section}`,()=>this.catalogCollections(grant,section),300000);
      const found=collections.filter(c=>names.has(c.title)).slice(0,3).map(({id,title,count,kind,posterUrl})=>({id,title,count,kind,posterUrl}));
      return found.length?{...item,collections:found}:item;
    } catch {return item;}
  }
  // Viewer-requested watch state changes, written with the viewer's own server token so
  // they land in that account's Plex history. Never reachable from a playback session.
  async catalogWatchState(grant:PlexGrant,id:string,action:CatalogAction) {
    requireWritable();
    const {node}=await this.catalogNode(grant,id);
    requireThat(action!=='removeContinue'||node.type==='movie'||node.type==='episode','INVALID_MEDIA','Only movies and episodes appear in Continue Watching.');
    const url=new URL(action==='removeContinue'?'/actions/removeFromContinueWatching':action==='watched'?'/:/scrobble':'/:/unscrobble',this.config.PLEX_URL);
    if(action==='removeContinue')url.searchParams.set('ratingKey',id);
    else {url.searchParams.set('identifier','com.plexapp.plugins.library');url.searchParams.set('key',id);}
    try {
      const r=await this.transport(url,{method:'PUT',headers:this.headers(grant.serverToken),redirect:'error',signal:AbortSignal.timeout(10000)});
      await r.body?.cancel();if(!r.ok)throw new Error();
    } catch {throw new AppError('PLEX_UNAVAILABLE','Plex could not update this title.',502);}
  }
  async catalogGenres(grant:PlexGrant,libraryId:string) {
    this.library(grant,libraryId);
    const url=new URL(`/library/sections/${libraryId}/genre`,this.config.PLEX_URL);
    const result=z.object({MediaContainer:z.object({Directory:z.array(z.object({key:z.union([z.string().regex(/^\d+$/).max(20),z.number().int().nonnegative()]).transform(String),title:z.string().max(200)})).max(2000).default([])})}).parse(await this.json(url,grant.serverToken));
    return {genres:result.MediaContainer.Directory.map(({key,title})=>({id:key,title}))};
  }
  // Like Plex's Categories: each genre's tile shows the backdrop of a random title from it, a different title per
  // genre where the library has one, so tiles don't repeat the same art. Plex does the shuffling, so it costs nothing extra.
  // Kept ten minutes per viewer, so the tiles stay put while browsing and Plex isn't asked once per genre each visit.
  async catalogGenreArt(grant:PlexGrant,libraryId:string) {
    this.library(grant,libraryId);
    return this.remembered(`genre-art:${tokenScope(grant)}:${libraryId}`,()=>this.readGenreArt(grant,libraryId),600000);
  }
  private async readGenreArt(grant:PlexGrant,libraryId:string) {
    const library=this.library(grant,libraryId),{genres}=await this.catalogGenres(grant,libraryId);
    const section=z.union([z.string(),z.number()]).transform(String).optional();
    const page=z.object({MediaContainer:z.object({librarySectionID:section,Metadata:z.array(z.object({ratingKey:z.string().regex(/^\d+$/).max(20),art:z.string().max(500).optional(),librarySectionID:section})).max(8).default([])})});
    const candidates=async(genre:string)=>{
      const url=new URL(`/library/sections/${libraryId}/all`,this.config.PLEX_URL);
      url.searchParams.set('type',library.type==='movie'?'1':'2');url.searchParams.set('genre',genre);url.searchParams.set('sort','random');
      url.searchParams.set('X-Plex-Container-Start','0');url.searchParams.set('X-Plex-Container-Size','8');url.searchParams.set('includeFields','ratingKey,art,librarySectionID');
      // A genre whose lookup fails just keeps its plain tile.
      try {const container=page.parse(await this.json(url,grant.serverToken)).MediaContainer;return container.Metadata.filter(n=>artworkPath(n.art)&&(n.librarySectionID??container.librarySectionID??libraryId)===libraryId).map(n=>({id:n.ratingKey,art:n.art}));}
      catch {return [];}
    };
    const found:{id:string;art?:string}[][]=[];
    for(let i=0;i<genres.length;i+=6)found.push(...await Promise.all(genres.slice(i,i+6).map(g=>candidates(g.id))));
    const used=new Set<string>(),art:Record<string,string>={};
    genres.forEach((g,i)=>{const ids=found[i]??[],pick=ids.find(n=>!used.has(n.id))??ids[0];if(pick){used.add(pick.id);art[g.id]=versioned(`/api/v1/catalog/items/${pick.id}/artwork?kind=tile`,pick.art);}});
    return {art};
  }
  async catalogIndex(grant:PlexGrant,libraryId:string,input:Partial<CatalogQuery>) {
    const library=this.library(grant,libraryId),query=catalogQuery.parse(input);
    requireThat(['all','unwatched'].includes(query.shelf),'INVALID_INDEX','Jump navigation requires a full library listing.');
    // Other sorts read the whole library, so the result is kept per viewer: ten minutes for the full listing (a finished
    // library scan clears it sooner), one minute for Unwatched, which shifts as the viewer watches.
    if(query.sort!=='title'){const sort=query.sort;return this.remembered(`${SORTED_INDEX}${tokenScope(grant)}:${libraryId}:${JSON.stringify(query)}`,()=>this.sortedIndex(grant,libraryId,library.type,query,sort),query.shelf==='unwatched'?60000:600000);}
    const url=new URL(`/library/sections/${libraryId}/firstCharacter`,this.config.PLEX_URL);
    applyCatalogFilters(url,query,library.type);if(query.shelf==='unwatched')url.searchParams.set('unwatched','1');
    const result=z.object({MediaContainer:z.object({Directory:z.array(z.object({title:z.string().max(16),size:z.coerce.number().int().nonnegative().max(1000000)})).max(512).default([])})}).parse(await this.json(url,grant.serverToken));
    let offset=0;const entries=result.MediaContainer.Directory.map(row=>{const value={label:row.title,count:row.size,offset};offset+=row.size;return value;});
    return {entries:entries.filter(e=>e.count>0),total:offset};
  }
  // Plex only buckets by first letter, so other sorts read the sorted field for every item
  // (metadata only, in pages) and bucket the values in that order.
  private async sortedIndex(grant:PlexGrant,libraryId:string,type:string,query:CatalogQuery,sort:Exclude<CatalogQuery['sort'],'title'>) {
    const field=({newest:'addedAt',year:'year',rating:'rating',duration:'duration'} as const)[sort];
    const page=z.object({MediaContainer:z.object({Metadata:z.array(z.object({[field]:z.number().optional()})).max(500).default([]),totalSize:z.coerce.number().int().nonnegative().max(50000).optional()})});
    const fetchPage=async(start:number)=>{
      const url=new URL(`/library/sections/${libraryId}/all`,this.config.PLEX_URL);applyCatalogFilters(url,query,type);
      url.searchParams.set('X-Plex-Container-Start',String(start));url.searchParams.set('X-Plex-Container-Size','500');
      url.searchParams.set('includeFields',field);url.searchParams.set('excludeElements','Media,Role,Director,Writer,Country,Guid,Collection,Producer,Genre,Image');
      return page.parse(await this.json(url,grant.serverToken)).MediaContainer;
    };
    const first=await fetchPage(0),total=first.totalSize??first.Metadata.length,starts:number[]=[];
    for(let start=500;start<total;start+=500)starts.push(start);
    const pages=[first];for(let i=0;i<starts.length;i+=4)pages.push(...await Promise.all(starts.slice(i,i+4).map(fetchPage)));
    const values=pages.flatMap(p=>p.Metadata.map(node=>(node as Record<string,number|undefined>)[field])).slice(0,total);
    return {entries:sortIndex(sort,values),total:values.length};
  }
  // `hidden` gives the TMDb IDs of movies kept off the Recent shelf.
  async catalogPage(grant:PlexGrant,libraryId:string,input:Partial<CatalogQuery>,hidden?:()=>Set<number>):Promise<CatalogPage> {
    const library=this.library(grant,libraryId),query=catalogQuery.parse(input);
    const path=query.shelf==='continue'?'onDeck':query.shelf==='recent'?'recentlyAdded':'all';
    const url=new URL(`/library/sections/${libraryId}/${path}`,this.config.PLEX_URL);
    if(path==='all')applyCatalogFilters(url,query,library.type);
    else {if(query.q)url.searchParams.set('title',query.q);if(query.genre)url.searchParams.set('genre',query.genre);}
    url.searchParams.set('excludeElements','Media,Role,Director,Writer,Country,Guid,Collection,Producer');
    const read=async(start:number,size:number)=>{
      url.searchParams.set('X-Plex-Container-Start',String(start));url.searchParams.set('X-Plex-Container-Size',String(size));
      const container=catalogContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
      requireThat(container.Metadata.length<=size,'PLEX_PAGINATION_INVALID','Plex did not honor the requested page limit.',502);
      requireThat(container.offset===undefined||container.offset===start,'PLEX_PAGINATION_INVALID','Plex returned an unexpected page.',502);
      const items=container.Metadata.map(node=>{requireThat((node.librarySectionID??container.librarySectionID??libraryId)===libraryId,'PLEX_ACCESS_DENIED','Plex returned media outside the requested library.',403);return catalogDto(node,libraryId);});
      return {items,more:container.totalSize!==undefined?start+items.length<container.totalSize:items.length===size,total:container.totalSize};
    };
    // The first page of recent TV reads episodes, 60 at a time, until its cards are settled: a show past the last card
    // turns up, or Plex runs out.
    if(path==='recentlyAdded'&&library.type==='show'&&query.offset===0) {
      const group=()=>groupRecentEpisodes(items,query.limit+1,query.limit);
      const items:CatalogItem[]=[],settled=()=>group().length>query.limit;let more=true;
      for(let start=0;more&&start<600&&!settled();start+=60){const page=await read(start,60);items.push(...page.items);more=page.more;}
      const cards=group();
      return {items:await this.withShowSummaries(grant,cards.slice(0,query.limit)),offset:0,limit:query.limit,hasMore:cards.length>query.limit||more};
    }
    // Recent movies leave out the hidden ones (known by their TMDb guid), reading 60 at a time from the newest until the
    // page is full.
    const hide=path==='recentlyAdded'&&library.type==='movie'?hidden?.():undefined;
    if(hide?.size) {
      url.searchParams.set('includeGuids','1');url.searchParams.set('excludeElements','Media,Role,Director,Writer,Country,Collection,Producer');
      const items:CatalogItem[]=[],end=query.offset+query.limit;let more=true;
      for(let start=0;more&&start<1200&&items.length<=end;start+=60){const page=await read(start,60);items.push(...page.items.filter(i=>!i.tmdbId||!hide.has(i.tmdbId)));more=page.more;}
      return {items:items.slice(query.offset,end),offset:query.offset,limit:query.limit,hasMore:items.length>end||more};
    }
    const {items,more,total}=await read(query.offset,query.limit);
    return {items,offset:query.offset,limit:query.limit,total,hasMore:more};
  }
  // What the server holds, for request statuses: every movie and show with its TMDB/TVDB ids and date added, and
  // every season of each show. Read 500 at a time; `complete` is false when a page failed, so callers keep what they had.
  // A partial scan of `folder` (docs/ARR-REPLACEMENT.md, "Import", step 6), in the library whose location holds it.
  // False when no library does.
  async scanFolder(serverToken: string, folder: string) {
    const sections = z.object({ MediaContainer: z.object({ Directory: z.array(z.object({ key: z.string(),
      Location: z.array(z.object({ path: z.string() })).default([]) })).default([]) }) })
      .parse(await this.json(new URL('/library/sections', this.config.PLEX_URL), serverToken)).MediaContainer.Directory;
    const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, ''), target = norm(folder);
    const locations = sections.flatMap(section => section.Location.map(location => ({ key: section.key, path: location.path })));
    let location = locations.find(l => target === norm(l.path) || target.startsWith(`${norm(l.path)}/`));
    let scanPath = folder;
    if (!location) {
      // A same-host import and Plex can reach the same library through different symlinks.
      // Compare physical paths, then send the folder under the location Plex registered.
      const physicalFolder = await realpath(folder).catch(() => undefined);
      if (!physicalFolder) return false;
      for (const candidate of locations) {
        const root = await realpath(candidate.path).catch(() => undefined);
        if (!root) continue;
        const suffix = relative(root, physicalFolder);
        if (isAbsolute(suffix) || suffix === '..' || suffix.startsWith(`..${sep}`)) continue;
        location = candidate;
        scanPath = join(candidate.path, suffix);
        break;
      }
    }
    if (!location) return false;
    const url = new URL(`/library/sections/${location.key}/refresh`, this.config.PLEX_URL);
    url.searchParams.set('path', scanPath);
    await this.json(url, serverToken);
    return true;
  }
  // A movie's upgrade, once Plex has it: 'waiting' until Plex has scanned the new file in (a part named `fileName`) and
  // read its resolution, so the poster's quality badge, made after, reads the new one. Then its added date is set to
  // `addedAt` (ms) and locked: now for an early copy made real (to the top of Recently Added), else the date it had
  // before, since Plex moves a title up Recently Added whenever a new file shows up.
  async upgradedMovie(serverToken: string, ratingKey: string, fileName: string, addedAt?: number): Promise<'done' | 'waiting'> {
    if (addedAt !== undefined) requireWritable();
    requireThat(/^\d+$/.test(ratingKey), 'INVALID_MEDIA', 'Invalid Plex media identifier.');
    const item = z.object({ MediaContainer: z.object({ Metadata: z.array(z.object({ librarySectionID: z.union([z.string(), z.number()]).transform(String),
      Media: z.array(z.object({ videoResolution: z.string().optional(), Part: z.array(z.object({ file: z.string().optional() })).default([]) })).default([]) })).min(1) }) })
      .parse(await this.json(new URL(`/library/metadata/${ratingKey}`, this.config.PLEX_URL), serverToken)).MediaContainer.Metadata[0]!;
    const name = (path: string) => path.split(/[\\/]/).pop();
    if (!item.Media.some(m => m.videoResolution && m.Part.some(p => p.file && name(p.file) === fileName))) return 'waiting';
    if (addedAt === undefined) return 'done';
    const url = new URL(`/library/sections/${item.librarySectionID}/all`, this.config.PLEX_URL);
    for (const [key, value] of Object.entries({ type: '1', id: ratingKey, 'addedAt.value': String(Math.floor(addedAt / 1000)), 'addedAt.locked': '1' })) url.searchParams.set(key, value);
    await this.json(url, serverToken, 'PUT');
    return 'done';
  }
  async availability(grant:PlexGrant):Promise<PlexAvailability> {
    const libraries=grant.libraries.filter(l=>l.type==='movie'||l.type==='show');
    const result:PlexAvailability={titles:[],seasons:[],complete:true};
    const read=async(library:typeof libraries[number],type:'1'|'2'|'3')=>{
      const nodes:CatalogNode[]=[];
      for(let offset=0;offset<100000;){
        const url=new URL(`/library/sections/${library.key}/all`,this.config.PLEX_URL);
        for(const [key,value] of Object.entries({type,includeGuids:type==='3'?'0':'1',excludeElements:'Media,Role,Director,Writer,Country,Collection,Producer,Image,Genre',
          'X-Plex-Container-Start':String(offset),'X-Plex-Container-Size':'500'}))url.searchParams.set(key,value);
        const page=catalogContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
        nodes.push(...page.Metadata.filter(n=>(n.librarySectionID??page.librarySectionID??library.key)===library.key));
        offset+=page.Metadata.length;
        if(!page.Metadata.length||offset>=(page.totalSize??(page.Metadata.length<500?offset:offset+1)))break;
      }
      return nodes;
    };
    const jobs=libraries.flatMap<{library:typeof libraries[number];type:'1'|'2'|'3'}>(library=>
      library.type==='movie'?[{library,type:'1'}]:[{library,type:'2'},{library,type:'3'}]);
    for(let i=0;i<jobs.length;i+=2){
      const reads=await Promise.allSettled(jobs.slice(i,i+2).map(async job=>({job,nodes:await read(job.library,job.type)})));
      for(const r of reads){
        if(r.status==='rejected'){result.complete=false;continue;}
        const {job,nodes}=r.value;
        for(const node of nodes){
          if(job.type==='3'){
            if(node.type==='season'&&node.parentRatingKey&&node.index!==undefined&&(node.leafCount??1)>0)result.seasons.push({showKey:node.parentRatingKey,season:node.index,addedAt:node.addedAt,...(node.updatedAt?{updatedAt:node.updatedAt}:{}),...(node.leafCount!==undefined?{leafCount:node.leafCount}:{}),ratingKey:node.ratingKey});
            continue;
          }
          const {tmdbId,tvdbId}=catalogDto(node,job.library.key);
          if(node.type==='movie'||node.type==='show')result.titles.push({kind:node.type,ratingKey:node.ratingKey,section:job.library.key,...(tmdbId?{tmdbId}:{}),...(tvdbId?{tvdbId}:{}),...(node.addedAt?{addedAt:node.addedAt}:{}),...(node.updatedAt?{updatedAt:node.updatedAt}:{}),...(node.leafCount!==undefined?{leafCount:node.leafCount}:{})});
        }
      }
    }
    return result;
  }
  // The episodes Plex has of one show (the Plex index reads the library's followed shows), as season and episode numbers with their rating keys
  // and added dates (seconds).
  async showEpisodes(grant:PlexGrant,ratingKey:string):Promise<{season:number;episode:number;ratingKey:string;addedAt?:number}[]> {
    const out:{season:number;episode:number;ratingKey:string;addedAt?:number}[]=[];
    for(let offset=0;offset<20000;){
      const url=new URL(`/library/metadata/${encodeURIComponent(ratingKey)}/allLeaves`,this.config.PLEX_URL);
      for(const [key,value] of Object.entries({excludeElements:'Media,Role,Director,Writer,Country,Guid,Collection,Producer,Genre,Similar,Field,Image',
        'X-Plex-Container-Start':String(offset),'X-Plex-Container-Size':'1000'}))url.searchParams.set(key,value);
      const page=leafContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
      for(const leaf of page.Metadata)if(leaf.type==='episode'&&leaf.parentIndex!==undefined&&leaf.index!==undefined)out.push({season:leaf.parentIndex,episode:leaf.index,ratingKey:leaf.ratingKey,...(leaf.addedAt?{addedAt:leaf.addedAt}:{})});
      offset+=page.Metadata.length;
      if(page.Metadata.length<1000||(page.totalSize!==undefined&&offset>=page.totalSize))break;
    }
    return out;
  }
  // Clean Up (services/cleanup-run.ts), with the owner's token: a title's collections, deleting a title or season from
  // Plex (with its files), and the Leaving Soon collection. Never by title search: every call names a rating key.
  async itemCollections(token:string,ratingKey:string):Promise<string[]> {
    requireThat(/^\d+$/.test(ratingKey),'INVALID_MEDIA','Invalid Plex media identifier.');
    const node=catalogContainer.parse(await this.json(new URL(`/library/metadata/${ratingKey}`,this.config.PLEX_URL),token)).MediaContainer.Metadata[0];
    requireThat(node?.ratingKey===ratingKey,'MEDIA_NOT_FOUND','Media is unavailable.',404);
    return (node.Collection??[]).map(c=>c.tag).filter(Boolean);
  }
  async deleteMetadata(token:string,ratingKey:string) {
    requireWritable();requireThat(/^\d+$/.test(ratingKey),'INVALID_MEDIA','Invalid Plex media identifier.');
    await this.json(new URL(`/library/metadata/${ratingKey}`,this.config.PLEX_URL),token,'DELETE');
  }
  async sectionCollectionList(token:string,section:string):Promise<PlexSectionCollection[]> {
    requireThat(/^\d+$/.test(section),'INVALID_LIBRARY','Invalid Plex library identifier.');
    const container=z.object({MediaContainer:z.object({Metadata:z.array(z.object({ratingKey:plexId,title:z.string(),smart:z.union([z.boolean(),z.string(),z.number()]).optional(),
      addedAt:z.number().optional().catch(undefined)})).default([])})}).parse(await this.json(new URL(`/library/sections/${section}/collections`,this.config.PLEX_URL),token)).MediaContainer;
    return container.Metadata.map(c=>({ratingKey:c.ratingKey,title:c.title,smart:c.smart===true||c.smart==='1'||c.smart===1,...(c.addedAt?{addedAt:c.addedAt}:{})}));
  }
  async collectionChildren(token:string,ratingKey:string):Promise<string[]> {
    requireThat(/^\d+$/.test(ratingKey),'INVALID_MEDIA','Invalid Plex collection identifier.');
    const url=new URL(`/library/collections/${ratingKey}/children`,this.config.PLEX_URL);
    url.searchParams.set('excludeElements','Media,Role,Director,Writer,Country,Guid,Collection,Producer,Genre,Image');
    return z.object({MediaContainer:z.object({Metadata:z.array(z.object({ratingKey:plexId})).default([])})}).parse(await this.json(url,token)).MediaContainer.Metadata.map(m=>m.ratingKey);
  }
  private async libraryUri(token:string,ratingKeys:string[]) {
    requireThat(ratingKeys.length>0&&ratingKeys.every(k=>/^\d+$/.test(k)),'INVALID_MEDIA','Invalid Plex media identifier.');
    const machine=this.config.PLEX_MACHINE_ID??await this.serverIdentity(token);
    return `server://${machine}/com.plexapp.plugins.library/library/metadata/${ratingKeys.join(',')}`;
  }
  // A manual collection of `ratingKeys` in `section`; returns its rating key.
  async createCollection(token:string,section:string,title:string,kind:'movie'|'show',ratingKeys:string[]) {
    requireWritable();requireThat(/^\d+$/.test(section),'INVALID_LIBRARY','Invalid Plex library identifier.');
    const url=new URL('/library/collections',this.config.PLEX_URL);
    for(const [key,value] of Object.entries({type:kind==='movie'?'1':'2',title,smart:'0',sectionId:section,uri:await this.libraryUri(token,ratingKeys)}))url.searchParams.set(key,value);
    const made=z.object({MediaContainer:z.object({Metadata:z.array(z.object({ratingKey:plexId})).default([])})}).parse(await this.json(url,token,'POST')).MediaContainer.Metadata[0];
    if(made)return made.ratingKey;
    const found=(await this.sectionCollectionList(token,section)).find(c=>c.title===title);
    if(!found)throw new AppError('PLEX_UNAVAILABLE','Plex did not create the collection.',502);
    return found.ratingKey;
  }
  async addCollectionItems(token:string,collection:string,ratingKeys:string[]) {
    requireWritable();requireThat(/^\d+$/.test(collection),'INVALID_MEDIA','Invalid Plex collection identifier.');
    const url=new URL(`/library/collections/${collection}/items`,this.config.PLEX_URL);url.searchParams.set('uri',await this.libraryUri(token,ratingKeys));
    await this.json(url,token,'PUT');
  }
  async removeCollectionItem(token:string,collection:string,ratingKey:string) {
    requireWritable();requireThat(/^\d+$/.test(collection)&&/^\d+$/.test(ratingKey),'INVALID_MEDIA','Invalid Plex media identifier.');
    await this.json(new URL(`/library/collections/${collection}/items/${ratingKey}`,this.config.PLEX_URL),token,'DELETE');
  }
  async editSortTitle(token:string,section:string,collection:string,sortTitle:string) {
    requireWritable();requireThat(/^\d+$/.test(section)&&/^\d+$/.test(collection),'INVALID_MEDIA','Invalid Plex collection identifier.');
    const url=new URL(`/library/sections/${section}/all`,this.config.PLEX_URL);
    for(const [key,value] of Object.entries({type:'18',id:collection,'titleSort.value':sortTitle,'titleSort.locked':'1'}))url.searchParams.set(key,value);
    await this.json(url,token,'PUT');
  }
  // The collections engine (services/collections/plex.ts), with the token of the run: any read of the server's own API
  // as JSON, and the changes collections make (create, add, remove, sort, visibility, delete), which need writes allowed.
  // The path is always one the engine built; it stays on the configured Plex server.
  serverRead(token:string,path:string,params:Record<string,string|number>={}) {
    const url=new URL(path,this.config.PLEX_URL);
    requireThat(url.origin===new URL(this.config.PLEX_URL).origin,'INVALID_REQUEST','Plex requests stay on the Plex server.');
    for(const [key,value] of Object.entries(params))url.searchParams.set(key,String(value));
    return this.json(url,token);
  }
  async serverSend(token:string,method:'POST'|'PUT'|'DELETE',path:string,params:Record<string,string|number>={}) {
    requireWritable();
    const url=new URL(path,this.config.PLEX_URL);
    requireThat(url.origin===new URL(this.config.PLEX_URL).origin,'INVALID_REQUEST','Plex requests stay on the Plex server.');
    for(const [key,value] of Object.entries(params))url.searchParams.set(key,String(value));
    return this.json(url,token,method);
  }
  async uploadPoster(token:string,ratingKey:string,image:Buffer) {
    requireWritable();requireThat(/^\d+$/.test(ratingKey),'INVALID_MEDIA','Invalid Plex media identifier.');
    const url=new URL(`/library/metadata/${ratingKey}/posters`,this.config.PLEX_URL),started=performance.now();
    try {
      const r=await this.transport(url,{method:'POST',headers:this.headers(token),body:new Uint8Array(image),redirect:'error',signal:AbortSignal.timeout(30000)});
      await r.body?.cancel();this.observe?.(performance.now()-started,r.ok);
      if(!r.ok)throw new Error(String(r.status));
    } catch {throw new AppError('PLEX_UNAVAILABLE','Plex could not take the poster.',502);}
  }
  // Date Viewed is Plex's watch state for the token making the request. Query episodes in TV libraries
  // so a recently watched episode can seed its series even when the series is still in progress.
  async exploreRecentlyWatched(grant:PlexGrant,now=Date.now()):Promise<ExploreLocalWatch[]> {
    const latest=Math.floor(now/1000), earliest=latest-365*86400, limit=60;
    const libraries=grant.libraries.filter(l=>l.type==='movie'||l.type==='show');
    const watched=new Map<string,{node:CatalogNode;libraryId:string;lastViewedAt:number}>();
    for(let i=0;i<libraries.length;i+=2){
      const reads=await Promise.allSettled(libraries.slice(i,i+2).map(async library=>{
        const type=library.type==='movie'?'movie':'episode';
        const url=new URL(`/library/sections/${this.library(grant,library.key).key}/all`,this.config.PLEX_URL);
        for(const [key,value] of Object.entries({type:type==='movie'?'1':'4',sort:'lastViewedAt:desc',unwatched:'0',includeGuids:'1',
          excludeElements:'Media,Role,Director,Writer,Country,Collection,Producer,Image',
          'X-Plex-Container-Start':'0','X-Plex-Container-Size':String(limit)}))url.searchParams.set(key,value);
        const page=catalogContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
        requireThat(page.Metadata.length<=limit&&(page.offset===undefined||page.offset===0),'PLEX_PAGINATION_INVALID','Plex returned an unexpected watched page.',502);
        return page.Metadata.filter(node=>node.type===type&&(node.librarySectionID??page.librarySectionID??library.key)===library.key)
          .map(node=>({node,libraryId:library.key,lastViewedAt:node.lastViewedAt??0}));
      }));
      for(const read of reads)if(read.status==='fulfilled')for(const item of read.value){
        const {node,libraryId,lastViewedAt}=item;
        const key=node.type==='movie'?node.ratingKey:node.grandparentRatingKey;
        if(!key||!node.viewCount||lastViewedAt<earliest||lastViewedAt>latest)continue;
        const id=`${libraryId}:${key}`;
        if((watched.get(id)?.lastViewedAt??0)<lastViewedAt)watched.set(id,item);
      }
    }
    const recent=[...watched.values()].sort((a,b)=>b.lastViewedAt-a.lastViewedAt||a.node.ratingKey.localeCompare(b.node.ratingKey)).slice(0,40);
    const titles:ExploreLocalWatch[]=[];
    for(let i=0;i<recent.length&&titles.length<30;i+=2){
      const reads=await Promise.allSettled(recent.slice(i,i+2).map(async ({node,libraryId,lastViewedAt})=>{
        const kind=node.type==='movie'?'movie':'show';
        const parent=kind==='show'?await this.catalogNode(grant,node.grandparentRatingKey!,true):undefined;
        if(parent&&(parent.section!==libraryId||parent.node.type!=='show'))return;
        const target=parent?.node??node;
        const {title,year,genres,tmdbId}=catalogDto(target,libraryId);
        const userRating=target.userRating;
        if(tmdbId)return {kind,title,year,genres,tmdbId,lastViewedAt,...(userRating!==undefined?{userRating}:{})} satisfies ExploreLocalWatch;
      }));
      for(const read of reads)if(read.status==='fulfilled'&&read.value){
        const title=read.value;
        if(!titles.some(t=>t.kind===title.kind&&t.tmdbId===title.tmdbId))titles.push(title);
      }
    }
    return titles.slice(0,30);
  }
  // Season and show cards grouped from episodes carry no description, so they take the series' own. A show that
  // can't be read keeps its card without one.
  private async withShowSummaries(grant:PlexGrant,cards:CatalogItem[]) {
    const showOf=(c:CatalogItem)=>!c.summary&&(c.type==='show'?c.id:c.type==='season'?c.showId:undefined);
    const ids=[...new Set(cards.map(showOf).filter((id):id is string=>!!id))];
    const summaries=new Map(await Promise.all(ids.map(async id=>{
      try {return [id,catalogContainer.parse(await this.json(new URL(`/library/metadata/${id}`,this.config.PLEX_URL),grant.serverToken)).MediaContainer.Metadata[0]?.summary??''] as const;}
      catch {return [id,''] as const;}
    })));
    return cards.map(c=>{const id=showOf(c),summary=id?summaries.get(id):undefined;return summary?{...c,summary}:c;});
  }
  // A library's titles added after `sinceMs`, newest first, read page by page until Plex's list gets back to then (at
  // most `max` entries; `complete` says it got there). TV episodes group into one card per show, as on the Recent shelf.
  async addedSince(grant:PlexGrant,libraryId:string,sinceMs:number,max=2000) {
    const library=this.library(grant,libraryId),size=100,items:CatalogItem[]=[];
    let complete=false;
    for(let offset=0;offset<max&&!complete;offset+=size) {
      const url=new URL(`/library/sections/${libraryId}/recentlyAdded`,this.config.PLEX_URL);
      url.searchParams.set('X-Plex-Container-Start',String(offset));url.searchParams.set('X-Plex-Container-Size',String(size));
      url.searchParams.set('excludeElements','Media,Role,Director,Writer,Country,Guid,Collection,Producer');
      const nodes=catalogContainer.parse(await this.json(url,grant.serverToken)).MediaContainer.Metadata;
      requireThat(nodes.length<=size,'PLEX_PAGINATION_INVALID','Plex did not honor the requested page limit.',502);
      complete=nodes.length<size;
      for(const node of nodes) {
        if((node.addedAt??0)*1000<=sinceMs){complete=true;break;}
        requireThat((node.librarySectionID??libraryId)===libraryId,'PLEX_ACCESS_DENIED','Plex returned media outside the requested library.',403);
        items.push(catalogDto(node,libraryId));
      }
    }
    return {items:library.type==='show'?groupRecentEpisodes(items):items,complete};
  }
  // Plex Media Server's notification feed, which pushes library changes as they happen. The token goes in a header,
  // which Node's WebSocket takes though the DOM typings don't.
  notificationSocket(grant:PlexGrant) {
    const url=new URL('/:/websockets/notifications',this.config.PLEX_URL);url.protocol=url.protocol==='https:'?'wss:':'ws:';
    return new WebSocket(url,{headers:this.headers(grant.serverToken)} as unknown as string[]);
  }
  async catalogChildren(grant:PlexGrant,id:string,input:Partial<CatalogQuery>):Promise<CatalogPage> {
    const {node,section}=await this.catalogNode(grant,id),query=catalogQuery.parse(input);
    requireThat(node.type==='show'||node.type==='season','INVALID_MEDIA','Only shows and seasons have browsable children.');
    const url=new URL(`/library/metadata/${id}/children`,this.config.PLEX_URL);
    url.searchParams.set('sort','index:asc');
    url.searchParams.set('X-Plex-Container-Start',String(query.offset));url.searchParams.set('X-Plex-Container-Size',String(query.limit));
    const container=catalogContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
    requireThat(container.Metadata.length<=query.limit&&(container.offset===undefined||container.offset===query.offset),'PLEX_PAGINATION_INVALID','Plex returned an unexpected child page.',502);
    const items=container.Metadata.map(child=>{
      requireThat((child.librarySectionID??container.librarySectionID??section)===section&&child.type===(node.type==='show'?'season':'episode')&&(!child.parentRatingKey||child.parentRatingKey===id),'PLEX_ACCESS_DENIED','Plex returned unrelated child media.',403);
      return catalogDto(child,section);
    });
    return {items,offset:query.offset,limit:query.limit,total:container.totalSize,hasMore:container.totalSize!==undefined?query.offset+items.length<container.totalSize:items.length===query.limit};
  }
  // The library's Collections view, A–Z like Plex.
  async catalogCollections(grant:PlexGrant,libraryId:string):Promise<{collections:CatalogCollection[]}> {
    this.library(grant,libraryId);
    const url=new URL(`/library/sections/${libraryId}/collections`,this.config.PLEX_URL);
    url.searchParams.set('sort','titleSort:asc');url.searchParams.set('X-Plex-Container-Start','0');url.searchParams.set('X-Plex-Container-Size','2000');
    const container=collectionsContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
    return {collections:container.Metadata.filter(c=>c.type==='collection'&&(c.librarySectionID??container.librarySectionID??libraryId)===libraryId).map(collectionDto)};
  }
  // Collections Plex promotes to this viewer's Home, in Plex's order. Read with the viewer's own token, so Plex
  // applies its own-home vs shared-home visibility; only hubs from the viewer's libraries are kept.
  async homeCollections(grant:PlexGrant) {
    const keys=grant.libraries.filter(l=>['movie','show'].includes(l.type)).map(l=>l.key);
    if(!keys.length)return {collections:[]};
    const url=new URL('/hubs/promoted',this.config.PLEX_URL);
    url.searchParams.set('contentDirectoryID',keys.join(','));url.searchParams.set('pinnedContentDirectoryID',keys.join(','));url.searchParams.set('count','1');
    // Each collection is read back like any other, which checks its library is the viewer's; one that fails is left off.
    const ids=promotedCollectionIds(promotedHubs.parse(await this.json(url,grant.serverToken))).slice(0,20);
    const found=await Promise.all(ids.map(id=>this.rememberedCollection(grant,id).then(({node,section})=>({id,title:node.title,libraryId:section}),()=>undefined)));
    return {collections:found.filter(c=>c!==undefined)};
  }
  private async rememberedCollection(grant:PlexGrant,id:string) {
    const {node,section}=await this.remembered(`collection:${tokenScope(grant)}:${id}`,()=>this.collectionNode(grant,id));
    this.library(grant,section);return {node,section};
  }
  private async collectionNode(grant:PlexGrant,id:string) {
    requireThat(/^\d+$/.test(id),'INVALID_MEDIA','Invalid Plex collection identifier.');
    const container=collectionsContainer.parse(await this.json(new URL(`/library/metadata/${id}`,this.config.PLEX_URL),grant.serverToken)).MediaContainer;
    const node=container.Metadata[0];requireThat(container.Metadata.length===1&&node?.ratingKey===id&&node.type==='collection','MEDIA_NOT_FOUND','That collection is unavailable.',404);
    const section=node.librarySectionID??container.librarySectionID;requireThat(section,'PLEX_ACCESS_DENIED','Collection library could not be verified.',403);
    this.library(grant,section);return {node,section};
  }
  async catalogCollection(grant:PlexGrant,id:string) {const {node,section}=await this.collectionNode(grant,id);return {...collectionDto(node),libraryId:section};}
  async catalogCollectionItems(grant:PlexGrant,id:string,input:Partial<CatalogQuery>):Promise<CatalogPage> {
    const {section}=await this.collectionNode(grant,id),query=catalogQuery.parse(input);
    const url=new URL(`/library/collections/${id}/children`,this.config.PLEX_URL);
    url.searchParams.set('X-Plex-Container-Start',String(query.offset));url.searchParams.set('X-Plex-Container-Size',String(query.limit));
    url.searchParams.set('excludeElements','Media,Role,Director,Writer,Country,Guid,Collection,Producer');
    const container=catalogContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
    requireThat(container.Metadata.length<=query.limit&&(container.offset===undefined||container.offset===query.offset),'PLEX_PAGINATION_INVALID','Plex returned an unexpected collection page.',502);
    const items=container.Metadata.map(child=>{requireThat((child.librarySectionID??container.librarySectionID??section)===section,'PLEX_ACCESS_DENIED','Plex returned media outside the collection’s library.',403);return catalogDto(child,section);});
    return {items,offset:query.offset,limit:query.limit,total:container.totalSize,hasMore:container.totalSize!==undefined?query.offset+items.length<container.totalSize:items.length===query.limit};
  }
  async collectionArtwork(grant:PlexGrant,id:string,version?:string,scale:1|2=1) {
    let {node}=await this.rememberedCollection(grant,id);
    if(version&&!collectionArtwork(node)?.endsWith(`/${version}`)){this.nodes.delete(`collection:${tokenScope(grant)}:${id}`);({node}=await this.rememberedCollection(grant,id));}
    const path=collectionArtwork(node);
    requireThat(path,'ARTWORK_NOT_FOUND','Artwork is unavailable.',404);
    return this.cachedArtwork(grant,path,'poster',scale);
  }
  // A movie, episode, season, whole show, collection or category as the playable items a custom channel would air,
  // with the media details needed to judge channel playback. Read with the administrator's grant. Shows and seasons
  // come in season then episode order. A collection keeps its Plex order and a category (genre) is A–Z; each show in
  // either expands in place, in episode order. Collections are `collection:<id>`, categories `genre:<library>:<genre>`.
  async channelMedia(grant:PlexGrant,id:string):Promise<{root:ChannelRoot;items:ChannelMedia[]}> {
    const items:ChannelMedia[]=[];
    const collection=/^collection:(\d{1,20})$/.exec(id),genre=/^genre:(\d{1,20}):(\d{1,20})$/.exec(id);
    if(collection||genre) {
      let section:string,title:string,path:string;const params:Record<string,string>={};
      if(collection) {
        const key=collection[1]!,container=collectionContainer.parse(await this.json(new URL(`/library/metadata/${key}`,this.config.PLEX_URL),grant.serverToken)).MediaContainer;
        const record=container.Metadata[0];requireThat(container.Metadata.length===1&&record?.ratingKey===key&&record.type==='collection','MEDIA_NOT_FOUND','That collection is unavailable.',404);
        section=record.librarySectionID??container.librarySectionID??'';requireThat(section,'PLEX_ACCESS_DENIED','Collection library could not be verified.',403);
        this.library(grant,section);title=record.title;path=`/library/collections/${key}/children`;
      } else {
        section=genre![1]!;const library=this.library(grant,section),match=(await this.catalogGenres(grant,section)).genres.find(g=>g.id===genre![2]);
        requireThat(match,'MEDIA_NOT_FOUND','That category is unavailable.',404);
        title=`${match.title} ${library.type==='movie'?'movies':'shows'}`;path=`/library/sections/${section}/all`;
        Object.assign(params,{type:library.type==='movie'?'1':'2',genre:match.id,sort:'titleSort:asc'});
      }
      const top = await this.leaves(grant,path,section,params);
      const showLeaves = top.filter(l => l.type === 'show');
      const episodesByShow = new Map<string, Leaf[]>();
      if (showLeaves.length) {
        let next = 0;
        const worker = async () => {
          while (next < showLeaves.length) {
            const leaf = showLeaves[next++]!;
            episodesByShow.set(leaf.ratingKey, await this.leaves(grant, `/library/metadata/${leaf.ratingKey}/allLeaves`, section));
          }
        };
        await Promise.all(Array.from({ length: Math.min(4, showLeaves.length) }, worker));
      }
      for(const leaf of top) {
        if(leaf.type==='show')for(const episode of episodesByShow.get(leaf.ratingKey)??[])this.pushMedia(items,episode);
        else this.pushMedia(items,leaf);
      }
      return {root:{id,type:collection?'collection':'genre',title},items};
    }
    const {node,section}=await this.catalogNode(grant,id);
    const path=node.type==='show'?`/library/metadata/${id}/allLeaves`:node.type==='season'?`/library/metadata/${id}/children`:`/library/metadata/${id}`;
    for(const leaf of await this.leaves(grant,path,section,{},node.type==='movie'||node.type==='episode'))this.pushMedia(items,leaf);
    return {root:{id,type:node.type,title:node.type==='season'&&node.parentTitle?`${node.parentTitle} · ${node.title}`:node.title,season:node.type==='season'?node.index:undefined},items};
  }
  // Every page of a Plex listing, checked to stay inside the library. Capped so one selection can't flood a channel.
  private async leaves(grant:PlexGrant,path:string,section:string,params:Record<string,string>={},single=false) {
    const out:Leaf[]=[];
    for(let offset=0;;offset+=200) {
      const url=new URL(path,this.config.PLEX_URL);
      for(const [k,v] of Object.entries(params))url.searchParams.set(k,v);
      url.searchParams.set('X-Plex-Container-Start',String(offset));url.searchParams.set('X-Plex-Container-Size','200');
      if(!('excludeElements' in params))url.searchParams.set('excludeElements','Role,Director,Writer,Country,Guid,Collection,Producer,Genre,Similar,Field');
      const container=leafContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
      for(const leaf of container.Metadata) {
        requireThat((leaf.librarySectionID??container.librarySectionID??section)===section,'PLEX_ACCESS_DENIED','Plex returned media outside the library.',403);
        out.push(leaf);
      }
      requireThat(out.length<=5000,'SELECTION_TOO_LARGE',tooLarge,413);
      if(single||container.Metadata.length<200||(container.totalSize!==undefined&&offset+200>=container.totalSize))break;
    }
    return out;
  }
  private pushMedia(items:ChannelMedia[],leaf:Leaf) {
    if(leaf.type!=='movie'&&leaf.type!=='episode')return;
    requireThat(items.length<5000,'SELECTION_TOO_LARGE',tooLarge,413);
    const media=leaf.Media[0];
    items.push({mediaId:leaf.ratingKey,kind:leaf.type,title:leaf.title,showTitle:leaf.grandparentTitle,showId:leaf.grandparentRatingKey,seasonId:leaf.parentRatingKey,
      season:leaf.type==='episode'?leaf.parentIndex:undefined,episode:leaf.type==='episode'?leaf.index:undefined,year:leaf.year,date:leaf.originallyAvailableAt,
      durationMs:Math.round(media?.duration??leaf.duration??0),video:media&&{codec:media.videoCodec,width:media.width,height:media.height,container:media.container}});
  }
  // The Plex collections of a movie or TV library, for the channel picker.
  async channelCollections(grant:PlexGrant,libraryId:string) {
    this.library(grant,libraryId);
    const url=new URL(`/library/sections/${libraryId}/collections`,this.config.PLEX_URL);
    url.searchParams.set('X-Plex-Container-Start','0');url.searchParams.set('X-Plex-Container-Size','1000');
    const container=collectionContainer.parse(await this.json(url,grant.serverToken)).MediaContainer;
    return {collections:container.Metadata.filter(c=>c.type==='collection'&&(c.librarySectionID??container.librarySectionID??libraryId)===libraryId)
      .map(c=>({id:`collection:${c.ratingKey}`,title:c.title,count:c.childCount,kind:c.subtype==='show'?'show' as const:'movie' as const}))};
  }
  // `version` is the `v` the page asked for: remembered metadata naming other art is read again, so a new address
  // (which browsers keep for good) never gets the old picture.
  async artwork(grant:PlexGrant,id:string,kind:ArtworkKind,version?:string,scale:1|2=1) {
    const pick=(node:CatalogNode)=>kind==='logo'?logoPath(node):artworkPath(kind==='backdrop'||kind==='tile'?node.art:node.thumb??node.parentThumb??node.grandparentThumb);
    const key=`item:${tokenScope(grant)}:${id}`,read=()=>this.remembered(key,()=>this.catalogNode(grant,id));
    let {node,section}=await read();
    if(version&&!pick(node)?.endsWith(`/${version}`)){this.nodes.delete(key);({node,section}=await read());}
    this.library(grant,section);
    const path=pick(node);requireThat(path,'ARTWORK_NOT_FOUND','Artwork is unavailable.',404);
    return this.cachedArtwork(grant,path,kind,scale);
  }
  // `scale` 2 is a double-size poster for high-density screens (other kinds are already large).
  private cachedArtwork(grant:PlexGrant,path:string,kind:ArtworkKind,scale:1|2=1) {
    if(kind!=='poster')scale=1;
    const cacheKey=JSON.stringify([path,kind,scale]);
    const cached=this.images.get(cacheKey);if(cached)return cached;
    let pending=this.imageRequests.get(cacheKey);
    if(!pending){pending=this.loadArtwork(path,kind,grant.serverToken,scale).then(image=>{this.images.set(cacheKey,image);return image;}).finally(()=>this.imageRequests.delete(cacheKey));this.imageRequests.set(cacheKey,pending);}
    return pending;
  }
  // Logos are transparent, so they come as PNG. Everything else asks for WebP, about half the size of Plex's JPEG for
  // the same picture. Plex doesn't document `format=webp`, so if it answers that with anything but a picture (other than
  // a 404, which means there is no such art), the picture is asked for again in Plex's default JPEG.
  private async loadArtwork(path:string,kind:ArtworkKind,serverToken:string,scale:1|2) {
    const format=kind==='logo'?'png':'webp';
    let image=await this.transcodeArtwork(path,kind,serverToken,scale,format);
    if(image==='refused'&&format==='webp')image=await this.transcodeArtwork(path,kind,serverToken,scale);
    if(typeof image==='string')throw new AppError('ARTWORK_NOT_FOUND','Artwork is unavailable.',404);
    return image;
  }
  // Plex's answer: the picture, 'missing' (a 404) or 'refused' (any other status, or not a picture). A timeout or a
  // picture over the size limit throws, and is not asked for again.
  private async transcodeArtwork(path:string,kind:ArtworkKind,serverToken:string,scale:1|2,format?:'png'|'webp'):Promise<{bytes:Buffer;type:string}|'missing'|'refused'> {
    const url=new URL('/photo/:/transcode',this.config.PLEX_URL),[width,height]=kind==='poster'?[360*scale,540*scale]:kind==='logo'?[800,400]:kind==='tile'?[800,450]:[1280,720];
    url.searchParams.set('url',path);url.searchParams.set('width',String(width));url.searchParams.set('height',String(height));url.searchParams.set('minSize','1');url.searchParams.set('upscale','0');
    if(format)url.searchParams.set('format',format);
    try {
      const response=await this.transport(url,{headers:this.headers(serverToken),redirect:'error',signal:AbortSignal.timeout(10000)});
      const type=response.headers.get('content-type')?.split(';')[0];
      if(!response.ok||!type||!['image/jpeg','image/png','image/webp','image/gif'].includes(type)){await response.body?.cancel();return response.status===404?'missing':'refused';}
      const reader=response.body?.getReader();requireThat(reader,'ARTWORK_NOT_FOUND','Artwork is unavailable.',404);let size=0;const chunks:Uint8Array[]=[];
      try {while(true){const chunk=await reader.read();if(chunk.done)break;size+=chunk.value.length;requireThat(size<=6*1024*1024,'ARTWORK_LIMIT','Artwork exceeded its size limit.',502);chunks.push(chunk.value);}}
      finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
      requireThat(size>0,'ARTWORK_NOT_FOUND','Artwork is unavailable.',404);return {bytes:Buffer.concat(chunks),type};
    }catch(error){if(error instanceof AppError)throw error;throw new AppError('ARTWORK_UNAVAILABLE','Artwork could not be loaded.',502);}
  }
  async directPart(grant: PlexGrant, item: PlexMetadata, range?: string, signal?: AbortSignal) {
    const key = item.Media[0]?.Part[0]?.key;
    requireThat(key && /^\/library\/parts\/\d+\/\d+\/file(?:\.[a-zA-Z0-9]+)?$/.test(key), 'SOURCE_INCOMPATIBLE', 'Unsupported Plex part reference.', 422);
    const connection = new AbortController(), timer = setTimeout(() => connection.abort(), 10000);
    let response: Response;
    try {response = await this.transport(new URL(key, this.config.PLEX_URL), { headers: { ...this.headers(grant.serverToken), ...(range ? { Range: range } : {}) }, redirect: 'error', signal: signal ? AbortSignal.any([signal, connection.signal]) : connection.signal });}
    catch {throw new AppError('PLEX_STREAM_FAILED', 'Plex media delivery failed.', 502);}
    finally {clearTimeout(timer);}
    if (![200, 206, 416].includes(response.status)) { await response.body?.cancel(); throw new AppError('PLEX_STREAM_FAILED', 'Plex media delivery failed.', 502); }
    const type = response.headers.get('content-type')?.split(';')[0] ?? '';
    if (response.status !== 416 && !/^(video\/|audio\/|application\/octet-stream$)/.test(type)) {await response.body?.cancel(); throw new AppError('SOURCE_INCOMPATIBLE', 'Plex returned an unsupported media type.', 422);}
    return response;
  }
  // A sidecar subtitle file is small and fetched alone; an embedded track needs the whole part.
  async subtitleSource(grant: PlexGrant, item: PlexMetadata, key: string | undefined, signal?: AbortSignal) {
    if (!key) return this.directPart(grant, item, undefined, signal);
    requireThat(/^\/library\/streams\/\d+$/.test(key), 'SOURCE_INCOMPATIBLE', 'Unsupported Plex subtitle reference.', 422);
    let response: Response;
    try { response = await this.transport(new URL(key, this.config.PLEX_URL), { headers: { ...this.headers(grant.serverToken), Accept: '*/*' }, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) }); }
    catch { throw new AppError('PLEX_STREAM_FAILED', 'Plex subtitle delivery failed.', 502); }
    if (!response.ok) { await response.body?.cancel(); throw new AppError('PLEX_STREAM_FAILED', 'Plex subtitle delivery failed.', 502); }
    return response;
  }
  // Generic profile fully described by X-Plex-Client-Profile-Extra, so Plex only
  // offers what this browser accepts. Subtitles are never burned in: that would
  // silently turn a stream copy into a video encode.
  transcodeParams(ratingKey: string, session: string, profile: TranscodeProfile, audioStreamId?: string) {
    const target = 'type=videoProfile&context=streaming&protocol=hls';
    const extra = [`add-transcode-target(${target}&container=mpegts&videoCodec=${profile.videoCodecs.join(',')}&audioCodec=${profile.audioCodecs.join(',')}&subtitleCodec=&replace=true)`,
      ...profile.audioCodecs.map(codec => `add-transcode-target-audio-codec(${target}&audioCodec=${codec})`),
      ...profile.audioCodecs.map(codec => `add-limitation(scope=videoAudioCodec&scopeName=${codec}&type=upperBound&name=audio.channels&value=${codec === 'mp3' ? 2 : 6})`),
      ...(profile.maxWidth ? [`add-limitation(scope=videoCodec&scopeName=*&type=upperBound&name=video.width&value=${profile.maxWidth})`] : []),
      ...(profile.maxHeight ? [`add-limitation(scope=videoCodec&scopeName=*&type=upperBound&name=video.height&value=${profile.maxHeight})`] : []),
      ...(profile.maxBitrateKbps ? [`add-limitation(scope=videoCodec&scopeName=*&type=upperBound&name=video.bitrate&value=${profile.maxBitrateKbps})`] : [])];
    return new URLSearchParams({ path: `/library/metadata/${ratingKey}`, mediaIndex: '0', partIndex: '0', protocol: 'hls', fastSeek: '1', directPlay: '0', directStream: '1', directStreamAudio: '1',
      copyts: '1', hasMDE: '1', location: 'lan', mediaBufferSize: '102400', subtitles: 'none', offset: '0', session, 'X-Plex-Session-Identifier': session,
      'X-Plex-Platform': 'Generic', 'X-Plex-Client-Platform': 'Generic', 'X-Plex-Client-Profile-Name': 'Generic', 'X-Plex-Client-Profile-Extra': extra.join('+'),
      // Plex follows the part's persisted selection (see selectAudioStream); the explicit ID keeps the request self-describing.
      ...(audioStreamId ? { audioStreamID: audioStreamId } : {}),
      // Plex's own bitrate ceiling (kbps), alongside the profile limitation above.
      ...(profile.maxBitrateKbps ? { maxVideoBitrate: String(profile.maxBitrateKbps) } : {}) });
  }
  async transcodeDecision(grant: PlexGrant, params: URLSearchParams) {
    const url = new URL(`${transcodeRoot}decision?${params}`, this.config.PLEX_URL);
    const result = decisionSchema.parse(await this.json(url, grant.serverToken)).MediaContainer;
    const streams = result.Metadata[0]?.Media[0]?.Part[0]?.Stream;
    requireThat(streams && (result.generalDecisionCode ?? 1000) < 2000, 'PLEX_TRANSCODE_REFUSED', 'Plex cannot prepare a browser-compatible stream for this title.', 422);
    const decision = (type: number) => { const s = streams.find(x => x.streamType === type); return s ? s.decision ?? 'copy' : undefined; };
    return { video: decision(1), audio: decision(2), audioStreamId: streams.find(x => x.streamType === 2)?.id };
  }
  // Plex's transcoder uses the part's selected audio stream, which Plex stores per
  // account and shares with that account's other Plex clients, exactly as Plex Web does.
  async selectAudioStream(grant: PlexGrant, item: PlexMetadata, streamId: string) {
    if (readOnly()) return;
    const part = item.Media[0]?.Part[0], partId = part?.key.match(/^\/library\/parts\/(\d+)\//)?.[1];
    requireThat(partId && /^\d+$/.test(streamId) && part?.Stream?.some(s => s.streamType === 2 && s.id === streamId), 'INVALID_AUDIO', 'Audio track is not part of this media.');
    const url = new URL(`/library/parts/${partId}`, this.config.PLEX_URL); url.searchParams.set('audioStreamID', streamId); url.searchParams.set('allParts', '1');
    try {
      const r = await this.transport(url, { method: 'PUT', headers: this.headers(grant.serverToken), redirect: 'error', signal: AbortSignal.timeout(10000) });
      await r.body?.cancel(); if (!r.ok) throw new Error();
    } catch { throw new AppError('PLEX_UNAVAILABLE', 'Plex could not switch the audio track.', 502); }
  }
  // Fetch one transcoder resource with the server token in a header only.
  async transcodeResource(grant: PlexGrant, path: string, signal?: AbortSignal) {
    const url = new URL(path, this.config.PLEX_URL);
    requireThat(url.origin === new URL(this.config.PLEX_URL).origin && url.pathname.startsWith(transcodeRoot), 'INVALID_MEDIA', 'Unsupported transcoder path.', 400);
    const connection = AbortSignal.timeout(60000);
    let response: Response;
    try { response = await this.transport(url, { headers: { ...this.headers(grant.serverToken), Accept: '*/*' }, redirect: 'error', signal: signal ? AbortSignal.any([signal, connection]) : connection }); }
    catch { throw new AppError('PLEX_STREAM_FAILED', 'Plex media delivery failed.', 502); }
    if (!response.ok) { await response.body?.cancel(); throw new AppError(response.status === 404 ? 'SESSION_NOT_FOUND' : 'PLEX_STREAM_FAILED', 'Plex media delivery failed.', response.status === 404 ? 404 : 502); }
    return { response, url };
  }
  // Everything playing on the Plex server, from any Plex app (owner token only), for Admin › Activity. tk.box's own
  // streams appear too (its transcodes and timeline reports), so they are left out here; tk.box tracks them itself.
  async sessionSnapshot(grant: PlexGrant) {
    const data = sessionsSchema.parse(await this.json(new URL('/status/sessions', this.config.PLEX_URL), grant.serverToken));
    const rows: PlexSession[] = [], local: { sessionKey: string; ratingKey: string }[] = [];
    for (const item of data.MediaContainer.Metadata) {
      if (item.Player?.machineIdentifier !== this.clientId && item.Player?.product !== 'tk.box') rows.push(item);
      else if (item.sessionKey && item.ratingKey) local.push({ sessionKey: item.sessionKey, ratingKey: item.ratingKey });
    }
    return { rows, local };
  }
  async sessions(grant: PlexGrant) {
    return (await this.sessionSnapshot(grant)).rows;
  }
  async terminateSession(grant: PlexGrant, sessionId: string, reason: string) {
    requireWritable();
    const url = new URL('/status/sessions/terminate', this.config.PLEX_URL);
    url.searchParams.set('sessionId', sessionId); url.searchParams.set('reason', reason);
    const r = await this.transport(url, { headers: this.headers(grant.serverToken), redirect: 'error', signal: AbortSignal.timeout(10000) }).catch(() => undefined);
    await r?.body?.cancel();
    // Plex only lets Plex Pass servers end a stream.
    requireThat(r?.ok, r?.status === 401 || r?.status === 403 ? 'PLEX_TERMINATE_REFUSED' : 'PLEX_UNAVAILABLE', r?.status === 401 || r?.status === 403 ? 'Plex refused to stop that stream. Stopping other apps’ streams needs Plex Pass.' : 'Plex could not stop that stream.', 502);
  }
  async transcodeControl(grant: PlexGrant, action: 'ping' | 'stop', session: string) {
    const url = new URL(`${transcodeRoot}${action}`, this.config.PLEX_URL); url.searchParams.set('session', session);
    const r = await this.transport(url, { headers: this.headers(grant.serverToken), redirect: 'error', signal: AbortSignal.timeout(10000) });
    await r.body?.cancel(); requireThat(r.ok, 'PLEX_STREAM_FAILED', 'Plex transcoder is unavailable.', 502);
  }
  async reportVod(grant: PlexGrant, ratingKey: string, timeMs: number, state: 'playing' | 'paused' | 'stopped', durationMs: number) {
    if (readOnly()) return;  // Watch progress is a write too
    const url = new URL('/:/timeline', this.config.PLEX_URL);
    for (const [k, v] of Object.entries({ ratingKey, key: `/library/metadata/${ratingKey}`, time: Math.round(timeMs), state, duration: Math.round(durationMs) })) url.searchParams.set(k, String(v));
    // Only the VOD service can call this, after loading immutable session mode and ownership.
    try {
      const r = await this.transport(url, { headers: this.headers(grant.serverToken), redirect: 'error', signal: AbortSignal.timeout(10000) });
      await r.body?.cancel(); if (!r.ok) throw new Error();
    } catch { throw new AppError('PLEX_PROGRESS_FAILED', 'Plex progress could not be synchronized.', 502); }
  }
}

