import {hash,requireThat} from './auth.mjs';
import {possibleInstant} from './time.mjs';

// A watcher describes a daily expectation. The detector supplies observations,
// never the schedule, the notification policy or the result of an absence check.
export function watcher(input) {
  const {id,camera,activity,trigger,start,monitoring,grace}=input??{};
  requireThat(typeof id==='string' && /^[a-z][a-z0-9_-]{0,63}$/.test(id) &&
    typeof camera==='string' && camera.length>0 &&
    typeof activity==='string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(activity) &&
    ['happened','missing'].includes(trigger),422,'Invalid watcher.');
  requireThat(Number.isInteger(start) && start>=0 && start<1440 &&
    [monitoring,grace].every(n=>Number.isInteger(n) && n>0 && start+n<=1440),
    422,'Use whole minutes and end both periods by midnight.');
  return {id,camera,activity,trigger,start,monitoring,grace};
}

export function occurrence(rule,day,zone) {
  const opens=possibleInstant(day,rule.start,zone);
  if(opens===null) return null; // The clock skipped this local time.
  return {...rule,opens,monitoringEnds:opens+rule.monitoring*60000,
    deadline:opens+rule.grace*60000};
}

export function inWindow(w,t) {
  return w.opens<=t && t<w.monitoringEnds;
}

// A duration edit can move the start of the current plan past the serving.
// Both the diary and the clock need continuous coverage up to that edit,
// or only through the required portion of an already closed window.
export function coveredFromStart(w,since,priorCoverage,now) {
  if(since<=w.opens) return true;
  const through=Math.min(now,since,w.monitoringEnds,w.deadline);
  return now>=w.opens && priorCoverage.some(([from,to])=>from<=w.opens && to>=through);
}

// Activity recognition is the default evidence policy. A detector can supply
// a stricter test such as the accumulated feeding time at a particular station.
function observed(visit,opens,end,now) {
  const t=Date.parse(visit.start);
  return t>=opens && t<end && t<=now ? 'observed' : null;
}

// Pure decision for either a motion completion or a clock tick. The caller
// supplies records scoped to this camera and watcher, including outstanding work.
export function evaluate(w,{visits,gaps,evidenceFrom,priorCoverage=[]},now,evidence=observed,preferredBasis) {
  const matches=[];
  let basis=null;
  const since=w.since??w.opens;
  const started=now>=w.opens, due=now>=w.deadline;
  // A negative decision needs continuous monitoring through the earlier of
  // the deadline and the window end. A saved observation can stand on its own.
  const cutoff=Math.min(now,w.monitoringEnds,w.deadline);
  const monitored=w.enabled!==false && coveredFromStart(w,since,priorCoverage,now);
  const from=evidenceFrom??Math.max(since,w.opens);
  for(const visit of visits) {
    if(visit.activity!==w.activity) continue;
    const proof=evidence(visit,from,w.monitoringEnds,now);
    if(!proof) continue;
    matches.push(visit.id);
    if(!basis || proof===preferredBasis) basis=proof;
  }
  // A failure after an early deadline cannot invalidate that earlier check.
  // Later positive evidence can still resolve the active warning.
  let gap=false,pending=false;
  for(const g of gaps) {
    if(!started || Date.parse(g.start)>=cutoff || Date.parse(g.end)<=w.opens) continue;
    if(g.pendingUntil>now) pending=true;
    else gap=true;
  }
  const matched=matches.length>0;
  const notices=[];
  const emit=(type,visitID=null)=>{
    const id=hash(JSON.stringify([w.id,w.source??w.camera,w.opens,type,visitID]));
    notices.push({id,watcher:w.id,type,visitID});
  };
  if(w.trigger==='happened') {
    if(w.enabled!==false) for(const id of new Set(matches)) emit('happened',id);
  } else if(w.trigger==='missing' && due && monitored && !matched && !pending) {
    emit(gap?'interrupted':'missing');
  }
  return {started,due,monitored,monitoringEnded:now>=w.monitoringEnds,
    matched,matches,basis,gap,pending,notices};
}
