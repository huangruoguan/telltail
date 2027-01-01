import {hash} from './auth.mjs';
import {windows} from './monitoring.mjs';
import {localDay,previousDay} from './time.mjs';

const minute=60000;
const nextDay=day=>new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
export const settleMs=2*minute;
export const maxDelayMs=15*minute;

// The one-minute timer only reads this hint. A due hint is never authority
// to use a camera or send a message. Rebuild the plan under the home lease.
export const clockKey='NOTIFY#NEXT';
export const notificationKey='NOTIFY#STATE';

// The household switch pauses scheduled work without revoking anyone's
// browser subscription. Use the same recipients to schedule and deliver.
export function alertDevices(prefs) {
  if(!prefs || prefs.householdAlerts===false) return [];
  return prefs.devices.filter(d=>prefs.missedMeals?.[d.recipient]===true);
}

// Each task refers to an occurrence in household time. Keep the meal's stable
// ID for deduplication when its name, clock time or grace is edited.
export function mealClock(diary,watch,prefs,now) {
  const result={nextCheckAt:0,due:[]};
  const devices=alertDevices(prefs);
  if(!devices.length || watch?.mode!=='auto' || !Number.isSafeInteger(watch.since)) return result;
  const earliest=Math.max(watch.since,Math.min(...devices.map(d=>d.since)));
  const today=localDay(now,diary.timeZone);
  const days=[previousDay(today),today,nextDay(today),nextDay(nextDay(today))];
  const schedule=(w,day,key,at,step,cutoff,record)=>{
    if(!result.nextCheckAt || at<result.nextCheckAt) result.nextCheckAt=at;
    if(at<=now) {
      const token=hash(JSON.stringify([key,w.source,watch.camera,w.opens,w.deadline,cutoff,at,step]));
      result.due.push({w,day,key,at,step,cutoff,record,token});
    }
  };
  for(const day of days) {
    // Includes yesterday's deadline at midnight and a spring-forward skip.
    for(const w of windows({...diary,watchers:[]},day)) {
      if(!w.mealName || !w.enabled || w.opens<Math.max(earliest,w.since)) continue;
      const key=day+'/'+w.id;
      const old=prefs.checks[key];
      if(old?.sent) continue;
      const cutoff=Math.min(w.deadline,w.monitoringEnds);
      const verify=cutoff+settleMs;
      if(now>Math.max(w.deadline,verify)+maxDelayMs) continue;
      const record=old?.opens===w.opens && old.camera===watch.camera ? old :
        {opens:w.opens,camera:watch.camera};
      if(record.done===w.deadline && record.end===cutoff) continue;
      if(record.online===undefined) schedule(w,day,key,w.opens,'open',cutoff,record);
      else if(record.verified===cutoff) schedule(w,day,key,w.deadline,'deliver',cutoff,record);
      else schedule(w,day,key,record.retryFor===cutoff?record.retryAt:verify,'verify',cutoff,record);
    }
    if(day>=today && result.nextCheckAt) break;
  }
  return result;
}

export function pruneChecks(prefs,diary,now) {
  const yesterday=previousDay(localDay(now,diary.timeZone));
  const ids=new Set(diary.schedule.meals?.map(m=>m.id)??['breakfast','lunch']);
  for(const key of Object.keys(prefs.checks)) {
    const [day,id]=key.split('/');
    const record=prefs.checks[key];
    const stale=record.done && now>Math.max(record.done,record.end+settleMs)+maxDelayMs;
    if(day<yesterday || stale || !ids.has(id)) delete prefs.checks[key];
  }
}

// Apply a plan change before writing the new wake-up hint. A shorter grace
// that has already elapsed can update Overview, but can't create a late push.
export function skipPastDeadlines(prefs,diary,now) {
  const today=localDay(now,diary.timeZone);
  for(const day of [previousDay(today),today]) {
    for(const w of windows({...diary,watchers:[]},day)) {
      if(w.deadline>now) continue;
      const key=day+'/'+w.id;
      const old=prefs.checks[key];
      if(!old || old.sent || old.opens!==w.opens) continue;
      const cutoff=Math.min(w.deadline,w.monitoringEnds);
      if(old.deadline!==w.deadline || old.cutoff!==cutoff)
        prefs.checks[key]={...old,done:w.deadline,end:cutoff};
    }
  }
}
