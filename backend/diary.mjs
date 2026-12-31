import {chooseCamera} from './ring.mjs';
import {headDownRule} from './feeding.mjs';
import {requireThat} from './auth.mjs';
import {iso,localDay,checkDay} from './time.mjs';
import {inWindow} from './watchers.mjs';
import {bindLegacyRecords,checkWatchers,configureWatcher,defaultSchedule,drySchedule,meals,storedWatchers,windows} from './monitoring.mjs';

export {instant,localDay,iso,previousDay} from './time.mjs';

export function blank() {
  return {name:'My cat',timeZone:'America/Los_Angeles',schedule:{...defaultSchedule},watchers:[],visits:[],gaps:[]};
}

// Compatibility adapter for the offline calibration tool and v2 diary.
export function dryWindowAt(d,at) {
  return windows(d,localDay(at,d.timeZone)).find(w=>meals.includes(w.id) && inWindow(w,at));
}

function checks(d,day,now) {
  return checkWatchers(d,day,now).filter(w=>meals.includes(w.id)).map(w=>({
    id:w.id,food:w.activity,opens:iso(w.opens),monitoringEnds:iso(w.monitoringEnds),deadline:iso(w.deadline),
    ate:w.matched,basis:w.basis,started:w.started,due:w.due,matches:w.matches,monitored:w.monitored,
    gap:w.gap,pending:w.pending,monitoringEnded:w.monitoringEnded,
    alert:w.notices.some(n=>n.type==='missing')
  }));
}

export function snapshot(d,revision,day,now,demo) {
  const today=localDay(now,d.timeZone);
  const visits=d.visits.filter(v=>!v.watchers || v.watchers.some(id=>meals.includes(id)))
    .sort((a,b)=>Date.parse(b.start)-Date.parse(a.start));
  day ||= demo && visits.length ? localDay(Date.parse(visits[0].start),d.timeZone) : today;
  checkDay(day);
  requireThat(day<=today);
  return {version:2,revision,demo,name:d.name,timeZone:d.timeZone,day,today,schedule:drySchedule(d.schedule),
    cameras:d.link?.cameras.map(({id,name})=>({id,name}))??[],selectedCamera:d.link?.selected??null,
    headDownRule,meals:checks(d,day,now),visits:visits.map(({id,start,end,activity,summary})=>({id,start,end,activity,summary}))};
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
      d.watchers=(d.watchers??[]).filter(w=>!meals.includes(w.id));
    }
  } else {
    const {name,timeZone,schedule:s} = cmd;
    requireThat(typeof name === 'string' && name.trim().length > 0 && name.length <= 36);
    requireThat(typeof timeZone === 'string' && (timeZone === 'UTC' || Intl.supportedValuesOf('timeZone').includes(timeZone)));
    requireThat(s && ['breakfast','lunch'].every(k=>Number.isInteger(s[k]) && s[k]>=0 && s[k]<1440));
    // Older clients edit just the two dispensing times.
    const next=drySchedule({...d.schedule,...s});
    requireThat([next.monitoring,next.grace].every(n=>Number.isInteger(n) && n>0),
      422,'Enter both periods in whole minutes greater than zero.');
    requireThat(next.breakfast+next.monitoring<=next.lunch && next.lunch+next.monitoring<=1440,
      422,'End breakfast monitoring by lunch and lunch monitoring by midnight.');
    requireThat(next.lunch+next.grace<=1440,422,'Set the lunch deadline for midnight or earlier.');
    // Propagate only edits made in the shared form. A grace adjustment
    // must not reset an independently selected source or monitoring time.
    for(const rule of d.watchers??[]) {
      if(!meals.includes(rule.id)) continue;
      const patch={};
      if(next[rule.id]!==d.schedule[rule.id]) patch.start=next[rule.id];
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
