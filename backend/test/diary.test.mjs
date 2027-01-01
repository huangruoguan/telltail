import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {accounts,blank,change,dryWindowAt,snapshot,instant} from '../diary.mjs';
import {rules} from '../monitoring.mjs';
import {example} from '../sample.mjs';
import {cameraOptions,chooseCamera,motionFor} from '../ring.mjs';
import {vault,sessions} from '../auth.mjs';

const now=Date.parse('2026-12-30T20:00:00Z'),day='2026-12-29';
test('absolute timestamps survive the Pacific date boundary and DST',()=>{
  const zone='America/Los_Angeles';
  const data=snapshot(example(now),1,null,now,true);
  assert.equal(data.day,day);
  assert.deepEqual(data.meals.map(v=>v.ate),[true,true]);
  assert.equal(data.meals[0].opens,'2026-12-29T16:00:00Z');
  assert.deepEqual(data.meals.map(m=>m.id),['breakfast','lunch']);
  assert.deepEqual(data.schedule,{breakfast:480,lunch:780,monitoring:60,grace:60});
  assert.ok(data.meals.every(m=>m.monitoringEnds===m.deadline));
  assert.equal(data.meals[0].deadline,'2026-12-29T17:00:00Z');
  assert.equal(data.meals[1].deadline,'2026-12-29T22:00:00Z');
  assert.equal(instant('2026-03-08',480,zone),Date.parse('2026-03-08T15:00Z'));
  assert.equal(instant('2026-11-01',480,zone),Date.parse('2026-11-01T16:00Z'));
  assert.throws(()=>instant('2026-02-31',480,zone));
});
test('a skipped wall time never opens a window, hides the diary or overlaps the next serving',()=>{
  const d=example(now);
  const meals=[{name:'Early',start:90},{name:'Skipped',start:150},{name:'Later',start:210}];
  const cmd={action:'preferences',timeZone:d.timeZone,name:d.name,schedule:{meals,monitoring:60,grace:60}};
  const before=Date.parse('2026-03-06T10:00Z');
  d.trackingSince=new Date(before).toISOString();
  change(d,cmd,before);
  const view=snapshot(d,1,'2026-03-08',now,false);
  assert.deepEqual(view.meals.map(m=>m.name),['Early','Later']);
  assert.deepEqual(view.skippedMeals,[{id:d.schedule.meals[1].id,name:'Skipped'}]);
  assert.equal(view.schedule[view.skippedMeals[0].id],150);
  assert.equal(snapshot(d,1,'2026-03-09',now,false).meals.length,3);
  assert.throws(()=>instant('2026-03-08',150,d.timeZone),{status:422});
  change(d,{...cmd,schedule:{meals:[meals[0],{name:'Next',start:180}]}},before);
  const [early,next]=snapshot(d,1,'2026-03-08',now,false).meals;
  assert.equal(early.monitoringEnds,next.opens);
  assert.equal(dryWindowAt(d,Date.parse(next.opens)).id,next.id);
});

test('the diary is read-only, including old commands and injected preference fields',()=>{
  const d=example(now), before=structuredClone(d);
  for (const action of ['log','review','serve','remove','recover','replay']) {
    assert.throws(()=>change(d,{action,id:d.visits[0].id,day,minute:480,activity:'EATING_DRY'},now),{status:403});
  }
  assert.deepEqual(d,before);
  change(d,{action:'preferences',timeZone:d.timeZone,name:'Tuanz',schedule:{...d.schedule,video:'hidden'},visits:[]},now);
  assert.deepEqual(d,before);
});

test('monitoring follows local dispensing times across DST and is independent of legacy grace values',()=>{
  const d=blank();
  for(const [date,hour] of [['2026-03-08',15],['2026-11-01',16]]) {
    const opens=Date.parse(date+'T'+hour+':00:00Z');
    assert.equal(dryWindowAt(d,opens-1),undefined);
    assert.equal(dryWindowAt(d,opens).id,'breakfast');
    assert.equal(dryWindowAt(d,opens+3599999).id,'breakfast');
    assert.equal(dryWindowAt(d,opens+3600000),undefined);
  }
  const preferences={action:'preferences',timeZone:'UTC',name:'Tuanz'};
  for(const schedule of [{...d.schedule,grace:0},{breakfast:500,lunch:540},
    {...d.schedule,monitoring:0},{...d.schedule,monitoring:2.5},{...d.schedule,grace:'45'},
    {...d.schedule,monitoring:301},{...d.schedule,grace:661}]) {
    assert.throws(()=>change(d,{...preferences,schedule}),{status:422});
  }
  change(d,{...preferences,schedule:{breakfast:510,lunch:810,dinner:1080}});
  assert.deepEqual(d.schedule,{breakfast:510,lunch:810,monitoring:60,grace:60});
  d.schedule={breakfast:510,lunch:810,dinner:1080,dinnerEnd:1140,grace:120};
  assert.equal(dryWindowAt(d,Date.parse(day+'T08:29Z')),undefined);
  assert.equal(dryWindowAt(d,Date.parse(day+'T08:30Z')).id,'breakfast');
  assert.equal(dryWindowAt(d,Date.parse(day+'T09:30Z')),undefined);
  assert.equal(dryWindowAt(d,Date.parse(day+'T13:30Z')).id,'lunch');
  assert.equal(dryWindowAt(d,Date.parse(day+'T18:10Z')),undefined);
  assert.deepEqual(snapshot(d,0,day,now,false).schedule,{breakfast:510,lunch:810,monitoring:60,grace:120});
});

test('a longer grace period postpones the alert but adds no footage, evidence or gaps',()=>{
  const d=example(now);
  const at=minute=>instant(day,minute,d.timeZone);
  const breakfast=minute=>snapshot(d,1,day,at(minute),true).meals[0];
  change(d,{action:'preferences',name:d.name,timeZone:d.timeZone,
    schedule:{...d.schedule,monitoring:30,grace:90}});
  d.visits[0].intake=[509,510].map(m=>new Date(at(m)).toISOString());
  d.gaps=[{start:new Date(at(510)).toISOString(),end:new Date(at(515)).toISOString()}];
  assert.equal(dryWindowAt(d,at(510)-1).id,'breakfast');
  assert.equal(dryWindowAt(d,at(510)),undefined);
  assert.equal(breakfast(510).monitoringEnded,true);
  assert.equal(breakfast(569).alert,false);
  const missed=breakfast(570);
  assert.equal(missed.ate,false);
  assert.equal(missed.alert,true);
  assert.equal(missed.gap,false);
  assert.equal(Date.parse(missed.monitoringEnds),at(510));
  assert.equal(Date.parse(missed.deadline),at(570));
  const lunch=snapshot(d,1,day,now,true).meals[1];
  assert.equal(Date.parse(lunch.monitoringEnds),at(810));
  assert.equal(Date.parse(lunch.deadline),at(870));
});

test('when grace expires first, later evidence during monitoring clears the alert',()=>{
  const d=example(now);
  const at=m=>instant(day,m,d.timeZone);
  const meal=m=>snapshot(d,1,day,at(m),true).meals[0];
  d.schedule={...d.schedule,monitoring:90,grace:30};
  d.visits=[{id:'late',activity:'EATING_DRY',intake:[],
    headDown:[{start:new Date(at(550)).toISOString(),end:new Date(at(551)).toISOString()}]}];
  assert.equal(meal(509).alert,false);
  assert.equal(meal(510).alert,true);
  assert.equal(meal(510).monitoringEnded,false);
  assert.equal(dryWindowAt(d,at(550)).id,'breakfast');
  assert.equal(meal(551).ate,true);
  assert.equal(meal(551).alert,false);
  assert.equal(meal(570).monitoringEnded,true);
});

test('independent periods survive encrypted storage and a legacy partial schedule update',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const store=accounts(db,vault(randomBytes(32).toString('base64')));
    const d=blank(), preferences={action:'preferences',timeZone:'UTC',name:d.name};
    change(d,{...preferences,schedule:{breakfast:480,lunch:780,monitoring:45,grace:75}});
    store.save('test',d,0);
    const saved=store.read('test').diary;
    assert.deepEqual(saved.schedule,d.schedule);
    change(saved,{...preferences,schedule:{breakfast:490,lunch:790}});
    assert.deepEqual(saved.schedule,{breakfast:490,lunch:790,monitoring:45,grace:75});
  } finally {db.close()}
});
test('a named plan keeps stable IDs in encrypted storage and does not trust client IDs or effective times',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const store=accounts(db,vault(randomBytes(32).toString('base64')));
    const d=example(now);
    const prefs={action:'preferences',timeZone:d.timeZone,name:d.name};
    const schedule={meals:[{name:'  Evening snack  ',start:1095,since:0,camera:'sample-2',activity:'DRINKING'},
      {id:'breakfast',name:'Morning',start:480,since:now}],monitoring:45,grace:75};
    change(d,{...prefs,schedule},now);
    store.save('test',d,0);
    const saved=store.read('test').diary;
    const [morning,snack]=saved.schedule.meals;
    assert.deepEqual(morning,{id:'breakfast',name:'Morning',start:480});
    assert.match(snack.id,/^meal_[a-f0-9]{18}$/);
    assert.deepEqual(snack,{id:snack.id,name:'Evening snack',start:1095,since:now});
    const view=snapshot(saved,1,day,now,false);
    assert.equal(view.meals[0].ate,true);
    assert.equal(view.meals[1].monitored,false);
    assert.equal(view.schedule[snack.id],1095);
    assert.doesNotMatch(JSON.stringify(view),/"since"/);
    assert.ok(!Buffer.from(db.prepare('SELECT body FROM diaries').get().body).includes('Evening snack'));
    change(saved,{...prefs,schedule:{meals:[{...snack,name:'Tea',since:123}]}},now+999);
    assert.deepEqual(saved.schedule.meals,[{...snack,name:'Tea'}]);
    assert.throws(()=>change(saved,{...prefs,schedule:{breakfast:480,lunch:780}}),{status:409});
    assert.equal(saved.schedule.meals[0].name,'Tea');
  } finally {db.close()}
});
test('invalid meal edits leave the plan, camera and diary unchanged',()=>{
  const d=example(now),before=structuredClone(d);
  const a={id:'breakfast',name:'First',start:480},b={id:'lunch',name:'Next',start:540};
  for(const meals of [[],null,{},[null],[a,a],[{...a,id:'water-visit'}],[{...a,id:'meal_deadbeefcafebeefff'}],
    [{...a,name:' '}],[{...a,name:'x'.repeat(33)}],[{...a,name:'a\nb'}],[{...a,start:480.5}],
    [{...a,start:'480'}],[{...a,start:-1}],[{...a,start:1381}],[a,{...b,start:539}],[a,{...b,start:480}]]) {
    assert.throws(()=>change(d,{action:'preferences',name:d.name,timeZone:d.timeZone,schedule:{meals}},now),{status:422});
    assert.deepEqual(d,before);
  }
  change(d,{action:'preferences',name:d.name,timeZone:d.timeZone,schedule:{meals:[b,{name:'Late',start:1380},a]}},now);
  assert.deepEqual(d.schedule.meals.map(m=>m.start),[480,540,1380]);
});
test('the direct eating rule needs two intake times for the correct station and window',()=>{
  const d=example(now);
  const at=m=>instant(day,m,d.timeZone);
  const breakfast=minute=>snapshot(d,1,day,at(minute),true).meals[0];
  const v=d.visits[0];
  assert.equal(breakfast(479).started,false);
  assert.equal(breakfast(481).ate,false);
  assert.equal(breakfast(482).ate,true);
  v.intake=[479,481,541].map(m=>new Date(at(m)).toISOString());
  assert.equal(breakfast(542).ate,false);
  v.intake=[481,540].map(m=>new Date(at(m)).toISOString());
  assert.equal(breakfast(540).ate,false);
  v.intake=[481,482].map(m=>new Date(at(m)).toISOString());
  for(const activity of ['DRINKING','EATING_WET','INVESTIGATING','SNIFFING','WAITING_FOR_FOOD','LICKING_EMPTY_BOWL']) {
    v.activity=activity;
    assert.equal(breakfast(540).ate,false);
  }
});
test('a revised plan uses only same-camera meal records, including removed meal IDs and overlapping gaps',()=>{
  const d=example(now);
  const source=rules(d)[0].source;
  const [visit]=d.visits;
  const old='meal_1234567890abcdef12';
  const at=m=>new Date(instant(day,m,d.timeZone)).toISOString();
  const edited=instant(day,485,d.timeZone);
  d.trackingSince=at(485); // Also covers the old, global edit cutoff.
  d.visits=[{...visit,id:'wrong device',source:'different',watchers:['breakfast']},
    {...visit,id:'unrelated',source,watchers:['private-rule']}];
  d.gaps=[{start:at(481),end:at(482),source:'different',watchers:[old]},
    {start:at(481),end:at(482),source,watchers:['private-rule']}];
  const prefs={action:'preferences',name:d.name,timeZone:d.timeZone};
  change(d,{...prefs,schedule:{meals:[{name:'First',start:480}],monitoring:2}},edited);
  const meal=()=>snapshot(d,1,day,edited,false).meals[0];
  assert.equal(meal().ate,false);
  assert.equal(meal().gap,false);
  d.gaps.push({start:at(481),end:at(482),source,watchers:[old],pendingUntil:edited+1000});
  assert.equal(meal().pending,true);
  delete d.gaps.at(-1).pendingUntil;
  assert.equal(meal().gap,true);
  d.visits.push({...visit,id:'earlier plan',source,watchers:[old]});
  assert.deepEqual(meal().matches,['earlier plan']);
  assert.equal(meal().basis,'bites');
  assert.equal(meal().ate,true);
  assert.equal(meal().alert,false);
  // A single qualifying second inside the new window is insufficient.
  d.visits.at(-1).intake=[at(479),at(480),at(482)];
  assert.equal(meal().ate,false);
});
test('monitoring failures are separate from the binary result and alerts wait for deadlines',()=>{
  const d=example(now);
  const missed='2026-12-28';
  const lunch=minute=>snapshot(d,1,missed,instant(missed,minute,d.timeZone),true).meals[1];
  assert.equal(lunch(839).alert,false);
  assert.equal(lunch(840).alert,true);
  assert.equal(lunch(840).ate,false);
  assert.equal(lunch(840).gap,false);
  const good=snapshot(d,1,day,now,true).meals;
  assert.ok(good.every(m=>m.ate && !m.alert));
  const lost=snapshot(d,1,'2026-12-27',now,true).meals[1];
  assert.equal(lost.gap,true);
  assert.equal(lost.ate,false);
  assert.equal(lost.alert,false);
  assert.ok(snapshot(blank(),1,day,now,false).meals.every(m=>!m.monitored && !m.alert));
});
test('rejects unknown and cross-account device IDs, accepts only the selected source',()=>{
  const link=example(now).link;
  const key='sample-webhook-key';
  const deliver=(account,source,type='motion_detected')=>{
    const raw=Buffer.from(JSON.stringify({meta:{account_id:account,request_id:'r'},data:{id:'e',type,attributes:{timestamp:now,source}}}));
    return motionFor(link,raw,'sha256='+createHmac('sha256',key).update(raw).digest('hex'),key);
  };
  assert.deepEqual(cameraOptions({data:link.cameras.map(c=>({type:'devices',id:c.id,attributes:c}))},
    new Set(['sample-1'])),[link.cameras[0]]);
  assert.throws(()=>chooseCamera(link,'stranger'));
  assert.throws(()=>motionFor(link,Buffer.from('{}'),'bad signature',key));
  assert.equal(deliver('different','sample-1'),null);
  assert.equal(deliver(link.account,'sample-1','button_press'),null);
  assert.equal(deliver(link.account,'sample-1').eventID,'e');
  assert.equal(deliver(link.account,'sample-2'),null);
  assert.equal(deliver(link.account,'sample-3'),null);
  chooseCamera(link,'sample-2');
  assert.equal(deliver(link.account,'sample-1'),null);
  assert.equal(deliver(link.account,'sample-2').deviceID,'sample-2');
  chooseCamera(link,null);
  assert.equal(deliver(link.account,'sample-2'),null);
});
test('the database isolates encrypted accounts, detects tampering and rejects stale writes',()=>{
  const db=new DatabaseSync(':memory:');
  const key=vault(randomBytes(32).toString('base64'));
  const store=accounts(db,key);
  const a=key.account('a'),b=key.account('b');
  const d=example(now);
  d.media=Buffer.from('media');
  d.link.token='ring-secret';
  d.visits[0].file_id='file-test';
  d.visits[0].url='https://example.com';
  d.replays=['raw'];
  store.save(a,d,0);
  const saved=store.read(a).diary;
  for(const field of ['media','replays','token','file_id','url']) assert.ok(!JSON.stringify(saved).includes('"'+field+'"'));
  assert.ok(!JSON.stringify(snapshot(saved,1,day,now,true)).includes('intake'));
  assert.equal(store.read(a).diary.name,'Tuanz');
  assert.equal(store.read(b).diary.visits.length,0);
  assert.throws(()=>store.save(a,blank(),0),{status:409});
  const record=db.prepare('SELECT * FROM diaries').get();
  assert.ok(!Buffer.from(record.body).includes('Tuanz'));
  assert.throws(()=>key.open(record.body,b+':1'));
  record.body[28]^=1;
  assert.throws(()=>key.open(record.body,a+':1'));
  const logins=sessions(db);
  const sid=logins.create(a,now);
  assert.equal(logins.get(sid,now),a);
  assert.equal(logins.get(sid,now+12*3600000),a);
  assert.equal(logins.get(sid,now+12*3600000+7*86400000),undefined);
  db.close();
});
