import {randomBytes} from 'node:crypto';
import {chooseCamera} from './ring.mjs';
import {headDownRule} from './feeding.mjs';
import {requireThat} from './auth.mjs';
import {iso,localDay,checkDay} from './time.mjs';
import {inWindow} from './watchers.mjs';
import {isCameraGap,isSkipped} from './warnings.mjs';
import {bindLegacyRecords,checkWatchers,configureWatcher,defaultSchedule,drySchedule,isMealID,mealForCheck,mealPlan,mealRecord,storedWatchers,windows} from './monitoring.mjs';

export {instant,localDay,iso,previousDay} from './time.mjs';

export function blank() {
  return {name:'My cat',timeZone:'America/Los_Angeles',schedule:{...defaultSchedule},watchers:[],visits:[],gaps:[]};
}

// The clock and the signed-in diary must see exactly the same evidence.
export function monitoredDiary(diary,day,view) {
  const onDay=row=>localDay(Date.parse(row.start),diary.timeZone)===day;
  return {...diary,watchers:[],trackingSince:view.since,mealCoverage:view.priorCoverage,
    visits:[...diary.visits.filter(onDay),...view.page.visits],
    gaps:[...diary.gaps.filter(onDay),...view.page.gaps]};
}

// Compatibility adapter for the offline calibration tool and v2 diary.
export function dryWindowAt(d,at) {
  return windows(d,localDay(at,d.timeZone)).find(w=>w.mealName && inWindow(w,at));
}

function checks(d,day,now) {
  const meals=checkWatchers(d,day,now).filter(w=>w.mealName);
  // Coverage still protects the missed verdict. Only expose whether a
  // technical failure belongs to this meal, never the owner's reason.
  const failures=new Set(),cameraGaps=new Set();
  for(const g of d.gaps) {
    if(g.pendingUntil>now || isSkipped(g)) continue;
    const meal=mealForCheck(meals,g);
    if(meal) {
      failures.add(meal.id);
      if(isCameraGap(g)) cameraGaps.add(meal.id);
    }
  }
  return meals.map(w=>({
    id:w.id,name:w.mealName,food:w.activity,opens:iso(w.opens),monitoringEnds:iso(w.monitoringEnds),deadline:iso(w.deadline),
    ate:w.matched,basis:w.basis,started:w.started,due:w.due,matches:w.matches,monitored:w.monitored,
    gap:w.gap,checkFailed:failures.has(w.id),pending:w.pending,monitoringEnded:w.monitoringEnded,
    ...(cameraGaps.has(w.id)?{cameraGap:true}:{}),
    alert:w.notices.some(n=>n.type==='missing')
  }));
}

export function snapshot(d,revision,day,now,demo) {
  const today=localDay(now,d.timeZone);
  const visits=d.visits.filter(mealRecord)
    .sort((a,b)=>Date.parse(b.start)-Date.parse(a.start));
  day ||= demo && visits.length ? localDay(Date.parse(visits[0].start),d.timeZone) : today;
  checkDay(day);
  requireThat(day<=today);
  // The v2 clock map stays numeric. Names and order travel with the evaluated
  // meals. Never return the server's monitoring effective times to the editor.
  const s=drySchedule(d.schedule);
  const plan=mealPlan(s),meals=checks(d,day,now);
  const schedule={...Object.fromEntries(plan.map(m=>[m.id,m.start])),monitoring:s.monitoring,grace:s.grace};
  const dueToday=new Set(meals.map(m=>m.id));
  const skippedMeals=plan.filter(m=>!dueToday.has(m.id)).map(({id,name})=>({id,name}));
  return {version:2,revision,demo,name:d.name,timeZone:d.timeZone,day,today,schedule,
    cameras:d.link?.cameras.map(({id,name})=>({id,name}))??[],selectedCamera:d.link?.selected??null,
    headDownRule,meals,...(skippedMeals.length?{skippedMeals}:{}),
    visits:visits.map(({id,start,end,activity,summary})=>({id,start,end,activity,summary}))};
}

function editedSchedule(current,s,now) {
  requireThat(s && typeof s==='object' && !Array.isArray(s),422,'Enter a meal plan.');
  const monitoring=s.monitoring===undefined?current.monitoring:s.monitoring;
  const grace=s.grace===undefined?current.grace:s.grace;
  requireThat([monitoring,grace].every(n=>Number.isInteger(n) && n>0 && n<=1440),
    422,'Enter both periods in whole minutes from 1 to 1440.');
  let next;
  if(s.meals===undefined) {
    // An old, cached two-row editor must never erase a customized plan.
    requireThat(!current.meals,409,'Reload Telltail to edit the current meal plan.');
    next={breakfast:s.breakfast,lunch:s.lunch,monitoring,grace};
  } else {
    requireThat(Array.isArray(s.meals) && s.meals.length>0 && s.meals.length<=1440,422,
      'Use at least one meal and a different minute for each serving.');
    const existing=new Map(mealPlan(current).map(m=>[m.id,m]));
    const meals=s.meals.map(row=>{
      requireThat(typeof row?.name==='string' && row.name.trim() && row.name.length<=32 &&
        !/[\u0000-\u001f\u007f]/.test(row.name),422,'Give each meal a name of up to 32 characters.');
      const {id,start}=row;
      const prior=existing.get(id);
      requireThat(id===undefined || existing.delete(id),422,'Use each existing meal only once.');
      // New or moved windows cannot authorize downloads before this edit.
      const since=prior && prior.start===start?prior.since:now;
      return {id:prior?.id??'meal_'+randomBytes(9).toString('hex'),name:row.name.trim(),start,
        ...(since!==undefined?{since}:{})};
    });
    requireThat(meals.every(m=>Number.isInteger(m.start)),422,'Choose a time for each meal.');
    next={meals:meals.sort((a,b)=>a.start-b.start),monitoring,grace};
  }
  const plan=mealPlan(next);
  for(const [i,{start}] of plan.entries()) {
    requireThat(Number.isInteger(start) && start>=0 && start<1440,422,'Choose a time for each meal.');
    requireThat(start+monitoring<=1440 && start+grace<=1440,422,'End monitoring and the grace period by midnight.');
    requireThat(!i || plan[i-1].start+monitoring<=start,422,'Space meals farther apart or shorten the monitoring period.');
  }
  return next;
}

// Client writes are restricted to configuration. Only the ingestion pipeline
// creates observations, and no client supplied fields are merged into them.
export function change(d,cmd,now=Date.now()) {
  requireThat(cmd && ['camera','preferences'].includes(cmd.action),403,'Diary entries are read-only.');
  if (cmd.action==='camera') {
    const previous=d.link?.selected;
    const oldLink={...d.link};
    chooseCamera(d.link,cmd.device);
    if (cmd.device!==previous) {
      bindLegacyRecords({...d,link:oldLink});
      d.trackingSince=cmd.device?new Date(now).toISOString():null;
      d.watchers=(d.watchers??[]).filter(w=>!isMealID(w.id));
    }
  } else {
    const {name,timeZone,schedule:s} = cmd;
    requireThat(typeof name === 'string' && name.trim().length > 0 && name.length <= 36);
    requireThat(typeof timeZone === 'string' && (timeZone === 'UTC' || Intl.supportedValuesOf('timeZone').includes(timeZone)));
    const next=editedSchedule(drySchedule(d.schedule),s,now);
    const before=new Map(mealPlan(d.schedule).map(m=>[m.id,m.start]));
    const after=new Map(mealPlan(next).map(m=>[m.id,m.start]));
    // Propagate only edits made in the shared form. A grace adjustment
    // must not reset an independently selected source or monitoring time.
    d.watchers=(d.watchers??[]).filter(w=>!isMealID(w.id) || after.has(w.id));
    for(const rule of d.watchers) {
      if(!after.has(rule.id)) continue;
      const patch={};
      if(after.get(rule.id)!==before.get(rule.id)) patch.start=after.get(rule.id);
      for(const k of ['monitoring','grace']) if(next[k]!==d.schedule[k]) patch[k]=next[k];
      if(Object.keys(patch).length) configureWatcher(d,{...rule,...patch},now);
    }
    d.name = name.trim();
    d.timeZone = timeZone;
    d.schedule = next;
  }
}

// This is the complete allowlist for encrypted diary storage. In particular
// never serialize the worker context, model output, or provider credentials.
function diaryFields(d) {
  const {name,timeZone,schedule,trackingSince}=d;
  const link=d.link && {account:d.link.account,selected:d.link.selected,
    cameras:d.link.cameras.map(({id,name})=>({id,name}))};
  const scope=record=>({
    ...(record.source?{source:record.source}:{}),
    ...(record.watchers?{watchers:[...record.watchers]}:{})
  });
  const visits=d.visits.filter(v=>Array.isArray(v.intake)).map(v=>{
    const {id,start,end,activity,summary,intake,headDown}=v;
    return {id,start,end,activity,summary,intake,...scope(v),
      ...(headDown?.length?{headDown:headDown.map(({start,end})=>({start,end}))}:{})};
  });
  const gaps=(d.gaps??[]).map(g=>({id:g.id,start:g.start,end:g.end,...scope(g),
    ...(g.pendingUntil?{pendingUntil:g.pendingUntil}:{})}));
  const reviewed=(d.reviewed??[]).filter(r=>r.expires>Date.now())
    .map(({id,expires})=>({id,expires}));
  return {name,timeZone,schedule:drySchedule(schedule),
    trackingSince,link,visits,gaps,watchers:storedWatchers(d),reviewed};
}

export function accounts(db, vault) {
  db.exec('CREATE TABLE IF NOT EXISTS diaries (owner TEXT PRIMARY KEY, revision INTEGER, body BLOB)');
  return {
    read(owner) {
      const row = db.prepare('SELECT body,revision FROM diaries WHERE owner=?').get(owner);
      if (!row) return {revision:0, diary:blank()};
      return {revision:row.revision, diary:diaryFields(vault.open(row.body,owner+':'+row.revision))};
    },
    save(owner, diary, previous) {
      const next = previous+1;
      const body = vault.seal(diaryFields(diary),owner+':'+next);
      const result = previous === 0 ?
        db.prepare('INSERT OR IGNORE INTO diaries VALUES (?, ?, ?)').run(owner,next,body) :
        db.prepare('UPDATE diaries SET body=?,revision=? WHERE owner=? AND revision=?').run(body,next,owner,previous);
      requireThat(result.changes===1,409,'The diary changed. Refresh before saving.');
      return next;
    }
  };
}
