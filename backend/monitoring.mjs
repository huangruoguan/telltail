import {hash,requireThat} from './auth.mjs';
import {activities} from './analysis.mjs';
import {feedingEvidence} from './feeding.mjs';
import {localDay} from './time.mjs';
import {evaluate,inWindow,occurrence,watcher} from './watchers.mjs';

// The existing two settings and camera picker are a bulk editor for the
// two meal presets. Older encrypted diaries need no migration to start.
export const meals=Object.freeze(['breakfast','lunch']);
export const defaultSchedule=Object.freeze({breakfast:480,lunch:780,monitoring:60,grace:60});
export const drySchedule=({breakfast,lunch,monitoring=defaultSchedule.monitoring,grace=defaultSchedule.grace})=>
  ({breakfast,lunch,monitoring,grace});
const source=(account,camera)=>hash(JSON.stringify([account,camera]));
const authorized=(d,camera)=>Boolean(d.link?.account && camera &&
  d.link.cameras.some(c=>c.id===camera));

// Only the trusted backend configures independent rules. No arbitrary prompt,
// evidence, provider settings, camera grants or effective time from the browser.
export function configureWatcher(d,input,now=Date.now()) {
  const rule=watcher(input);
  requireThat(authorized(d,rule.camera),403,'Camera unavailable.');
  requireThat(activities.includes(rule.activity),422,'Unsupported detector activity.');
  if(meals.includes(rule.id)) {
    requireThat(rule.activity==='EATING_DRY' && rule.trigger==='missing',422);
  }
  const previous=rules(d).find(w=>w.id===rule.id);
  const key=source(d.link.account,rule.camera);
  const unchanged=previous?.source===key && previous.start===rule.start &&
    previous.monitoring===rule.monitoring && previous.activity===rule.activity &&
    previous.trigger===rule.trigger;
  const since=unchanged && Number.isFinite(previous.since)?previous.since:now;
  bindLegacyRecords(d);
  d.watchers=[...(d.watchers??[]).filter(w=>w.id!==rule.id),{...rule,source:key,since}];
}

export function removeWatcher(d,id) {
  // Removing an override restores the PWA preset. Custom rules stop entirely.
  d.watchers=(d.watchers??[]).filter(w=>w.id!==id);
}

// Explicit projection is also used on read so older or unrecognized fields
// cannot become detector settings or serialized attachments.
export function storedWatchers(d) {
  return (d.watchers??[]).map(w=>({...watcher(w),source:w.source,since:w.since}));
}

export function rules(d) {
  const schedule=drySchedule(d.schedule);
  const camera=d.link?.selected??null;
  const defaults=meals.map(id=>({id,activity:'EATING_DRY',trigger:'missing',
    camera,start:schedule[id],monitoring:schedule.monitoring,grace:schedule.grace,
    source:source(d.link?.account,camera),since:d.trackingSince?Date.parse(d.trackingSince):null}));
  const byID=new Map(defaults.map(w=>[w.id,w]));
  for(const w of d.watchers??[]) byID.set(w.id,w);
  return [...byID.values()].map(w=>({...w,enabled:authorized(d,w.camera) &&
    w.source===source(d.link.account,w.camera) && Number.isFinite(w.since)}));
}

export function windows(d,day) {
  return rules(d).map(rule=>occurrence(rule,day,d.timeZone));
}

export function activeWindows(d,device,at) {
  return windows(d,localDay(at,d.timeZone)).filter(w=>w.enabled && w.camera===device &&
    at>=w.since && inWindow(w,at));
}

// Only the two meal presets may consume records from before camera scoping.
// Pin these to the old source before changing any camera assignment.
export function bindLegacyRecords(d) {
  if(!d.link?.selected) return;
  const key=source(d.link.account,d.link.selected);
  for(const record of [...d.visits,...d.gaps]) {
    if(!record.source) record.source=key;
  }
}

function applies(record,w) {
  if(record.source && record.source!==w.source) return false;
  return record.watchers?record.watchers.includes(w.id):meals.includes(w.id);
}

export function checkWatchers(d,day,now) {
  return windows(d,day).map(w=>{
    const records={visits:d.visits.filter(v=>applies(v,w)),gaps:d.gaps.filter(g=>applies(g,w))};
    const result=w.activity==='EATING_DRY'
      ? evaluate(w,records,now,feedingEvidence,'bites')
      : evaluate(w,records,now);
    return {...w,...result};
  });
}

// A scheduler can call this even on an empty day. Repeated evaluations return
// the same delivery IDs. The future push transport must claim each ID once.
export function watcherNotices(d,day,now) {
  return checkWatchers(d,day,now).flatMap(result=>result.notices);
}

export function motionNotices(d,at,now,visits) {
  const ids=new Set(visits.map(v=>v.id));
  return watcherNotices(d,localDay(at,d.timeZone),now)
    .filter(n=>n.type==='happened' && ids.has(n.visitID));
}
