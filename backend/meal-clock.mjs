import {hash} from './auth.mjs';
import {windows} from './monitoring.mjs';
import {coveredFromStart} from './watchers.mjs';
import {localDay,previousDay} from './time.mjs';

const minute=60000;
const nextDay=day=>new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
export const settleMs=2*minute;
export const maxDelayMs=15*minute;

// The one-minute timer only reads this hint. A due hint is never authority
// to use a camera or send a message. Rebuild the plan under the home lease.
export const clockKey='NOTIFY#NEXT';
export const notificationKey='NOTIFY#STATE';

// Delivery preferences are separate from the camera checks Meal watch needs.
export function alertDevices(prefs,topic) {
  if(!prefs || prefs.householdAlerts===false) return [];
  return prefs.devices.filter(d=>d[topic]);
}

// Each task refers to an occurrence in household time. Keep the meal's stable
// ID for deduplication when its name, clock time or grace is edited.
export function mealClock(diary,watch,prefs,now) {
  const result={nextCheckAt:0,due:[]};
  const issue=watch?.cameraIssue;
  if(issue?.checkAt) {
    result.nextCheckAt=issue.checkAt;
    if(issue.checkAt<=now) result.due.push({step:'camera',
      token:hash(JSON.stringify([watch.camera,issue.id,issue.checkAt,watch.cameraSignal]))});
  }
  if(watch?.mode!=='auto' || !Number.isSafeInteger(watch.since)) return result;
  const today=localDay(now,diary.timeZone);
  const days=[previousDay(today),today,nextDay(today),nextDay(nextDay(today))];
  const schedule=(w,day,key,at,step,cutoff,record)=>{
    if(!result.nextCheckAt || at<result.nextCheckAt) result.nextCheckAt=at;
    if(at<=now) {
      const token=hash(JSON.stringify([key,w.source,watch.camera,w.opens,w.deadline,cutoff,at,step,watch.cameraSignal]));
      result.due.push({w,day,key,at,step,cutoff,record,token});
    }
  };
  for(const day of days) {
    const prior=watch.watched?.day===day ? watch.watched.ranges : [];
    // Includes yesterday's deadline at midnight and a spring-forward skip.
    for(const w of windows({...diary,watchers:[]},day)) {
      // Keep the original camera and serving eligibility checks. Prior coverage
      // can bridge a monitoring edit, never a new or retimed meal.
      if(!w.mealName || !w.enabled || w.opens<w.since || !coveredFromStart(w,watch.since,prior,now)) continue;
      const key=day+'/'+w.id;
      const old=prefs.checks[key];
      if(old?.sent) continue;
      const cutoff=Math.min(w.deadline,w.monitoringEnds);
      const verify=cutoff+settleMs;
      const record=old?.opens===w.opens && old.camera===watch.camera ? old :
        {opens:w.opens,camera:watch.camera};
      if(record.done===w.deadline && record.end===cutoff) continue;
      if(now>Math.max(w.deadline,verify)+maxDelayMs) {
        // A missed timer may invalidate coverage but cannot authorize a
        // retroactive push. Don't reconstruct old, unscheduled occurrences.
        if(record.verified!==cutoff && (record.online!==undefined || prefs.nextCheckAt===w.opens))
          schedule(w,day,key,w.opens,'expired',cutoff,record);
      } else if(record.online===undefined) schedule(w,day,key,w.opens,'open',cutoff,record);
      else if(record.verified===cutoff) schedule(w,day,key,w.deadline,'deliver',cutoff,record);
      else schedule(w,day,key,record.retryFor===cutoff?record.retryAt:verify,'verify',cutoff,record);
    }
    if(day>=today && result.nextCheckAt && localDay(result.nextCheckAt,diary.timeZone)<=day) break;
  }
  return result;
}

export function pruneChecks(prefs,diary,now) {
  const yesterday=previousDay(localDay(now,diary.timeZone));
  const ids=new Set(diary.schedule.meals?.map(m=>m.id)??['breakfast','lunch']);
  for(const key of Object.keys(prefs.checks)) {
    const [day,id]=key.split('/');
    // Keep a just-expired opening until its stale wake-up hint advances.
    // Otherwise check records for minute-by-minute plans could fill the item.
    const row=prefs.checks[key];
    const stale=row.done && row.opens!==prefs.nextCheckAt && now>Math.max(row.done,row.end+settleMs)+maxDelayMs;
    if(day<yesterday || stale || !ids.has(id)) delete prefs.checks[key];
  }
}

// Apply a plan change before writing the new wake-up hint. A shorter grace
// that has already elapsed can update Overview, but can't create a late push.
export function skipPastDeadlines(prefs,diary,now) {
  const today=localDay(now,diary.timeZone);
  for(const day of [previousDay(today),today]) {
    for(const w of windows({...diary,watchers:[]},day)) {
      const key=day+'/'+w.id;
      const old=prefs.checks[key];
      if(!old || old.sent || old.opens!==w.opens) continue;
      const cutoff=Math.min(w.deadline,w.monitoringEnds);
      // A still-pending verification can change cutoff without changing its
      // deadline. Do not turn that edit into a completed delivery.
      if(w.deadline<=now && (old.deadline!==w.deadline || old.done!==undefined))
        prefs.checks[key]={...old,done:w.deadline,end:cutoff};
      else if(old.online!==undefined) {
        old.deadline=w.deadline;
        old.cutoff=cutoff;
      }
    }
  }
}
