import {hash,requireThat} from './auth.mjs';
import {activities} from './analysis.mjs';
import {feedingEvidence} from './feeding.mjs';
import {localDay} from './time.mjs';
import {evaluate,inWindow,occurrence,watcher} from './watchers.mjs';

// Keep the original identities for existing receipts and diary records. New
// meal IDs are reserved for the shared plan, even after a row is removed.
export const defaultSchedule=Object.freeze({breakfast:480,lunch:780,monitoring:60,grace:60});
const original=id=>id==='breakfast' || id==='lunch';
export const isMealID=id=>original(id) || /^meal_[0-9a-f]{18}$/.test(id);
// A record keeps its original watcher IDs even after the plan is edited.
// Unlabelled records predate independent watchers and belong to the meal diary.
export const mealRecord=record=>!record.watchers || record.watchers.some(isMealID);
export const mealPlan=s=>s.meals??[
  {id:'breakfast',name:'Breakfast',start:s.breakfast},
  {id:'lunch',name:'Lunch',start:s.lunch}
];
export function drySchedule({breakfast,lunch,meals,monitoring=defaultSchedule.monitoring,grace=defaultSchedule.grace}) {
  if(!meals) return {breakfast,lunch,monitoring,grace};
  return {meals:meals.map(({id,name,start,since})=>({id,name,start,...(since!==undefined?{since}:{})})),monitoring,grace};
}
const source=(account,camera)=>hash(JSON.stringify([account,camera]));
const authorized=(d,camera)=>Boolean(d.link?.account && camera &&
  d.link.cameras.some(c=>c.id===camera));

// Only the trusted backend configures independent rules. No arbitrary prompt,
// evidence, provider settings, camera grants or effective time from the browser.
export function configureWatcher(d,input,now=Date.now()) {
  const rule=watcher(input);
  requireThat(authorized(d,rule.camera),403,'Camera unavailable.');
  requireThat(activities.includes(rule.activity),422,'Unsupported detector activity.');
  if(isMealID(rule.id)) {
    requireThat(mealPlan(d.schedule).some(m=>m.id===rule.id) &&
      rule.activity==='EATING_DRY' && rule.trigger==='missing',422);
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
  const key=source(d.link?.account,camera);
  const defaults=mealPlan(schedule).map(({id,name,start,since})=>({id,mealName:name,activity:'EATING_DRY',trigger:'missing',
    camera,start,monitoring:schedule.monitoring,grace:schedule.grace,
    source:key,since:d.trackingSince?Math.max(Date.parse(d.trackingSince),since??0):null}));
  const byID=new Map(defaults.map(w=>[w.id,w]));
  for(const w of d.watchers??[]) {
    const meal=byID.get(w.id);
    if(meal) byID.set(w.id,{...w,mealName:meal.mealName});
    else if(!isMealID(w.id)) byID.set(w.id,w);
  }
  return [...byID.values()].map(w=>({...w,enabled:authorized(d,w.camera) &&
    w.source===source(d.link.account,w.camera) && Number.isFinite(w.since)}));
}

export function windows(d,day) {
  const windows=rules(d).map(rule=>occurrence(rule,day,d.timeZone)).filter(Boolean);
  // A spring clock change can bring two separate servings closer together.
  // Stop the earlier window at the next serving, even on a shorter day.
  let prior;
  for(const w of windows) {
    if(!w.mealName) continue;
    if(prior && prior.start+prior.monitoring<=w.start && prior.monitoringEnds>w.opens)
      prior.monitoringEnds=w.opens;
    prior=w;
  }
  return windows;
}

export function activeWindows(d,device,at) {
  return windows(d,localDay(at,d.timeZone)).filter(w=>w.enabled && w.camera===device &&
    at>=w.since && inWindow(w,at));
}

export function activeMeal(d,device,at) {
  return activeWindows(d,device,at).find(w=>w.mealName && w.activity==='EATING_DRY');
}

// Pin legacy meal records to the old source before changing a camera assignment.
export function bindLegacyRecords(d) {
  if(!d.link?.selected) return;
  const key=source(d.link.account,d.link.selected);
  for(const record of [...d.visits,...d.gaps]) {
    if(!record.source) record.source=key;
  }
}

function applies(record,w) {
  if(record.source && record.source!==w.source) return false;
  return w.mealName ? mealRecord(record) : record.watchers?.includes(w.id);
}

// Use the same assignment for private history and shared meal warnings.
// An old window can overlap a replacement meal without belonging to it.
export function mealForCheck(meals,record) {
  const at=Date.parse(record.start);
  return meals.find(w=>applies(record,w) && inWindow(w,at)) ??
    meals.find(w=>applies(record,w) && record.watchers?.includes(w.id) &&
      Date.parse(record.end)>w.opens && at<w.monitoringEnds);
}

export function checkWatchers(d,day,now) {
  return windows(d,day).map(w=>{
    const records={visits:d.visits.filter(v=>applies(v,w)),gaps:d.gaps.filter(g=>applies(g,w))};
    if(w.mealName) {
      // Already reviewed eating counts from the serving time, even if the
      // current permission to collect recordings began later.
      records.evidenceFrom=w.opens;
      records.priorCoverage=d.mealCoverage;
    }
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
