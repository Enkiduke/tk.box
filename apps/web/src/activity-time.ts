import {useEffect,useState} from 'react';
import {api,ApiClientError} from './api.js';

export const ACTIVITY_REFRESH_MS=5000;
export const ACTIVITY_IDLE_MS=15000;

export type ActivityTiming={state:'playing'|'paused'|'buffering';positionMs?:number;durationMs?:number};
export type ActivitySource={videoCodec?:string;audioCodec?:string;width?:number;height?:number;container?:string;bitrateKbps?:number};
export type ActivityMedia={title:string;type:string;year?:number;show?:string;album?:string;season?:number;episode?:number;durationMs?:number;posterId?:string};
export type ActivityStream=ActivityTiming&{id:string;kind:'vod'|'live'|'custom'|'plex';user:string;client:string;ip:string;local:boolean;startedAt?:number;delivery:'direct'|'remux'|'transcode';
  canStop:boolean;video?:string;audio?:string;speed?:number;live?:boolean;
  quality?:string;target?:{maxHeight?:number;maxBitrateKbps?:number};rateKbps:number;source?:ActivitySource;channelId?:string;channel?:{name:string;number:number};
  media?:ActivityMedia;program?:string;behindLiveMs?:number};
export type ActivityView={streams:ActivityStream[];transcodes:number;bandwidthKbps:number;wanBandwidthKbps:number;plexError?:string};
export type ActivitySnapshot={view?:ActivityView&{receivedAt:number};error?:string};

// One shared /admin/activity poller for HeaderStreams and Admin › Activity: deduplicates in-flight fetches
// and polls at the fastest active subscriber's cadence (5s when open/watching Now Playing, 15s otherwise).
type Subscriber={intervalMs:number;notify:(s:ActivitySnapshot)=>void};
const subscribers=new Set<Subscriber>();
let snapshot:ActivitySnapshot={},inflight:Promise<void>|undefined,pollTimer:number|undefined,activeInterval=0;

function emit() {for(const sub of subscribers)sub.notify(snapshot);}
export function refreshActivity() {
  if(inflight)return inflight;
  inflight=api<ActivityView>('/admin/activity').then(v=>{
    snapshot={view:{...v,receivedAt:Date.now()},error:undefined};
    emit();
  },(e:ApiClientError)=>{
    snapshot={...snapshot,error:e.message};
    emit();
  }).finally(()=>{inflight=undefined;});
  return inflight;
}
function syncActivityTimer() {
  if(!subscribers.size){
    if(pollTimer!==undefined){window.clearInterval(pollTimer);pollTimer=undefined;activeInterval=0;}
    snapshot={};
    return;
  }
  let fastest=Infinity;
  for(const sub of subscribers)if(sub.intervalMs<fastest)fastest=sub.intervalMs;
  if(pollTimer!==undefined&&activeInterval===fastest)return;
  if(pollTimer!==undefined)window.clearInterval(pollTimer);
  activeInterval=fastest;
  pollTimer=window.setInterval(()=>{if(!document.hidden)void refreshActivity();},fastest);
}
export function useSharedActivity(intervalMs:number) {
  const [state,setState]=useState<ActivitySnapshot>(()=>snapshot);
  useEffect(()=>{
    const sub:Subscriber={intervalMs,notify:setState};
    subscribers.add(sub);
    setState(snapshot);
    syncActivityTimer();
    // Refresh immediately if we have no data yet or the last read is older than this subscriber's cadence.
    if(!snapshot.view||Date.now()-snapshot.view.receivedAt>=intervalMs)void refreshActivity();
    return()=>{subscribers.delete(sub);syncActivityTimer();};
  },[intervalMs]);
  return {view:state.view,error:state.error,reload:()=>void refreshActivity()};
}

export function useActivityClock(active:boolean) {
  const [now,setNow]=useState(Date.now);
  useEffect(()=>{
    if(!active)return;
    const tick=()=>setNow(Date.now());
    tick();
    const timer=window.setInterval(tick,1000);
    return()=>window.clearInterval(timer);
  },[active]);
  return now;
}

// Estimate up to the next expected refresh. If polling fails, stale playback stops advancing.
export function activityElapsed(now:number,receivedAt:number) {
  return Math.max(0,Math.min(ACTIVITY_REFRESH_MS,now-receivedAt));
}

export function activityPosition({positionMs,durationMs,state}:ActivityTiming,elapsedMs:number) {
  if(positionMs===undefined||!durationMs)return;
  const position=Math.max(0,Math.min(durationMs,positionMs+(state==='playing'?elapsedMs:0)));
  return {progress:position/durationMs,time:`${formatActivityTime(position)} / ${formatActivityTime(durationMs)}`};
}

export function formatActivityTime(ms:number) {
  const seconds=Math.max(0,Math.floor(ms/1000)),hours=Math.floor(seconds/3600),minutes=Math.floor(seconds/60)%60;
  const remainder=String(seconds%60).padStart(2,'0');
  return hours?`${hours}:${String(minutes).padStart(2,'0')}:${remainder}`:`${minutes}:${remainder}`;
}
