import {createContext,memo,useEffect,useLayoutEffect,useRef,useState,type ImgHTMLAttributes,type KeyboardEvent,type MouseEvent,type ReactNode,type PointerEvent as ReactPointerEvent,type FocusEvent as ReactFocusEvent} from 'react';
import type {CatalogItem,CatalogPage} from '../../../packages/contracts/src/index.js';
import {duration} from './hooks.js';
import {fullyWatched,partlyWatched,updateWatchState,useWithOverride} from './media-actions.js';
import {toast,useToasts,VISIBLE_TOASTS,type Toast} from './toasts.js';

const paths:Record<string,ReactNode>={
  filter:<path d="M4 7h16M7 12h10M10 17h4"/>,sort:<path d="M4 6h11M4 12h8M4 18h5m8-9v12m-3-3 3 3 3-3"/>,list:<path d="M8 5h13M8 12h13M8 19h13M3 5h.1M3 12h.1M3 19h.1"/>,
  grid:<><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
  home:<path d="m3 10 9-7 9 7v11h-6v-7H9v7H3z"/>,movies:<><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M7 5l3 5m4-5 3 5M3 5l3-3h15v3"/></>,
  shows:<><rect x="3" y="7" width="18" height="14" rx="2"/><path d="m8 2 4 5 4-5M8 17h8"/></>,live:<><rect x="3" y="4" width="18" height="14" rx="2"/><path d="m10 8 5 3-5 3zM8 22l4-4 4 4"/></>,
  film:<><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 3v18M16 3v18M3 9h5m8 0h5M3 15h5m8 0h5"/></>,
  signal:<><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><path d="M8.5 8.5a5 5 0 0 0 0 7m7-7a5 5 0 0 1 0 7M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/></>,
  search:<><circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 6 6"/></>,
  play:<path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.4-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z" fill="currentColor" stroke="none"/>,
  pause:<><rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/></>,
  back:<path d="m15 4-8 8 8 8"/>,next:<path d="m9 4 8 8-8 8"/>,close:<path d="m5 5 14 14M19 5 5 19"/>,star:<path d="m12 2 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z"/>,
  info:<><circle cx="12" cy="12" r="9.5"/><path d="M12 11v6M12 7.5v.1"/></>,check:<path d="m4 12.5 5 5L20 6.5"/>,
  warning:<><path d="M10.3 4.2 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.5M12 17.2v.1"/></>,
  bell:<><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></>,
  error:<><circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v5.5M12 16.4v.1"/></>,
  volume:<><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="M16.5 8.5a5 5 0 0 1 0 7M19 6a8.5 8.5 0 0 1 0 12"/></>,mute:<><path d="M4 9h4l5-4v14l-5-4H4z"/><path d="m17 9 5 6m0-6-5 6"/></>,
  fullscreen:<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>,minimize:<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>,
  rewind:<><path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.5"/><path d="M4 3.5v5h5"/><text x="12" y="15.5" fontSize="7" textAnchor="middle" fill="currentColor" stroke="none" fontWeight="700">10</text></>,
  forward:<><path d="M20 12a8 8 0 1 1-2.3-5.7L20 8.5"/><path d="M20 3.5v5h-5"/><text x="12" y="15.5" fontSize="7" textAnchor="middle" fill="currentColor" stroke="none" fontWeight="700">10</text></>,
  expand:<path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/>,
  captions:<><rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M10.5 10.2a2.3 2.3 0 1 0 0 3.6M17 10.2a2.3 2.3 0 1 0 0 3.6"/></>,
  gear:<><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></>,
  speed:<><path d="M4.5 18a9 9 0 1 1 15 0"/><path d="m12 13 4-5"/></>,
  more:<><circle cx="5" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.7" fill="currentColor" stroke="none"/></>,
  up:<path d="m6 15 6-6 6 6" strokeWidth="2.4"/>,down:<path d="m6 9 6 6 6-6" strokeWidth="2.4"/>,
  grip:<>{[9,15].flatMap(x=>[5,12,19].map(y=><circle key={`${x}-${y}`} cx={x} cy={y} r="1.6" fill="currentColor" stroke="none"/>))}</>,
  restart:<><path d="M4 12a8 8 0 1 0 2.3-5.7L4 8.5"/><path d="M4 3.5v5h5"/></>,plus:<path d="M12 5v14M5 12h14"/>,
  'skip-back':<><path d="M18 5.5v13a.8.8 0 0 1-1.2.7L7.5 12.7a.8.8 0 0 1 0-1.4l9.3-6.5a.8.8 0 0 1 1.2.7z" fill="currentColor" stroke="none"/><path d="M5.5 5v14" strokeWidth="2.2"/></>,
  'skip-next':<><path d="M6 5.5v13a.8.8 0 0 0 1.2.7l9.3-6.5a.8.8 0 0 0 0-1.4L7.2 4.8A.8.8 0 0 0 6 5.5z" fill="currentColor" stroke="none"/><path d="M18.5 5v14" strokeWidth="2.2"/></>,
  queue:<path d="M3 6h13M3 12h13M3 18h8m4-2.5v5l4.5-2.5z"/>,
  collection:<><rect x="3" y="8" width="14" height="13" rx="2"/><path d="M7 4h12a2 2 0 0 1 2 2v11"/></>,tag:<><path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="8.5" r="1.3"/></>,unwatched:<><circle cx="12" cy="12" r="9"/><path d="M8 12h8"/></>,
  explore:<><circle cx="12" cy="12" r="9.5"/><path d="m15.5 8.5-2 5-5 2 2-5z"/></>,trending:<path d="m3 17 6-6 4 4 8-8m-5 0h5v5"/>,
  clock:<><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,history:<><path d="M3.5 12a8.5 8.5 0 1 0 2.5-6L3.5 8.5"/><path d="M3.5 3.5v5h5"/><path d="M12 8v4l3 2"/></>,
  shield:<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6z"/>,
  users:<><circle cx="9" cy="7.5" r="3"/><path d="M3 20v-2a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v2m3-7a5 5 0 0 1 3 5v2M16 4.7a3 3 0 0 1 0 5.6"/></>,
  image:<><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.8"/><path d="m21 16-5-5-9 9"/></>,
  calendar:<><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4m8-4v4"/></>,
  upload:<path d="M12 15V4m-4 4 4-4 4 4M5 15v4h14v-4"/>,download:<path d="M12 4v11m-4-4 4 4 4-4M5 15v4h14v-4"/>,
  'below-cutoff':<path d="M4 4h16M12 8v12m-5-5 5 5 5-5"/>,
  package:<><path d="m3 7 9-4 9 4v10l-9 4-9-4zM3 7l9 4 9-4m-9 4v10M7.5 5l9 4"/></>,
  import:<path d="M4 12h12m-5-5 5 5-5 5M15 4h5v16h-5"/>,
  trash:<path d="M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3"/>,
  key:<><circle cx="8" cy="15" r="4.5"/><path d="m11.2 11.8 8.8-8.8m-3.5 3.5 2.5 2.5m-5-0.5 2 2"/></>,
  eye:<><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></>,
  'eye-off':<><path d="M10.6 5.6A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.6 3.4M6.6 6.6C3.9 8.3 2.5 12 2.5 12S6 18.5 12 18.5a9 9 0 0 0 4.9-1.4"/><path d="m3 3 18 18M9.9 9.9a3 3 0 0 0 4.2 4.2"/></>,
  text:<path d="M5 6V4h14v2M12 4v16m-3 0h6"/>,frame:<><rect x="3" y="3" width="18" height="18" rx="3"/><rect x="7" y="7" width="10" height="10" rx="1"/></>,
  matte:<><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 15h18M3 18.5h18"/></>,flag:<path d="M5 21V4m0 0h12l-2.5 4.5L17 13H5"/>,
  sparkle:<path d="M12 3c.8 4.6 2.4 6.2 7 7-4.6.8-6.2 2.4-7 7-.8-4.6-2.4-6.2-7-7 4.6-.8 6.2-2.4 7-7zM19 16c.3 1.6.9 2.2 2.5 2.5-1.6.3-2.2.9-2.5 2.5-.3-1.6-.9-2.2-2.5-2.5 1.6-.3 2.2-.9 2.5-2.5z"/>,
  logo:<><path d="M4 16 8 6l4 10m-6.5-3.5h5"/><path d="M14 6h3.5a2.5 2.5 0 0 1 0 5H14zm0 5h4a2.5 2.5 0 0 1 0 5h-4z"/></>,
  hd:<><rect x="2.5" y="5" width="19" height="14" rx="2"/><path d="M7 9v6m0-3h4m0-3v6m3-6v6h1.5a3 3 0 0 0 0-6z"/></>,
};
paths.copy=<><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></>;
paths.settings=<><path d="M4 7h8.5M17.5 7H20M4 17h2.5M11.5 17H20"/><circle cx="15" cy="7" r="2.5"/><circle cx="9" cy="17" r="2.5"/></>;
export function Icon({name,size=20}:{name:string;size?:number}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]??paths.movies}</svg>;
}
export function ErrorNotice({message,retry,dismiss}:{message:string;retry?:()=>void;dismiss?:()=>void}) {return <div className="notice error" role="alert"><span>{message}</span>{retry&&<button onClick={retry}>Try again</button>}{dismiss&&<button className="icon-button" aria-label="Dismiss error" onClick={dismiss}><Icon name="close" size={16}/></button>}</div>;}
// Cast and crew names, each opening the person's IMDb page. The server looks them up when clicked, in the title's
// credits when its TMDB id is known.
export const personHref=(name:string,kind?:'movie'|'show',tmdb?:number)=>
  `/api/v1/explore/person?${new URLSearchParams({name,...(kind&&tmdb?{kind,tmdb:String(tmdb)}:{})})}`;
export function People({names,kind,tmdb}:{names:string[];kind?:'movie'|'show';tmdb?:number}) {
  return <>{names.map((name,i)=><span key={name}>{i>0&&', '}<a className="person-link" href={personHref(name,kind,tmdb)} target="_blank" rel="noreferrer">{name}</a></span>)}</>;
}
export function Empty({title,children}:{title:string;children?:ReactNode}) {return <div className="empty"><h3>{title}</h3>{children&&<p>{children}</p>}</div>;}
export function Loading({cards=false}:{cards?:boolean}) {return cards?<div className="poster-grid" aria-label="Loading titles" role="status">{Array.from({length:8},(_,i)=><div key={i} className="skeleton poster-skeleton"/>)}</div>:<div className="loading" role="status"><span className="spinner"/><span className="sr-only">Loading…</span></div>;}
export const subtitle=(item:CatalogItem)=>item.type==='episode'?`${item.showTitle??''} · S${item.seasonNumber??'?'}:E${item.episodeNumber??'?'}`:item.type==='season'?`${item.episodeCount??'—'} episodes`:item.seasonCount?`${item.seasonCount} seasons · ${item.episodeCount??'—'} episodes`:String(item.year??(item.type==='show'?'TV series':'Movie'));
export const meta=(item:CatalogItem)=>[item.year,item.contentRating,item.type==='show'||item.type==='season'?undefined:duration(item.durationMs),item.rating!==undefined?`★ ${item.rating.toFixed(1)}`:undefined].filter(Boolean).join(' · ');
// Key by source so reused cards fade each new image, including images already in cache.
export function FadeImage(props:ImgHTMLAttributes<HTMLImageElement>) {return <LoadedImage key={props.src} {...props}/>;}
function LoadedImage({className='',onLoad,...props}:ImgHTMLAttributes<HTMLImageElement>) {
  const ref=useRef<HTMLImageElement>(null),[loaded,setLoaded]=useState(false);
  useLayoutEffect(()=>{if(ref.current?.complete&&ref.current.naturalWidth>0)setLoaded(true);},[]);
  return <img {...props} ref={ref} className={`art-image${loaded?' art-image-loaded':''}${className?` ${className}`:''}`} onLoad={event=>{setLoaded(true);onLoad?.(event);}}/>;
}
// `hidpi` offers tk.box's double-size poster to high-density screens (cards are at most about 220px wide);
// `priority` loads above-the-fold art first instead of lazily.
const doubled=(src:string)=>src.startsWith('/api/v1/catalog/')?`${src}${src.includes('?')?'&':'?'}scale=2`:undefined;
export const Artwork=({src,alt='',fallback,className,hidpi=false,priority=false}:{src?:string;alt?:string;fallback:ReactNode;className?:string;hidpi?:boolean;priority?:boolean})=>{
  const [failed,setFailed]=useState(false),large=hidpi&&src?doubled(src):undefined;
  return src&&!failed?<FadeImage className={className} src={src} {...large?{srcSet:`${src} 360w, ${large} 720w`,sizes:'220px'}:{}} onError={()=>setFailed(true)} loading={priority?'eager':'lazy'} fetchPriority={priority?'high':'auto'} decoding="async" alt={alt}/>:<span className="art-fallback">{fallback}</span>;
};
const Progress=({item}:{item:CatalogItem})=>item.viewOffsetMs>0&&item.durationMs?<span className="card-progress"><span style={{width:`${Math.min(100,item.viewOffsetMs/item.durationMs*100)}%`}}/></span>:null;
// Card text is split into separate links so the show, season and episode each open on their own.
const CardLink=({id,onOpen,code,skip,children}:{id?:string;onOpen:(id:string)=>void;code?:boolean;skip?:boolean;children:ReactNode})=>
  id?<button className={`card-link${code?' code':''}`} tabIndex={skip?-1:undefined} onClick={()=>onOpen(id)}>{children}</button>:<span className="card-plain">{children}</span>;
const Sep=({children}:{children:string})=><span className="card-sep">{children}</span>;
const seriesTitle=(item:CatalogItem)=>item.type==='episode'||item.type==='season'?item.showTitle??item.title:item.title;
function CardText({item,onOpen,detail,titleClass,metaClass}:{item:CatalogItem;onOpen:(id:string)=>void;detail:string;titleClass:string;metaClass:string}) {
  const show=item.type==='episode'?item.showId:item.type==='season'?item.showId??item.parentId:item.id;
  return <>
    <span className={titleClass}><CardLink id={show} onOpen={onOpen}>{seriesTitle(item)}</CardLink></span>
    <span className={metaClass}>{item.type==='episode'?<>
      <CardLink id={item.parentId} onOpen={onOpen} code>S{item.seasonNumber??'?'}</CardLink><Sep>:</Sep>
      <CardLink id={item.id} onOpen={onOpen} code skip>E{item.episodeNumber??'?'}</CardLink><Sep> · </Sep>
      <CardLink id={item.id} onOpen={onOpen}>{item.title}</CardLink>
    </>:item.type==='season'&&item.showTitle?<><CardLink id={item.id} onOpen={onOpen}>{item.title}</CardLink><Sep>{` · ${item.episodeCount??'—'} episodes`}</Sep></>
    :<span className="card-plain">{detail}</span>}</span>
  </>;
}
export type PlayFn=(item:CatalogItem,from?:'resume'|'beginning')=>void;
// Where a menu opens decides its entries: Continue Watching can remove a title, details already show Play.
export type MenuContext='card'|'continue'|'upnext'|'detail'|'episode';
export type MenuEntry={label:string;icon:string;run:()=>void};
type MenuPosition={x:number;y:number;flipY:number;alignRight:boolean};
// Admins edit artwork from any title's menu; main.tsx registers the editor once it knows the viewer is one.
let artworkEditor:((ratingKey:string)=>void)|undefined;
export const setArtworkEditor=(open?:(ratingKey:string)=>void)=>{artworkEditor=open;};
export const editArtwork=(ratingKey:string)=>artworkEditor?.(ratingKey);
export const artworkEntry=(ratingKey?:string):MenuEntry[]=>artworkEditor&&ratingKey?[{label:'Edit artwork',icon:'image',run:()=>editArtwork(ratingKey)}]:[];
// Admins keep a Leaving Soon title longer from its menu; main.tsx registers the lookup (cleanup-holds.ts).
let holdMenu:((item:CatalogItem)=>MenuEntry[])|undefined;
export const setHoldMenu=(entries?:(item:CatalogItem)=>MenuEntry[])=>{holdMenu=entries;};
// Artwork is kept per movie, show or collection; seasons and episodes edit their show's.
export const artworkKey=(item:CatalogItem)=>item.type==='episode'?item.showId:item.type==='season'?item.showId??item.parentId:item.id;
function menuGroups(item:CatalogItem,context:MenuContext,onOpen:(id:string)=>void,onPlay?:PlayFn):MenuEntry[][] {
  const playable=item.type==='movie'||item.type==='episode',resumable=playable&&item.viewOffsetMs>0,play:MenuEntry[]=[],state:MenuEntry[]=[],go:MenuEntry[]=[];
  if(onPlay&&context!=='detail'){play.push({label:resumable?'Resume':'Play',icon:'play',run:()=>onPlay(item,resumable?'resume':undefined)});if(resumable)play.push({label:'Play from beginning',icon:'restart',run:()=>onPlay(item,'beginning')});}
  // A rewatch still counts as watched in Plex, but its resume point can be finished off.
  if(!fullyWatched(item)||resumable)state.push({label:'Mark as watched',icon:'check',run:()=>void updateWatchState(item,'watched')});
  if(partlyWatched(item))state.push({label:'Mark as unwatched',icon:'unwatched',run:()=>void updateWatchState(item,'unwatched')});
  if(playable&&(context==='continue'||(context==='detail'&&resumable)))state.push({label:'Remove from Continue Watching',icon:'close',run:()=>void updateWatchState(item,'removeContinue')});
  if(playable&&context==='upnext')state.push({label:'Remove from Recommended For You',icon:'close',run:()=>void updateWatchState(item,'removeContinue')});
  const show=item.type==='episode'||item.type==='season'?item.showId??(item.type==='season'?item.parentId:undefined):undefined;
  if(show)go.push({label:'Go to show',icon:'shows',run:()=>onOpen(show)});
  if(item.type==='episode'&&item.parentId)go.push({label:'Go to season',icon:'list',run:()=>onOpen(item.parentId!)});
  if(context!=='detail')go.push({label:'More info',icon:'info',run:()=>onOpen(item.id)});
  return [play,state,go,holdMenu?.(item)??[],context==='detail'?[]:artworkEntry(artworkKey(item))].filter(group=>group.length);
}
// Rendered in the top layer (Popover API), so scrolling rows and dialogs never clip it.
function MediaMenu({title,groups,at,onClose}:{title:string;groups:MenuEntry[][];at:MenuPosition;onClose:(restoreFocus:boolean)=>void}) {
  const ref=useRef<HTMLDivElement>(null),closed=useRef(false),close=useRef(onClose);close.current=onClose;
  const finish=(restoreFocus:boolean)=>{if(closed.current)return;closed.current=true;try{ref.current?.hidePopover();}catch{}close.current(restoreFocus);};
  useLayoutEffect(()=>{
    const menu=ref.current!;menu.showPopover();
    const {width,height}=menu.getBoundingClientRect(),margin=8;
    const top=at.y+height>innerHeight-margin?Math.max(margin,at.flipY-height):at.y,left=Math.min(Math.max(margin,at.alignRight?at.x-width:at.x),innerWidth-width-margin);
    menu.style.top=`${top}px`;menu.style.left=`${left}px`;
    menu.querySelector<HTMLElement>('[role=menuitem]')?.focus({preventScroll:true});
    // Clicking a card button can scroll its row into view; only later scrolling dismisses.
    const opened=performance.now(),dismiss=(event:Event)=>{if(performance.now()-opened>300&&!menu.contains(event.target as Node))finish(false);};
    window.addEventListener('scroll',dismiss,{capture:true,passive:true});window.addEventListener('resize',dismiss);
    return()=>{window.removeEventListener('scroll',dismiss,{capture:true});window.removeEventListener('resize',dismiss);};
  },[]);
  const move=(event:KeyboardEvent)=>{
    const items=Array.from(ref.current!.querySelectorAll<HTMLElement>('[role=menuitem]')),index=items.indexOf(document.activeElement as HTMLElement);
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();items[(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length]?.focus();}
    else if(event.key==='Home'||event.key==='End'){event.preventDefault();items[event.key==='Home'?0:items.length-1]?.focus();}
    // Handled here so Escape inside the details dialog closes only the menu.
    else if(event.key==='Escape'||event.key==='Tab'){event.preventDefault();event.stopPropagation();finish(true);}
  };
  return <div ref={ref} popover="auto" className="media-menu" role="menu" aria-label={title} onKeyDown={move} onContextMenu={e=>{e.preventDefault();e.stopPropagation();}} onToggle={e=>{if((e.nativeEvent as ToggleEvent).newState==='closed')finish(false);}}>
    {groups.map((group,i)=><div role="group" key={i}>{group.map(entry=><button key={entry.label} role="menuitem" tabIndex={-1} onClick={()=>{finish(true);entry.run();}}><Icon name={entry.icon} size={18}/>{entry.label}</button>)}</div>)}
  </div>;
}
// The "⋯" button and right-click (or the keyboard context-menu key) open the same menu.
export function useMediaMenu(item:CatalogItem,context:MenuContext,onOpen:(id:string)=>void,onPlay?:PlayFn,buttonClass='card-more') {
  const title=item.type==='episode'?`${item.showTitle??''} S${item.seasonNumber??'?'}:E${item.episodeNumber??'?'} ${item.title}`.trim():item.title;
  return useMenu(title,()=>menuGroups(item,context,onOpen,onPlay),buttonClass);
}
// Groups are built when the menu opens. Without a "⋯" button the keyboard menu key opens it at the element.
export function useMenu(title:string,groups:()=>MenuEntry[][],buttonClass='card-more') {
  const [at,setAt]=useState<MenuPosition>(),returnTo=useRef<HTMLElement|null>(null),closedAt=useRef(0),button=useRef<HTMLButtonElement>(null);
  const open=(position:MenuPosition)=>{returnTo.current=document.activeElement as HTMLElement|null;setAt(position);};
  const fromElement=(element:HTMLElement)=>{const r=element.getBoundingClientRect();open({x:r.right,y:r.bottom+4,flipY:r.top-4,alignRight:true});};
  const onContextMenu=(event:MouseEvent)=>{
    event.preventDefault();
    if(event.clientX||event.clientY)open({x:event.clientX,y:event.clientY,flipY:event.clientY,alignRight:false});
    else fromElement(button.current??event.currentTarget as HTMLElement);
  };
  const card=buttonClass==='card-more';
  // A click on the button that light-dismissed the open menu must not reopen it.
  const trigger=<button ref={button} type="button" className={buttonClass} tabIndex={card?-1:undefined} aria-label={`More options for ${title}`} aria-haspopup="menu" aria-expanded={!!at} onClick={e=>{if(!at&&Date.now()-closedAt.current>200)fromElement(e.currentTarget);}}><Icon name="more" size={card?18:22}/></button>;
  const menu=at&&<MediaMenu title={`Options for ${title}`} groups={groups()} at={at} onClose={restore=>{closedAt.current=Date.now();setAt(undefined);if(restore)returnTo.current?.focus({preventScroll:true});}}/>;
  return {trigger,menu,onContextMenu,open:!!at};
}
// Memoized: virtualized grids re-render rows while scrolling, but card props rarely change.
// Portrait cards show the series poster for episodes and seasons; episode stills belong to Continue Watching.
// The centered play button sits beside (not inside) the art button, so clicking the rest of the art still opens details.
const PlayOverlay=({item,onPlay}:{item:CatalogItem;onPlay?:PlayFn})=>
  onPlay?<button className="card-play" tabIndex={-1} aria-label={`Play ${item.title}`} onClick={()=>onPlay(item)}><Icon name="play" size={22}/></button>:null;
// `compact` is the list layout's small thumbnail, which never needs the double-size poster.
export const Poster=memo(function Poster({item:source,onOpen,onPlay,compact=false}:{item:CatalogItem;onOpen:(id:string)=>void;onPlay?:PlayFn;compact?:boolean}) {
  const item=useWithOverride(source),title=seriesTitle(item),actions=useMediaMenu(item,'card',onOpen,onPlay);
  const detail=item.type==='episode'?`S${item.seasonNumber??'?'}:E${item.episodeNumber??'?'} · ${item.title}`:item.type==='season'&&item.showTitle?`${item.title} · ${item.episodeCount??'—'} episodes`:subtitle(item);
  return <div className={`poster-card${actions.open?' menu-open':''}`} onContextMenu={actions.onContextMenu}>
    <div className="card-frame"><button className="poster-art" onClick={()=>onOpen(item.id)} aria-label={`${title}, ${detail}`}><Artwork hidpi={!compact} src={item.showPosterUrl??item.posterUrl} fallback={<><Icon name={item.type==='movie'?'movies':'shows'}/><span>{title}</span></>}/>{fullyWatched(item)&&<span className="watched-badge" title="Watched"><Icon name="check" size={12}/></span>}<Progress item={item}/></button><PlayOverlay item={item} onPlay={onPlay}/>{actions.trigger}</div>
    <CardText item={item} onOpen={onOpen} detail={detail} titleClass="poster-title" metaClass="poster-meta"/>
    {actions.menu}
  </div>;
});
// Landscape card used by Continue Watching and Recommended: backdrop art, progress and time remaining.
export const WideCard=memo(function WideCard({item:source,context='continue',onOpen,onPlay,priority=false}:{item:CatalogItem;context?:'continue'|'upnext';onOpen:(id:string)=>void;onPlay?:PlayFn;priority?:boolean}) {
  const item=useWithOverride(source),actions=useMediaMenu(item,context,onOpen,onPlay);
  const left=item.durationMs&&item.viewOffsetMs?item.durationMs-item.viewOffsetMs:undefined;
  return <div className={`wide-card${actions.open?' menu-open':''}`} onContextMenu={actions.onContextMenu}>
    <div className="card-frame"><button className="wide-art" onClick={()=>onOpen(item.id)} aria-label={`Open ${item.title}`}>
      <Artwork priority={priority} src={item.type==='episode'?item.posterUrl??item.backdropUrl:item.backdropUrl??item.posterUrl} fallback={<Icon name={item.type==='movie'?'movies':'shows'}/>}/>
      {/* Movie backdrops are usually textless, so the clearLogo names the title; a missing one just hides. */}
      {item.type==='movie'&&item.backdropUrl&&item.logoUrl&&<img className="wide-logo" src={item.logoUrl} alt="" loading="lazy" decoding="async" onError={e=>{e.currentTarget.hidden=true;}}/>}
      <Progress item={item}/>
    </button><PlayOverlay item={item} onPlay={onPlay}/>{actions.trigger}</div>
    <div className="wide-info"><CardText item={item} onOpen={onOpen} detail={left?`${duration(left)} left`:subtitle(item)} titleClass="wide-title" metaClass="wide-meta"/></div>
    {actions.menu}
  </div>;
});
export function Posters({items,onOpen,onPlay}:{items:CatalogItem[];onOpen:(id:string)=>void;onPlay?:PlayFn}) {return <div className="poster-grid">{items.map(item=><Poster key={item.id} item={item} onOpen={onOpen} onPlay={onPlay}/>)}</div>;}
// The toast stack (toasts.ts). It is a manual popover, so it sits in the top layer; when a toast arrives while a modal
// dialog is open it is raised again, above the dialog.
const toastIcons:Record<Toast['tone'],string>={success:'check',info:'info',warning:'warning',error:'error'};
export function Toaster() {
  const list=useToasts(),ref=useRef<HTMLDivElement>(null),shown=list.slice(-VISIBLE_TOASTS),folded=list.length-shown.length,newest=list.at(-1)?.version;
  useLayoutEffect(()=>{
    const el=ref.current;if(!el||!('showPopover' in el))return;
    try {
      const open=el.matches(':popover-open');
      if(open&&newest!==undefined&&document.querySelector('dialog:modal'))el.hidePopover();
      if(!el.matches(':popover-open'))el.showPopover();
    } catch {/* not connected yet */}
  },[newest]);
  return <div ref={ref} className="toaster" popover="manual" aria-live="polite">
    {folded>0&&<button className="toast-more" title="Dismiss all" onClick={()=>toast.clear()}>+{folded} more</button>}
    {shown.map(item=><ToastView key={item.id} item={item}/>)}
  </div>;
}
function ToastView({item}:{item:Toast}) {
  const urgent=item.tone==='warning'||item.tone==='error';
  return <div className={`toast-item ${item.tone}${item.sticky?' sticky':''}`} role={urgent?'alert':'status'}
    onMouseEnter={()=>toast.pause(item.id)} onMouseLeave={()=>toast.resume(item.id)} onFocus={()=>toast.pause(item.id)}
    onBlur={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))toast.resume(item.id);}}
    onKeyDown={e=>{if(e.key==='Escape'){e.stopPropagation();toast.dismiss(item.id);}}}>
    <span className="toast-icon"><Icon name={toastIcons[item.tone]} size={18}/></span>
    <div className="toast-text">
      <div className="toast-title">{item.title}{item.count>1&&<span className="toast-count">×{item.count}</span>}</div>
      {item.detail&&<div className="toast-detail">{item.detail}</div>}
    </div>
    {item.action&&<button className="toast-action" onClick={()=>{item.action!.run();toast.dismiss(item.id);}}>{item.action.label}</button>}
    <button className="icon-button toast-close" aria-label="Dismiss" onClick={()=>toast.dismiss(item.id)}><Icon name="close" size={14}/></button>
    {item.tone==='warning'&&item.ms!==undefined&&<span key={item.version} className="toast-timer" style={{animationDuration:`${item.ms}ms`}} aria-hidden="true"/>}
  </div>;
}
// Horizontal, swipeable row with edge arrows that appear on hover (pointer devices only).
export function Row({title,href,children,className='',drift=0,headerActions}:{title:ReactNode;href?:string;children:ReactNode;className?:string;drift?:number;headerActions?:ReactNode}) {
  const ref=useRef<HTMLDivElement>(null),track=useRef<HTMLDivElement>(null),[edges,setEdges]=useState({start:true,end:false}),[loops,setLoops]=useState(false);
  // Only re-renders when an edge changes.
  const update=()=>{const el=ref.current;if(!el)return;const start=el.scrollLeft<8,end=el.scrollLeft+el.clientWidth>=el.scrollWidth-8;atStart.current=start;setEdges(e=>e.start===start&&e.end===end?e:{start,end});};
  useEffect(()=>{update();const el=ref.current;if(!el)return;const resize=new ResizeObserver(update);resize.observe(el);if(track.current)resize.observe(track.current);return()=>resize.disconnect();},[]);
  const looping=drift>0&&loops,endless=useEndless(ref,track,looping,drift),atStart=useBump(ref,track,!looping,children);
  // Loop only when the cards overflow; a short row stays still and is not repeated.
  useEffect(()=>{
    if(!drift){setLoops(false);return;}const el=ref.current;if(!el)return;
    // One set's width (cards plus the gap after the last), measured the same way with or without the copies so it settles.
    const check=()=>{const style=getComputedStyle(el),pad=parseFloat(style.paddingLeft)+parseFloat(style.paddingRight),gap=parseFloat(style.columnGap)||0;setLoops((endless.copies()?endless.setWidth():el.scrollWidth-pad+gap)>el.clientWidth);};
    check();const resize=new ResizeObserver(check);resize.observe(el);if(track.current)resize.observe(track.current);return()=>resize.disconnect();
  },[drift]);
  const glide=useGlide(ref,track);
  const scroll=(direction:number)=>{const el=ref.current;if(el)glide(direction*el.clientWidth*.85,looping);};
  return <section className={`row ${className}`}>
    <div className="row-heading"><h2>{href?<a href={href}>{title}<span className="row-more">See all <Icon name="next" size={14}/></span></a>:title}</h2></div>
    {headerActions}
    <div className="row-viewport" {...endless.handlers}>
      {(looping||!edges.start)&&<button className="row-arrow left" tabIndex={-1} aria-hidden="true" onClick={()=>scroll(-1)}><Icon name="back" size={28}/></button>}
      <div className={`row-scroll ${looping?'row-endless':''}`} ref={ref} onScroll={update}><div className="row-track" ref={track}>
        {/* Identical sets: the view rests in the second and jumps back by one set width, which looks seamless. The drift can
            carry it up to one more set past wherever it rests (one back when reversed), so two copies follow. */}
        {looping?<><RowCopy>{children}</RowCopy><div className="row-set">{children}</div><RowCopy>{children}</RowCopy><RowCopy>{children}</RowCopy></>:children}
      </div></div>
      {(looping||!edges.end)&&<button className="row-arrow right" tabIndex={-1} aria-hidden="true" onClick={()=>scroll(1)}><Icon name="next" size={28}/></button>}
    </div>
  </section>;
}
// New cards at the front of a row resting at its start slide in and bump the rest along, each card animating from where
// it was (FLIP). Without this the browser re-snaps to the card that was first, leaving the new ones off screen to the left.
// A row scrolled away from its start keeps the cards in view where they are. Snap is off while the cards move.
function useBump(ref:{current:HTMLDivElement|null},track:{current:HTMLDivElement|null},enabled:boolean,children:ReactNode) {
  const seen=useRef(new Map<Element,number>()),atStart=useRef(true);
  const measure=()=>{const tr=track.current;seen.current=new Map(tr?Array.from(tr.children,c=>[c,(c as HTMLElement).offsetLeft]):[]);};
  useEffect(()=>{const tr=track.current;if(!tr)return;const resize=new ResizeObserver(measure);resize.observe(tr);return()=>resize.disconnect();},[]);
  useLayoutEffect(()=>{
    const before=seen.current;measure();const el=ref.current,tr=track.current;
    if(!el||!tr||!enabled||!before.size||!atStart.current)return;
    const cards=Array.from(tr.children) as HTMLElement[];if(cards.every(c=>before.has(c)))return;
    el.style.scrollSnapType='none';el.scrollLeft=0;
    const timing={duration:480,easing:'cubic-bezier(.4,0,.2,1)'};
    const runs=cards.map(c=>{
      const from=before.get(c);
      if(from===undefined)return c.animate([{opacity:0,transform:'scale(.9)'},{opacity:1,transform:'none'}],timing).finished;
      return from!==c.offsetLeft?c.animate([{transform:`translateX(${from-c.offsetLeft}px)`},{transform:'none'}],timing).finished:undefined;
    });
    void Promise.allSettled(runs).then(()=>{el.style.scrollSnapType='';});
  },[children]);
  return atStart;
}
// Animates a row's arrow scroll. The browser's own smooth scroll turns instant whenever Windows animation effects are
// off, so like the drift it does not follow the reduced-motion preference. Like the drift, it is a transform animation on
// the track, which is already its own layer, so the browser runs it on the compositor; the distance moves into the scroll
// position in one step when it ends. Snap is off while the track moves, or the browser would re-snap to the moving cards
// and the move would count twice. A plain row's move ends on a card's start, so turning snap back on does not nudge it.
function useGlide(ref:{current:HTMLDivElement|null},track:{current:HTMLDivElement|null}) {
  const run=useRef<{animation:Animation;distance:number}|null>(null);
  // Moves what the glide has covered so far into the scroll position, in the same frame its transform comes off.
  const commit=(done:boolean)=>{
    const current=run.current,el=ref.current;run.current=null;if(!current)return;
    const moved=(current.animation.effect?.getComputedTiming().progress??1)*current.distance;
    current.animation.cancel();if(!el)return;el.scrollLeft+=moved;if(done)el.style.scrollSnapType='';
  };
  useEffect(()=>()=>run.current?.animation.cancel(),[]);
  return (distance:number,endless:boolean)=>{
    commit(false);const el=ref.current,tr=track.current;if(!el||!tr)return;
    const from=el.scrollLeft;let to=from+distance;
    if(!endless){
      const max=el.scrollWidth-el.clientWidth,left=el.getBoundingClientRect().left,pad=parseFloat(getComputedStyle(el).scrollPaddingLeft)||0;
      const starts=Array.from(tr.children,c=>from+c.getBoundingClientRect().left-left-pad);
      to=starts.reduce((best,x)=>Math.abs(x-to)<Math.abs(best-to)?x:best,starts[0]??to);
      to=Math.max(0,Math.min(max,to));
    }
    const shift=to-from;if(Math.abs(shift)<1){el.style.scrollSnapType='';return;}
    el.style.scrollSnapType='none';
    const animation=tr.animate([{transform:'translateX(0)'},{transform:`translateX(${-shift}px)`}],{duration:520,easing:'cubic-bezier(.4,0,.2,1)',fill:'forwards'});
    const current={animation,distance:shift};run.current=current;
    animation.finished.then(()=>{if(run.current===current)commit(true);},()=>{});
  };
}
// A copy of an endless row's cards. A row is wider than the screen, so part of what is on screen is often a copy:
// it stays clickable, but screen readers and the Tab key skip it, even as its cards change what they show.
function RowCopy({children}:{children:ReactNode}) {
  const ref=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const el=ref.current;if(!el)return;
    const skip=()=>el.querySelectorAll<HTMLElement>('a[href],button,input,select,textarea,[tabindex]:not([tabindex="-1"])').forEach(f=>f.tabIndex=-1);
    skip();const watch=new MutationObserver(skip);watch.observe(el,{childList:true,subtree:true});return()=>watch.disconnect();
  },[]);
  return <div className="row-set" ref={ref} aria-hidden="true">{children}</div>;
}
// Drifts an endless row sideways at `speed` px/s. It holds still while the pointer is over the row, keyboard focus
// is inside it, or it is off screen; scrolling by hand still works while it is held. It ignores the system's reduced-motion
// preference on purpose: Settings › Home turns it off, and Windows reports reduced motion whenever animation effects are off.
// The drift is one transform animation on the track, which the browser runs on the compositor: it stays smooth and
// sub-pixel while the page is busy, and costs no script or layout per frame. Hand scrolling moves the scroll position as usual.
// A row right below another drifting row drifts the other way, so back-to-back rows move in opposite directions.
function useEndless(ref:{current:HTMLDivElement|null},track:{current:HTMLDivElement|null},on:boolean,speed:number) {
  const held=useRef({hover:false,focus:false}),sync=useRef<()=>void>(()=>{});
  const sets=()=>Array.from(track.current?.children??[]).filter(c=>c.classList.contains('row-set')).map(c=>c.firstElementChild as HTMLElement|null);
  const copies=()=>sets().length===4;
  const setWidth=()=>{const [a,b]=sets();return a&&b?b.offsetLeft-a.offsetLeft:0;};
  // Keeps the view inside the second set by jumping a whole set width, so either direction can go on forever.
  const wrap=(x:number)=>{const w=setWidth();if(!w)return x;while(x<w)x+=w;while(x>=w*2)x-=w;return x;};
  useEffect(()=>{
    const el=ref.current,tr=track.current;if(!on||!el||!tr)return;
    let animation:Animation|undefined,width=0,visible=true;
    const rows=Array.from(el.closest('.rows')?.querySelectorAll<HTMLElement>('.row-scroll')??[]),reverse=rows[rows.indexOf(el)-1]?.dataset.drift==='forward';
    el.dataset.drift=reverse?'reverse':'forward';
    // How far the drift has carried the view to the right of the scroll position (left, below zero, when reversed).
    const offset=()=>(animation?.effect?.getComputedTiming().progress??0)*width*(reverse?-1:1);
    // Moves what the drift has covered into the scroll position, so hand scrolling starts from what is on screen.
    const bake=()=>{if(!animation)return;const moved=offset();animation.pause();animation.currentTime=0;el.scrollLeft=wrap(Math.round(el.scrollLeft+moved));};
    sync.current=()=>{
      if(!animation)return;
      if(held.current.hover||held.current.focus){if(animation.playState!=='paused'||offset())bake();}
      else if(visible)animation.play();else animation.pause();
    };
    // (Re)starts the animation for the current set width, keeping how far it had got.
    const build=()=>{
      const next=setWidth();if(next===width)return;
      const progress=animation?.effect?.getComputedTiming().progress??0;animation?.cancel();animation=undefined;width=next;
      if(width<=el.clientWidth)return;
      if(el.scrollLeft<width||el.scrollLeft>=width*2)el.scrollLeft=wrap(el.scrollLeft||width);
      const duration=width/speed*1000;
      animation=tr.animate([{transform:'translateX(0)'},{transform:`translateX(${reverse?width:-width}px)`}],{duration,iterations:Infinity});
      animation.currentTime=progress*duration;sync.current();
    };
    build();
    const resize=new ResizeObserver(build);resize.observe(el);resize.observe(tr);
    const seen=new IntersectionObserver(([entry])=>{visible=!!entry?.isIntersecting;sync.current();});seen.observe(el);
    // A hand scroll that runs into an outer set is moved back to the matching spot in the middle one.
    const settle=()=>{const x=wrap(el.scrollLeft);if(Math.abs(x-el.scrollLeft)>1)el.scrollLeft=x;};
    el.addEventListener('scrollend',settle);
    return()=>{animation?.cancel();delete el.dataset.drift;resize.disconnect();seen.disconnect();el.removeEventListener('scrollend',settle);sync.current=()=>{};};
  },[on,speed]);
  const handlers={
    onPointerEnter:(e:ReactPointerEvent<HTMLElement>)=>{if(e.pointerType==='mouse'){held.current.hover=true;sync.current();}},
    onPointerLeave:()=>{held.current.hover=false;sync.current();},
    onFocus:(e:ReactFocusEvent<HTMLElement>)=>{held.current.focus=e.target.matches(':focus-visible');sync.current();},
    onBlur:()=>{held.current.focus=false;sync.current();},
  };
  return {handlers,setWidth,copies};
}
export function RowSkeleton({title,wide=false}:{title:string;wide?:boolean}) {
  return <section className="row" aria-busy="true"><div className="row-heading"><h2>{title}</h2></div><div className="row-scroll">{Array.from({length:8},(_,i)=><div key={i} className={`skeleton ${wide?'wide-skeleton':'poster-skeleton'}`}/>)}</div></section>;
}
export function Pagination({page,onChange}:{page:CatalogPage;onChange:(offset:number)=>void}) {
  if(!page.offset&&!page.hasMore)return null;
  return <div className="pagination"><span>{page.total!==undefined?`${page.total.toLocaleString()} titles`:''}{page.items.length?` · ${page.offset+1}–${page.offset+page.items.length}`:''}</span><div><button disabled={!page.offset} onClick={()=>onChange(Math.max(0,page.offset-page.limit))}>Previous</button><button disabled={!page.hasMore} onClick={()=>onChange(page.offset+page.limit)}>Next</button></div></div>;
}
const MODAL_CLOSE_MS=160;
export const MediaModalEdge=createContext<HTMLDivElement|null>(null);
// scrollKey: content that changes in place (one title's details to another's) starts at the top again.
export function Modal({title,onClose,children,variant,scrollKey}:{title:string;onClose:()=>void;children:ReactNode;variant?:'media'|'wide';scrollKey?:string}) {
  const ref=useRef<HTMLDialogElement>(null),scroller=useRef<HTMLDivElement>(null),close=useRef(onClose);close.current=onClose;
  const [edge,setEdge]=useState<HTMLDivElement|null>(null);
  useEffect(()=>{const dialog=ref.current!;dialog.showModal();document.documentElement.classList.add('modal-open');return()=>{dialog.close();document.documentElement.classList.remove('modal-open');};},[]);
  useEffect(()=>{(scroller.current??ref.current)!.scrollTop=0;},[scrollKey]);
  // Fades out before the owner unmounts it. An owner that refuses (busy) gets the dialog back once the fade is over.
  const dismiss=()=>{
    const dialog=ref.current!;if(dialog.classList.contains('closing'))return;
    dialog.classList.add('closing');
    setTimeout(()=>{close.current();setTimeout(()=>{if(dialog.isConnected)dialog.classList.remove('closing');},250);},MODAL_CLOSE_MS);
  };
  const content=<div className="modal-content"><button className="icon-button modal-close" aria-label="Close" onClick={dismiss}><Icon name="close"/></button>{children}</div>;
  return <dialog ref={ref} className={variant==='media'?'media-dialog':variant==='wide'?'wide-dialog':''} aria-label={title} onCancel={e=>{e.preventDefault();dismiss();}} onClick={e=>{if(e.target===ref.current)dismiss();}}>
    {variant==='media'?<MediaModalEdge.Provider value={edge}>
      <div ref={scroller} className="media-dialog-scroll">{content}</div>
      <div ref={setEdge} className="media-dialog-edge"/>
    </MediaModalEdge.Provider>:content}
  </dialog>;
}
