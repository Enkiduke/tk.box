import type {FastifyInstance,FastifyReply,FastifyRequest} from 'fastify';
import {randomUUID} from 'node:crypto';
import {mkdir,unlink,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {z} from 'zod';
import type {PlexGrant} from './providers/plex.js';
import {ExploreImages} from './providers/explore-images.js';
import {ArtworkCache} from './providers/artwork-cache.js';
import {ArtworkStore,artworkCollectionsInput,artworkSettingsInput,layoutName,layoutValue} from './persistence/artwork-store.js';
import type {ProviderKeys} from './persistence/service-keys.js';
import type {ArtworkEngine,ArtworkRun} from './services/artwork-engine.js';
import type {ArtworkWorker} from './services/artwork-worker.js';
import type {ArtworkSchedule} from './services/artwork-schedule.js';
import {ArtworkFiles,imageType} from './services/artwork-files.js';
import {ArtworkPictures,type PlexJson} from './services/artwork-pictures.js';
import {AppError,readOnly,requireThat} from './errors.js';
import {viewer} from './modules/access.js';
import type {TmdbTitles} from './providers/tmdb-titles.js';

// Admin › Artwork: the engine's settings, layouts, titles, collections, schedules and jobs. Every route is
// administrator-only (the artwork module's default access). Browsing titles, picking their files, the providers' pictures and pushes are tk.box's own work
// (ArtworkFiles, ArtworkPictures); what needs the renderer (previews, thumbnails, generated backgrounds, which files the
// last push used) is asked of the engine's worker, which runs as the administrator who asked, with their Plex token. Jobs
// run the same way. Images reach the page only through these routes (it may load images from tk.box alone): the saved
// files, previews, Plex's copies and the artwork providers' pictures, proxied.
const jobInput=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('changed')}).strict(),
  z.object({kind:z.literal('all')}).strict(),
  z.object({kind:z.literal('refresh')}).strict(),
  z.object({kind:z.literal('item'),ratingKey:z.string().regex(/^\d{1,10}$/),seasons:z.boolean().default(false),episodes:z.boolean().default(false),remake:z.boolean().default(false)}).strict(),
  // One episode's title card, made again and sent, by the episode's own Plex ID.
  z.object({kind:z.literal('episode'),ratingKey:z.string().regex(/^\d{1,10}$/),title:z.string().max(200).optional()}).strict()
]);
// Arguments are built here from a fixed set of choices; nothing from the request reaches the command line as text.
function jobArgs(input:z.infer<typeof jobInput>):{label:string;args:string[]} {
  switch(input.kind){
    case 'changed':return {label:'Update changed titles',args:['--changed-only']};
    // A run without selectors or --changed-only remakes everything configured.
    case 'all':return {label:'Rebuild every title',args:[]};
    case 'refresh':return {label:'Send saved results to Plex again',args:['--refresh']};
    case 'item':return {label:`Title ${input.ratingKey}${input.seasons?' with seasons':''}${input.episodes?' and episodes':''}`,
      args:['--item',input.ratingKey,...(input.seasons?['--with-seasons']:[]),...(input.episodes?['--with-episodes']:[]),...(input.remake?['--remake']:['--changed-only'])]};
    case 'episode':return {label:input.title?`Episode card: ${input.title}`:`Episode ${input.ratingKey}`,args:['--item',input.ratingKey,'--with-episodes','--remake']};
  }
}
// An asset folder (movies/<title>, tv/<title>[/Season NN]) or a file in one; ArtworkFiles checks the folder itself.
const rel=z.string().min(3).max(400).refine(v=>!v.split('/').some(p=>p===''||p==='.'||p==='..'),'Invalid path');
const kind=z.enum(['poster','logo']);
const fileName=z.string().regex(/^[\w .()-]{1,120}$/);
// A title's artwork in Plex: its current one (/thumb/123) or one of the posters its agents offered (/file?url=metadata%3A…),
// or a collection's own collage of its titles (/library/collections/123/composite/456?width=400&height=600).
const plexPath=z.string().max(500).regex(/^\/library\/(?:metadata\/\d+\/(?:[\w/]+|file\?url=[\w%.-]+)|collections\/\d+\/composite\/\d+(?:\?width=\d{1,4}&height=\d{1,4})?)$/);
const link=z.string().url().max(2000);
const width=z.coerce.number().int().min(64).max(2000).optional();
const crop=z.object({x:z.number().min(0).max(1),y:z.number().min(0).max(1),w:z.number().positive().max(1),h:z.number().positive().max(1)}).strict();
const templateValues=z.record(z.string().regex(/^[a-z_]{1,60}$/),z.unknown()).refine(v=>JSON.stringify(v).length<=40000,'Too many settings');
// Plex's own candidates also link to its metadata CDN (Gracenote stills) and IMDb's image host.
const providerHosts=(host:string)=>['image.tmdb.org','assets.fanart.tv','artworks.thetvdb.com','metadata-static.plex.tv','m.media-amazon.com'].includes(host);
const images={config:{rateLimit:{max:1200,timeWindow:60000}}};
const libraries=(grant:PlexGrant)=>grant.libraries.filter(l=>['movie','show'].includes(l.type));
const runOf=(grant:PlexGrant):ArtworkRun=>({token:grant.serverToken,libraries:grant.libraries});
type Marks={warning:string|null;marks:[string,string|boolean|null][]};

export function registerArtwork(app:FastifyInstance,store:ArtworkStore,engine:ArtworkEngine,worker:ArtworkWorker,schedule:ArtworkSchedule,titles:TmdbTitles,keys:()=>ProviderKeys) {
  const remote=new ExploreImages(fetch,providerHosts,15*1024*1024);
  const cacheDir=join(engine.paths.cacheDir,'artwork'),uploads=join(cacheDir,'uploads');
  const files=new ArtworkFiles(join(engine.workDir,'assets'),cacheDir,join(engine.workDir,'config.json'));
  // Plex's pictures as the picker shows them (small copies, mostly), kept a while so tabbing back and forth doesn't ask again.
  const plexImages=new ArtworkCache(64*1024*1024,600,15*60000);
  // Uploads arrive as the file's own bytes; the worker is handed where they were saved, not the bytes again.
  app.addContentTypeParser('application/octet-stream',{parseAs:'buffer',bodyLimit:26*1024*1024},(_request,body,done)=>done(null,body));
  const pictures=new ArtworkPictures(keys,titles,()=>store.settings().language||'en');
  const ask=async<T,>(request:FastifyRequest,method:string,params:Record<string,unknown>={})=>{const {grant}=viewer(request);return worker.request<T>(runOf(grant),method,params);};
  const send=(reply:FastifyReply,image:{bytes:Buffer;type:string;note?:string;boxes?:unknown},cache='no-store')=>{
    reply.header('Cache-Control',cache);if(image.note)reply.header('X-Artwork-Note',image.note);if(image.boxes)reply.header('X-Artwork-Boxes',JSON.stringify(image.boxes));
    return reply.type(image.type).send(image.bytes);
  };
  // Plex's JSON answer for a path on the server, with the administrator's token; a refusal comes back as its status.
  const plexOf=(grant:PlexGrant):PlexJson=>async(path,params={})=>{
    const url=new URL(path,engine.paths.plexUrl);for(const [k,v] of Object.entries(params))url.searchParams.set(k,String(v));
    let response:Response;
    try{response=await fetch(url,{headers:{Accept:'application/json','X-Plex-Token':grant.serverToken},redirect:'error',signal:AbortSignal.timeout(15000)});}
    catch{throw new AppError('PLEX_UNAVAILABLE','Plex could not be reached.',502);}
    if(!response.ok){await response.body?.cancel();return {status:response.status,data:undefined};}
    return {status:response.status,data:await response.json().catch(()=>undefined)};
  };
  // What the worker changed on a title (a generated background used, recoloured): noted like a pick.
  const noted=async(id:string,result:Marks)=>{await files.mark(result.marks.map(before=>({rel:id,before})));return {warning:result.warning};};
  // A picture saved into a title's folder: where it came from, and made the one in use when asked.
  const added=async(input:{id:string;kind:'poster'|'logo';use:boolean},result:{name:string;warning:string|null},source:string)=>{
    await files.remember(result.name,source);
    const selected=input.use?await files.select(input.id,input.kind,result.name):{warning:null};
    return {name:result.name,warning:result.warning??selected.warning};
  };
  // After settings, layouts or collections change, the worker's config is written again.
  const changed=(grant:PlexGrant)=>worker.refresh(runOf(grant));

  app.get('/api/v1/admin/artwork',async request=>{
    const {grant}=viewer(request),query=z.object({recheck:z.enum(['1']).optional()}).strict().parse(request.query);
    const status=await engine.status(!!query.recheck);
    // The titles and layouts usually come next; start the worker so their first request doesn't wait for Python to load.
    if(status.ready)worker.warm(runOf(grant));
    return {settings:store.view(),layouts:store.layoutList(),libraries:libraries(grant),engine:status,queue:engine.busy(),schedules:schedule.states()};
  });
  app.put('/api/v1/admin/artwork/settings',async request=>{
    const {grant}=viewer(request),{expectedRevision,...value}=artworkSettingsInput.extend({expectedRevision:z.number().int().nonnegative()}).strict().parse(request.body);
    const saved=await store.update(grant.accountId,expectedRevision,value,settings=>engine.check({settings},runOf(grant)));changed(grant);return saved;
  });
  app.get<{Params:{name:string}}>('/api/v1/admin/artwork/layouts/:name',async request=>{return store.layout(layoutName.parse(request.params.name));});
  app.put<{Params:{name:string}}>('/api/v1/admin/artwork/layouts/:name',async request=>{
    const {grant}=viewer(request),name=layoutName.parse(request.params.name),input=z.object({expectedRevision:z.number().int().nonnegative(),value:layoutValue}).strict().parse(request.body);
    const saved=await store.saveLayout(grant.accountId,name,input.expectedRevision,input.value,layouts=>engine.check({layouts},runOf(grant)));changed(grant);return saved;
  });
  app.delete<{Params:{name:string}}>('/api/v1/admin/artwork/layouts/:name',async request=>{const {grant}=viewer(request);store.removeLayout(grant.accountId,layoutName.parse(request.params.name));changed(grant);return {status:'removed'};});

  // Jobs
  app.get('/api/v1/admin/artwork/jobs',async request=>{
    const {script}=z.object({script:z.enum(['artwork','collections']).optional()}).strict().parse(request.query);
    return {jobs:store.jobs(30,script),queue:engine.busy()};
  });
  app.post('/api/v1/admin/artwork/jobs',{config:{rateLimit:{max:30,timeWindow:60000}}},async request=>{
    const {grant}=viewer(request),{label,args}=jobArgs(jobInput.parse(request.body));
    return engine.enqueue(grant.accountId,label,args,runOf(grant));
  });
  app.get<{Params:{id:string}}>('/api/v1/admin/artwork/jobs/:id',async request=>{
    const id=z.coerce.number().int().positive().parse(request.params.id),{since}=z.object({since:z.coerce.number().int().nonnegative().default(0)}).strict().parse(request.query);
    return engine.job(id,since);
  });
  app.post<{Params:{id:string}}>('/api/v1/admin/artwork/jobs/:id/cancel',async request=>{
    z.object({}).strict().parse(request.body);engine.cancel(z.coerce.number().int().positive().parse(request.params.id));return {status:'canceling'};
  });

  // Titles: each title's asset folder, its candidates and what the providers offer.
  app.get('/api/v1/admin/artwork/titles',async request=>{z.object({}).strict().parse(request.query);return {titles:await files.titles(),...await files.state(store.settings().upload)};});
  // Edit artwork from a title asks this first, without the Admin page that would have started the worker: start it now, so
  // the editor's previews and thumbnails don't wait for Python to load.
  app.get('/api/v1/admin/artwork/titles/find',async request=>{const {ratingKey}=z.object({ratingKey:z.string().regex(/^\d{1,10}$/)}).strict().parse(request.query);
    worker.warm(runOf(viewer(request).grant));return files.find(ratingKey);});
  app.get('/api/v1/admin/artwork/title',async request=>{const {id}=z.object({id:rel}).strict().parse(request.query);return files.detail(id);});
  // A streaming, chart, custom or curated collection's generated background (drawn first if needed); null for other titles.
  app.get('/api/v1/admin/artwork/title/background',async request=>{
    const {id}=z.object({id:rel}).strict().parse(request.query),{grant}=viewer(request);
    if(!id.startsWith('collections/'))return {generated:null};
    // Plex unreachable: the rest of the page still works
    const {generated}=await worker.request<{generated:{color:string;default:string;name:string;hash:string}|null}>(runOf(grant),'background',{id}).catch(()=>({generated:null}));
    return {generated:generated&&{...generated,...await files.generatedUrls(id,generated.name)}};
  });
  app.get('/api/v1/admin/artwork/title/live',async request=>{const {id}=z.object({id:rel}).strict().parse(request.query);return ask(request,'live',{id});});
  app.get('/api/v1/admin/artwork/title/remote',async request=>{
    const q=z.object({id:rel,kind:z.enum(['poster','logo','backdrop'])}).strict().parse(request.query),{grant}=viewer(request);
    const {title,season}=await files.locate(q.id);
    return pictures.list(await files.meta(title),season,q.kind,plexOf(grant));
  });
  // The poster size a backdrop is cropped to: the layout's, which the engine works out for the title.
  app.get('/api/v1/admin/artwork/title/target',async request=>{const {id}=z.object({id:rel}).strict().parse(request.query);return ask(request,'target',{id});});
  app.get('/api/v1/admin/artwork/state',async request=>{return files.state(store.settings().upload);});
  app.get('/api/v1/admin/artwork/preview',images,async(request,reply)=>{
    const q=z.object({id:rel,poster:fileName.optional(),logo:fileName.optional(),w:width,kind:kind.optional(),url:link.optional(),plex:plexPath.optional(),v:z.string().max(40).optional()}).strict().parse(request.query);
    const {grant}=viewer(request);return send(reply,await worker.image(runOf(grant),'preview',q));
  });
  app.get('/api/v1/admin/artwork/file',images,async(request,reply)=>{
    const q=z.object({p:rel,w:width,v:z.string().max(40).optional()}).strict().parse(request.query),{grant}=viewer(request),w=q.w??400;
    // The address changes with the file (v), so the browser may keep it as is. A thumbnail the engine hasn't made yet, it
    // makes and saves where it's read from here, so the image itself never travels through the worker.
    const cache='private, max-age=31536000, immutable';
    let found=await files.thumbnail(q.p,w);
    if(!found.bytes){await ask(request,'thumb',{p:q.p,w,key:found.key});found=await files.thumbnail(q.p,w);}
    requireThat(found.bytes&&found.type,'ARTWORK_NOT_FOUND','The thumbnail could not be made.',502);
    return send(reply,{bytes:found.bytes,type:found.type},q.v?cache:'private, max-age=86400');
  });
  // One of Plex's pictures; with `w`, a copy Plex's own resizer made that wide (at most twice as tall), for the picker's tiles.
  app.get('/api/v1/admin/artwork/plex-image',images,async(request,reply)=>{
    const {p,w}=z.object({p:plexPath,w:z.coerce.number().int().min(64).max(1000).optional()}).strict().parse(request.query),{grant}=viewer(request);
    // Every route here is the administrators' own, and they all see the same server, so the copies are shared between them.
    const key=`${engine.paths.plexUrl}|${p}|${w??''}`,hit=plexImages.get(key);
    if(hit)return send(reply,hit,'private, max-age=3600');
    const load=async(path:string)=>{
      let response:Response;
      try{response=await fetch(new URL(path,engine.paths.plexUrl),{headers:{'X-Plex-Token':grant.serverToken},redirect:'error',signal:AbortSignal.timeout(20000)});}
      catch{throw new AppError('PLEX_UNAVAILABLE','Plex could not be reached.',502);}
      if(!response.ok){await response.body?.cancel();return undefined;}
      const bytes=Buffer.from(await response.arrayBuffer()),type=imageType(bytes);
      return type?{bytes,type}:undefined;
    };
    // Plex's resizer can refuse a picture it can't read; then the original will do.
    const image=(w?await load(`/photo/:/transcode?${new URLSearchParams({width:String(w),height:String(w*2),minSize:'0',upscale:'0',url:p})}`):undefined)??await load(p);
    requireThat(image,'ARTWORK_NOT_FOUND','Plex doesn’t have that picture.',404);
    plexImages.set(key,image);
    return send(reply,image,'private, max-age=3600');
  });
  app.get('/api/v1/admin/artwork/image',images,async(request,reply)=>{
    const {u}=z.object({u:link}).strict().parse(request.query);
    return send(reply,await remote.get(u),'private, max-age=3600');
  });
  app.post('/api/v1/admin/artwork/title/select',async request=>{const input=z.object({id:rel,kind,name:fileName}).strict().parse(request.body);return files.select(input.id,input.kind,input.name);});
  app.post('/api/v1/admin/artwork/title/no-logo',async request=>{const input=z.object({id:rel,on:z.boolean()}).strict().parse(request.body);return files.noLogo(input.id,input.on);});
  // A collection's generated background: use it as the poster, or draw it again in another colour (null: its default).
  app.post('/api/v1/admin/artwork/title/generated',async request=>{const input=z.object({id:rel}).strict().parse(request.body);return noted(input.id,await ask<Marks>(request,'generated',input));});
  app.post('/api/v1/admin/artwork/title/background-color',async request=>{
    const input=z.object({id:rel,color:z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable()}).strict().parse(request.body);
    return noted(input.id,await ask<Marks>(request,'background_color',input));
  });
  app.post('/api/v1/admin/artwork/title/import',async request=>{
    const input=z.object({id:rel,kind,url:link.optional(),plex:plexPath.optional(),use:z.boolean(),crop:crop.optional()}).strict().parse(request.body);
    requireThat(!!input.url!==!!input.plex,'VALIDATION_FAILED','Give a picture’s address or its Plex path.');
    const {use:_,...params}=input;
    // A crop is a picture of your own
    return added(input,await ask(request,'import',params),input.crop?'own':(input.plex??input.url)!);
  });
  // An image from the administrator's computer (up to 25 MB), sent as the file's own bytes with the title and spot in the
  // address. It is saved under the cache for the worker to read, which removes it.
  app.post('/api/v1/admin/artwork/title/upload',{bodyLimit:26*1024*1024,config:{binary:true}},async request=>{
    const input=z.object({id:rel,kind,use:z.enum(['0','1']).transform(v=>v==='1')}).strict().parse(request.query);
    const data=request.body;
    requireThat(Buffer.isBuffer(data)&&data.length>0,'VALIDATION_FAILED','That file is empty.');
    requireThat(data.length<=25*1024*1024,'VALIDATION_FAILED','That file is larger than 25 MB.');
    await mkdir(uploads,{recursive:true});
    const name=`${randomUUID()}.upload`,path=join(uploads,name);
    await writeFile(path,data);
    try{return added(input,await ask(request,'upload',{id:input.id,kind:input.kind,file:name}),'own');}
    finally{await unlink(path).catch(()=>{});}
  });
  // An episode card's picture: what TMDb and Plex offer for that episode, or your own. Choosing one makes the card again on it
  // (and sends it to Plex when uploads are on), so the answer is the job.
  const episodeJob=async(request:FastifyRequest,id:string)=>{
    const {grant}=viewer(request),episode=await files.locateEpisode(id);
    requireThat(episode.key,'VALIDATION_FAILED','This episode has no Plex ID saved yet; make its show’s artwork with Episodes ticked once first.');
    return engine.enqueue(grant.accountId,`Episode card: ${episode.label}`,['--item',episode.key,'--with-episodes','--remake'],runOf(grant));
  };
  const useEpisodePicture=async(request:FastifyRequest,id:string,result:{name:string;warning:string|null},source:string)=>{
    await files.remember(result.name,source);await files.useEpisodePicture(id,result.name);
    return {job:await episodeJob(request,id),warning:result.warning};
  };
  app.get('/api/v1/admin/artwork/title/episode/pictures',async request=>{
    const {id}=z.object({id:rel}).strict().parse(request.query),{grant}=viewer(request),episode=await files.locateEpisode(id);
    return pictures.stills(await files.meta(episode.title),episode.season,episode.episode,episode.key,plexOf(grant));
  });
  app.post('/api/v1/admin/artwork/title/episode/picture',async request=>{
    const input=z.object({id:rel,url:link.optional(),plex:plexPath.optional()}).strict().parse(request.body);
    requireThat(!!input.url!==!!input.plex,'VALIDATION_FAILED','Give a picture’s address or its Plex path.');
    await files.locateEpisode(input.id);
    return useEpisodePicture(request,input.id,await ask<{name:string;warning:string|null}>(request,'import',{...input,kind:'poster'}),(input.plex??input.url)!);
  });
  app.post('/api/v1/admin/artwork/title/episode/upload',{bodyLimit:26*1024*1024,config:{binary:true}},async request=>{
    const {id}=z.object({id:rel}).strict().parse(request.query),data=request.body;
    requireThat(Buffer.isBuffer(data)&&data.length>0,'VALIDATION_FAILED','That file is empty.');
    requireThat(data.length<=25*1024*1024,'VALIDATION_FAILED','That file is larger than 25 MB.');
    await files.locateEpisode(id);
    await mkdir(uploads,{recursive:true});
    const name=`${randomUUID()}.upload`,path=join(uploads,name);
    await writeFile(path,data);
    try{return await useEpisodePicture(request,id,await ask<{name:string;warning:string|null}>(request,'upload',{id,kind:'poster',file:name}),'own');}
    finally{await unlink(path).catch(()=>{});}
  });
  app.post('/api/v1/admin/artwork/title/discard',async request=>{
    const {id}=z.object({id:rel}).strict().parse(request.body),entry=await files.entry(id);
    requireThat(entry,'VALIDATION_FAILED','Nothing to discard');
    const result=await ask(request,'discard',{id,entry});await files.mark([{rel:id}],true);return result;
  });
  app.post('/api/v1/admin/artwork/title/remove',async request=>{const input=z.object({id:rel,kind,name:fileName}).strict().parse(request.body);await files.remove(input.id,input.kind,input.name);return {};});
  app.post('/api/v1/admin/artwork/title/clear',async request=>{z.object({}).strict().parse(request.body);return ask(request,'clear');});
  // A push makes the chosen titles' artwork again (and sends it to Plex when uploads are on), one job per title.
  app.post('/api/v1/admin/artwork/push',{config:{rateLimit:{max:30,timeWindow:60000}}},async request=>{
    const {ids}=z.object({ids:z.array(rel).min(1).max(200).optional()}).strict().parse(request.body),{grant}=viewer(request),run=runOf(grant),settings=store.settings();
    const jobs=await files.push(ids,settings.includeEpisodes,plexOf(grant),libraries(grant));
    const verb=settings.upload?'Push':'Render';
    return {jobs:jobs.map(job=>engine.enqueue(grant.accountId,`${verb}: ${job.title}`,job.args,run,{done:()=>{void files.mark([{rel:job.id}],true).catch(()=>{});}}))};
  });

  // The layout editor: every layout's settings as it edits them, live previews of unsaved changes, and saving them.
  app.get('/api/v1/admin/artwork/template',async request=>ask(request,'template'));
  app.post('/api/v1/admin/artwork/template/preview',{config:{rateLimit:{max:600,timeWindow:60000}}},async(request,reply)=>{
    const input=z.object({layout:layoutName,values:templateValues,id:rel,w:z.number().int().min(160).max(720),banner:z.string().max(40).default('')}).strict().parse(request.body);
    const {grant}=viewer(request);return send(reply,await worker.image(runOf(grant),'template_preview',input));
  });
  app.post('/api/v1/admin/artwork/template/save',async request=>{
    const input=z.object({layout:layoutName,values:templateValues}).strict().parse(request.body),{grant}=viewer(request),run=runOf(grant);
    const {layout}=await worker.request<{layout:Record<string,unknown>}>(run,'template_merge',input);
    await store.saveLayout(grant.accountId,input.layout,store.layout(input.layout).revision,layoutValue.parse(layout),layouts=>engine.check({layouts},run));
    changed(grant);return worker.request(run,'template');
  });

  // Collections
  app.get('/api/v1/admin/artwork/collections',async request=>{
    const {grant}=viewer(request),saved=store.collections();
    // Until definitions are first saved, the engine's seasonal presets (all off) are what it would use.
    const defaults=engine.defaultCollections();
    return {...saved,defaults,kept:engine.keptCollections(),scheduleStates:schedule.collectionStates(),libraries:libraries(grant),upload:store.settings().upload,readOnly:readOnly()};
  });
  app.put('/api/v1/admin/artwork/collections',{bodyLimit:512*1024},async request=>{
    const {grant}=viewer(request);
    const saved=await store.updateCollections(grant.accountId,artworkCollectionsInput.parse(request.body),collections=>engine.check({collections},runOf(grant)));
    changed(grant);return saved;
  });
  // Picking a collection's titles: a TMDb search, and posters for the members it already has.
  app.get('/api/v1/admin/artwork/collections/titles/search',{config:{rateLimit:{max:120,timeWindow:60000}}},async request=>{
    const q=z.object({q:z.string().trim().min(1).max(200),type:z.enum(['movie','tv'])}).strict().parse(request.query);
    return {results:await titles.search(q.type,q.q)};
  });
  app.post('/api/v1/admin/artwork/collections/titles/lookup',async request=>{
    const member=z.object({rating_key:z.string().max(20).optional(),tmdb_id:z.number().int().positive().optional(),imdb_id:z.string().regex(/^tt\d{1,12}$/).optional(),title:z.string().max(300).optional(),year:z.number().int().optional()}).strict();
    const input=z.object({type:z.enum(['movie','tv']),members:z.array(member).max(500)}).strict().parse(request.body);
    return {configured:titles.configured(),items:titles.configured()?await titles.lookup(input.type,input.members):input.members.map(()=>null)};
  });
  app.post('/api/v1/admin/artwork/collections/discover',async request=>{
    const input=z.object({mode:z.enum(['recommendations','browse','universes','partial','franchises','preview']),provider:z.enum(['all','tmdb','mdblist','imdb','letterboxd','flixpatrol','plex']).optional(),
      query:z.string().max(200).optional(),type:z.enum(['movie','tv']).optional(),universe:z.string().max(60).optional(),url:link.optional(),limit:z.number().int().min(1).max(250).optional(),
      filter:z.record(z.string().max(40),z.unknown()).optional(),sort:z.string().max(20).optional(),candidates:z.boolean().optional()}).strict().parse(request.body);
    const {grant}=viewer(request);return engine.discover(runOf(grant),input);
  });
  // Builds the Discover index now, in the background, instead of waiting for the nightly run.
  app.post('/api/v1/admin/artwork/collections/index',async request=>{
    const {grant}=viewer(request);
    if(engine.pending(['index','build'],'collections'))return {queued:false};
    engine.enqueue(grant.accountId,'Discover index: build',['index','build'],runOf(grant),{script:'collections'});
    return {queued:true};
  });
  app.post('/api/v1/admin/artwork/collections/run',{config:{rateLimit:{max:30,timeWindow:60000}}},async request=>{
    const input=z.object({kind:z.enum(['custom','all','added']),mode:z.enum(['plan','apply']),date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),ratingKey:z.string().regex(/^\d{1,10}$/).optional()}).strict().parse(request.body),{grant}=viewer(request);
    requireThat(input.mode==='plan'||store.settings().upload,'ARTWORK_UPLOAD_OFF','Applying collections changes Plex. Turn on Send results to Plex in Artwork settings first.',409);
    requireThat(!input.date||(input.kind==='custom'&&input.mode==='plan'),'VALIDATION_FAILED','A simulated date is only for previewing custom collections.');
    // One title joins the custom collections it matches; the engine applies this when results go to Plex, else plans it.
    requireThat(input.kind!=='added'||(!!input.ratingKey&&input.mode===(store.settings().upload?'apply':'plan')),'VALIDATION_FAILED','Give the title’s Plex ID.');
    if(input.kind==='added')return engine.enqueue(grant.accountId,`Collections for title ${input.ratingKey}: ${input.mode==='plan'?'preview the plan':'apply'}`,['added',input.ratingKey!],runOf(grant),{script:'collections'});
    const args=input.kind==='custom'?['custom',input.mode,...(input.date?['--date',input.date]:[])]:['all',input.mode];
    const label=`${input.kind==='custom'?'Custom and seasonal collections':'Every collection'}: ${input.mode==='plan'?'preview the plan':'apply'}${input.date?` as of ${input.date}`:''}`;
    return engine.enqueue(grant.accountId,label,args,runOf(grant),{script:'collections'});
  });
}
