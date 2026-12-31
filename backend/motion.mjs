import {hash,requireThat} from './auth.mjs';
import {activeWindows,motionNotices,rules} from './monitoring.mjs';
import {motionFor} from './ring.mjs';
import {timingToleranceMs} from './ring-download.mjs';
import {observations} from './analysis.mjs';
import {videoReader} from './video.mjs';

// Covers the adapter's bounded download, upload, inspection and cleanup. A
// worker that disappears leaves an interruption rather than a false absence.
const leaseMs=7*60000;
const timestamp=t=>new Date(t).toISOString();

// Entry point for the future Ring delivery worker. The account and recording
// range must come from the authenticated integration, never a browser request.
export async function ingest({store,owner,delivery,durationMs,credentials}) {
  const read=()=>store.read(owner);
  const {diary}=read();
  requireThat(diary.link?.account && diary.link.account===credentials.account,403);
  return processMotion(diary,delivery,durationMs,(...args)=>videoReader(credentials)(...args),read,
    ({diary,revision})=>store.save(owner,diary,revision));
}

// All applicable windows include the event's beginning, so the first
// unsampled second tells us which checks lack coverage, even for early grace.
function firstMissingSample(inspected,duration) {
  for(let i=0;i*1000<duration;i++) if(!inspected?.has(i)) return i*1000;
  return null;
}

export async function processMotion(diary,delivery,durationMs,readRecording,read=()=>({diary}),save=()=>{}) {
  const devices=rules(diary).filter(w=>w.enabled).map(w=>w.camera);
  const event=motionFor(diary.link,delivery.raw,delivery.signature,delivery.key,devices);
  if(!event) return {result:'ignored'};
  const {deviceID,eventID,at}=event;
  requireThat(eventID.length>0 && at>0 && Number.isFinite(new Date(at).getTime()));
  const active=activeWindows(diary,deviceID,at);
  if(!active.length) return {result:'ignored'};
  requireThat(Number.isSafeInteger(durationMs) && durationMs>0 && durationMs<=900000);
  // Every current rule uses the same cat detector. All active windows contain
  // this event, so one authorized read can cover their union from event time.
  const window=active.reduce((a,b)=>a.monitoringEnds>=b.monitoringEnds?a:b);
  const lengthMs=Math.min(durationMs,window.monitoringEnds-at);
  const account=diary.link.account;
  const visitID=n=>hash(JSON.stringify([account,deviceID,eventID,n]));
  const id=visitID(0);
  const now=Date.now();
  if(diary.visits.some(v=>v.id===id) || diary.reviewed?.some(r=>r.id===id && r.expires>now) ||
     diary.gaps.some(g=>g.id===id && g.pendingUntil>now)) return {result:'duplicate'};

  // A concurrent camera change, removal or shorter window must revoke access
  // before any further transfer. Grace edits never expand or cancel a read.
  const remaining=(current,mediaStart,mediaLength=lengthMs)=>{
    if(current.link?.account!==account) return [];
    const available=activeWindows(current,deviceID,at);
    return active.filter(w=>available.some(a=>a.id===w.id && a.since===w.since &&
      a.opens===w.opens && a.activity===w.activity && mediaStart>=Math.max(a.opens,a.since) &&
      Math.min(mediaStart+mediaLength,w.monitoringEnds)<=a.monitoringEnds));
  };
  const selected=(mediaStart=at,mediaLength=lengthMs)=>remaining(read().diary,mediaStart,mediaLength).length===active.length;
  const scope={source:window.source,watchers:active.map(w=>w.id)};
  const range={id,start:timestamp(at),end:timestamp(at+lengthMs),...scope};
  const pendingUntil=now+leaseMs;
  const claim=read();
  claim.diary.gaps=claim.diary.gaps.filter(g=>g.id!==id);
  claim.diary.gaps.push({...range,pendingUntil});
  save(claim);

  let result;
  try {
    const {output,start,durationMs:length}=await readRecording(event,lengthMs,selected,window);
    requireThat(Number.isSafeInteger(start) && Math.abs(start-at)<=timingToleranceMs &&
      Number.isSafeInteger(length) && Math.abs(length-lengthMs)<=timingToleranceMs &&
      start>=window.opens && start+length<=window.monitoringEnds);
    const visits=observations(output,start,length,visitID);
    const missing=firstMissingSample(output.inspected,length);
    result={start,length,visits,missing};
  } catch {
    // No raw provider errors, media identifiers or URLs leave the worker.
  }

  const current=read();
  const d=current.diary;
  if(!d.gaps.some(g=>g.id===id && g.pendingUntil===pendingUntil)) return {result:'duplicate'};
  d.gaps=d.gaps.filter(g=>g.id!==id);
  if(remaining(d,result?.start??at,result?.length).length!==active.length) {
    // A cancelled shared job still leaves a gap for any surviving watcher.
    const surviving=remaining(d,at).map(w=>w.id);
    if(surviving.length) d.gaps.push({...range,watchers:surviving});
    save(current);
    return {result:'ignored'};
  }
  if(!result) {
    d.gaps.push(range);
    save(current);
    return {result:'interrupted'};
  }
  const {start,length,visits,missing}=result;
  if(missing!==null) d.gaps.push({...range,start:timestamp(start+missing),end:timestamp(start+length)});
  d.visits.push(...visits.map(v=>({...v,source:scope.source,
    watchers:active.filter(w=>Date.parse(v.start)<w.monitoringEnds).map(w=>w.id)})));
  if(!visits.length && missing===null) {
    // Successful empty reviews have no diary entry to deduplicate on retry.
    d.reviewed=(d.reviewed??[]).filter(r=>r.expires>now);
    d.reviewed.push({id,expires:now+86400000});
  }
  save(current);
  if(!visits.length && missing!==null) return {result:'interrupted'};
  const notices=motionNotices(d,at,Date.now(),visits);
  return {result:visits.length?'visits':'empty',count:visits.length,...(notices.length?{notices}:{})};
}
