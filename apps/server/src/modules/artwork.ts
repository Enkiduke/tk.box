import { resolve } from 'node:path';
import { preview } from '../errors.js';
import { defineModule } from './module.js';
import { artworkMigrations } from './migrations/artwork.js';
import { ArtworkStore } from '../persistence/artwork-store.js';
import { ArtworkEngine } from '../services/artwork-engine.js';
import { CollectionsStore } from '../persistence/collections-store.js';
import { CollectionsRunner } from '../services/collections/runner.js';
import { ArtworkWorker } from '../services/artwork-worker.js';
import { ArtworkSchedule, type ScheduleState, type Task } from '../services/artwork-schedule.js';
import type { Job } from '../services/jobs.js';
import { registerArtwork } from '../artwork-api.js';
import type { PlexGrant } from '../providers/plex.js';

type Deps = {
  // How many streams are playing, in tk.box or any Plex app: anyone streaming holds back the nightly full collections run.
  streaming: (grant: PlexGrant) => Promise<number>;
};

// Admin › Artwork: posters and logos made by the artwork engine, which runs as a separate Python process apart from every
// playback path, and the Plex collections tk.box keeps (services/collections, in the server). TMDB is the shared client (ctx.tmdb); every provider key (TMDB, TVDB, Fanart.tv, MDBList)
// is a service key in Admin › Connections.
export const artworkModule = defineModule({
  name: 'artwork',
  migrations: artworkMigrations,
  access: 'admin',
  setup(routes, { config, db, vault, plex, bus, plexOwner, serviceKeys, tmdb, jobs, log }, { streaming }: Deps) {
    const store = new ArtworkStore(db, vault, resolve('apps/artwork/defaults.json'));
    const engine = new ArtworkEngine(store, { python: config.PYTHON_PATH, script: resolve('apps/artwork/artwork_engine.py'),
      dataDir: config.DATA_DIR, cacheDir: config.CACHE_DIR, get plexUrl() { return config.PLEX_URL; } }, (message, detail) => log.info(message, detail), () => serviceKeys.providers());
    const worker = new ArtworkWorker(engine, (message, detail) => log.warn(message, detail));
    engine.useWorker(worker);
    // Files left by the collections engine before it moved into the server become table rows, once.
    const collections = new CollectionsStore(db);
    collections.importFiles(engine.workDir, (message, detail) => log.warn(message, detail));
    engine.useCollections(new CollectionsRunner({ plex, tmdb, mdblistKey: () => serviceKeys.providers().mdblist, artwork: store, store: collections }), collections);
    const schedule = new ArtworkSchedule(store, engine, plex, () => plexOwner.grant(), (message, detail) => log.warn(message, detail), streaming);
    bus.on('plex.library.changed', ({ sections }) => schedule.finished(sections));
    bus.on('library.title.upgraded', ({ ratingKey, section, title }) => void schedule.upgraded(ratingKey, title, section)
      .catch(e => log.warn('artwork: an upgraded title’s poster wasn’t queued', { ratingKey, error: (e as Error).message })));
    bus.on('plex.notifications.connecting', ({ grant }) => schedule.notificationLibraries(grant));
    engine.finished = () => {
      bus.emit('library.edited', { by: 'artwork' });
      const { add, remove } = engine.takeAcquisitions();
      // Seasonal downloads: tk.box's library adds and removes them.
      if (add.length || remove.length) bus.emit('collections.acquire', { tmdbIds: add, removeIds: remove });
    };
    registerArtwork(routes, store, engine, worker, schedule, tmdb, () => serviceKeys.providers());
    // Admin › Schedule. A note starting "Waiting" is a run held back (no Plex admin token, streams playing).
    const status = ({ lastRun, note }: ScheduleState) => ({ lastRun, note, waiting: note?.startsWith('Waiting') });
    const job = (id: Task | 'added' | 'collections-added', label: string, section: 'artwork' | 'collections', scheduled: Job['schedule'], state: () => ScheduleState): Job =>
      ({ id: `artwork.${id}`, label, area: section === 'artwork' ? 'Artwork' : 'Collections', section, schedule: scheduled, status: () => status(state()),
        run: by => id === 'added' || id === 'collections-added' ? schedule.tick(new Date(), id) : schedule.runNow(id, by.actor, by.grant) });
    jobs.add(
      job('scrub', 'Update changed titles', 'artwork', () => store.settings().schedules.scrub, () => schedule.states().scrub),
      job('added', 'Artwork for newly added', 'artwork', () => store.settings().schedules.added, () => schedule.states().added),
      job('collections-custom', 'Custom and seasonal collections', 'collections', () => store.collections().schedules.custom, () => schedule.collectionStates().custom),
      job('collections-all', 'Update every collection', 'collections', () => store.collections().schedules.all, () => schedule.collectionStates().all),
      job('collections-added', 'Collections for newly added', 'collections', () => store.collections().schedules.added, () => schedule.collectionStates().added));
    return {
      api: { store, engine,
        // Which collections downloaded each movie (Admin › Manage's Source column), and the downloads kept off Recently added.
        collectionMovies: () => engine.collectionMovies(), hiddenFromRecent: () => engine.hiddenFromRecent(),
        // The library's shows' air days, for the status banners (the library module hands them over).
        useAirings: (read: Parameters<ArtworkEngine['useAirings']>[0]) => engine.useAirings(read),
        // The library's cams' home release days, for their status banner.
        useHomeReleases: (read: Parameters<ArtworkEngine['useHomeReleases']>[0]) => engine.useHomeReleases(read) },
      start() { if (!preview()) schedule.start(); },
      stop() { schedule.close(); worker.close(); engine.close(); }
    };
  }
});
