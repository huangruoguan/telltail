import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {vault} from '../auth.mjs';
import {blank,snapshot,accounts,change} from '../diary.mjs';
import {watcher,occurrence,evaluate} from '../watchers.mjs';
import {configureWatcher,removeWatcher,rules,checkWatchers,watcherNotices} from '../monitoring.mjs';
import {processMotion} from '../motion.mjs';

const day='2025-12-30', eight=Date.parse(day+'T16:00:00Z'), hour=3600000;
const iso=t=>new Date(t).toISOString();
const kitchen='ava1.ring.device.KITCHEN', side='ava1.ring.device.SIDE';
const diary=()=>({...blank(),link:{account:'pilot',selected:kitchen,cameras:[{id:kitchen},{id:side}]},
  trackingSince:iso(eight-hour)});
const dry={id:'breakfast',camera:kitchen,activity:'EATING_DRY',start:480,monitoring:60,grace:60,trigger:'missing'};
const drink={...dry,id:'water-visit',activity:'DRINKING',trigger:'happened'};
const water={from:2,to:6,activity:'DRINKING',station:'water',clearIntake:false,intakeSeconds:[],summary:'She drank water.'};
const food={...water,activity:'EATING_DRY',station:'dispenser',clearIntake:true,intakeSeconds:[2,4],summary:'She ate dry food.'};
const configure=(d,rule)=>configureWatcher(d,rule,eight-hour);
const types=(d,t=eight+hour)=>watcherNotices(d,day,t).map(n=>[n.watcher,n.type]);
const breakfast=(d,t=eight+hour)=>snapshot(d,1,day,t,false).meals[0];
const event=(camera=kitchen,t=eight+30000,account='pilot')=>{
  const key='fixture';
  const raw=Buffer.from(JSON.stringify({meta:{account_id:account,request_id:randomUUID()},
    data:{type:'motion_detected',id:randomUUID(),attributes:{source:camera,timestamp:t}}}));
  return {key,raw,signature:createHmac('sha256',key).update(raw).digest('hex')};
};
const recording=(...visits)=>async({at},durationMs)=>({start:at,durationMs,
  output:{visits,inspected:new Set(Array.from({length:Math.ceil(durationMs/1000)},(_,i)=>i))}});
const failure=async()=>{throw Error('private recording data')};
const memory=t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const store=accounts(db,vault(randomBytes(32).toString('base64')));
  const read=()=>store.read('owner');
  const save=({diary,revision})=>store.save('owner',diary,revision);
  const run=(delivery,reader)=>processMotion(read().diary,delivery,30000,reader,read,save);
  return {read,save,run};
};

test('a skipped check protects the meal verdict without hiding a real or unexplained failure',()=>{
  const d=diary();
  const range={start:iso(eight+60000),end:iso(eight+hour)};
  d.gaps=['burst','daily','budget','paused'].map(code=>({...range,code}));
  const skipped=breakfast(d);
  assert.equal(skipped.monitored,true);
  assert.equal(skipped.gap,true);
  assert.equal(skipped.checkFailed,false);
  assert.equal(skipped.alert,false);
  for(const code of ['api','rateLimit','quota',undefined]) {
    d.gaps.unshift({...range,code});
    assert.equal(breakfast(d).checkFailed,true);
    assert.equal(breakfast(d).alert,false);
    d.gaps.shift();
  }
  d.gaps=[];
  assert.equal(breakfast(d).alert,true);
});

test('a generic watcher works with timed, non-meal observations on either trigger',()=>{
  const r=watcher({...dry,id:'garden',activity:'RABBIT_EATING',trigger:'happened'});
  const w=occurrence(r,day,'America/Los_Angeles');
  const seen={id:'rabbit',activity:r.activity,start:iso(eight+1)};
  const records={visits:[seen,{...seen,id:'end',start:iso(eight+hour)}],gaps:[]};
  assert.deepEqual(evaluate(w,records,eight).notices,[]);
  const result=evaluate(w,records,eight+hour);
  assert.deepEqual(result.matches,['rabbit']);
  assert.equal(result.notices[0].type,'happened');
  assert.deepEqual(evaluate({...w,trigger:'missing'},records,eight+hour).notices,[]);
  assert.deepEqual(evaluate(w,{visits:[],gaps:[]},eight+hour).notices,[]);
});

test('no motion still evaluates both dry deadlines once per occurrence, without GPT',()=>{
  const d=diary();
  assert.deepEqual(rules(d).map(w=>w.id),['breakfast','lunch']);
  assert.deepEqual(types(d,eight+hour-1),[]);
  assert.deepEqual(types(d),[['breakfast','missing']]);
  assert.deepEqual(types(d,eight+6*hour),[['breakfast','missing'],['lunch','missing']]);
  const key=t=>watcherNotices(d,day,t)[0].id;
  assert.equal(key(eight+hour),key(eight+2*hour));
  assert.notEqual(key(eight+hour),watcherNotices(d,'2025-12-31',eight+25*hour)[0].id);
  assert.deepEqual(d.visits,[]);
  assert.deepEqual(types(blank()),[]);
  d.trackingSince=iso(eight+1);
  assert.deepEqual(types(d),[]);
});

test('one review feeds compatible rules, with distinct immediate and missing results',async()=>{
  const d=diary();
  configure(d,drink);
  const delivery=event();
  let reads=0;
  const read=async(...args)=>{reads++;return recording(water)(...args)};
  const {notices}=await processMotion(d,delivery,30000,read);
  assert.deepEqual(notices,watcherNotices(d,day,eight+60000));
  assert.equal(notices[0].visitID,d.visits[0].id);
  assert.deepEqual(types(d),[['breakfast','missing'],['water-visit','happened']]);
  assert.equal((await processMotion(d,delivery,30000,read)).result,'duplicate');
  assert.equal(reads,1);
  assert.equal(d.visits.length,1);
  assert.equal(breakfast(d).ate,false);
  assert.equal((await processMotion(d,event(),30000,recording(food))).notices,undefined);
  assert.deepEqual(types(d),[['water-visit','happened']]);
  assert.equal(breakfast(d).ate,true);
});

test('independent camera, monitoring length and grace survive encrypted storage',async t=>{
  const {save,read,run}=memory(t),d=diary();
  configure(d,{...drink,camera:side,monitoring:10,grace:20,trigger:'missing',secret:'discard-me'});
  save({diary:d,revision:0});
  const saved=read().diary;
  assert.doesNotMatch(JSON.stringify(saved),/discard-me/);
  assert.deepEqual(types(saved,eight+1199999),[]);
  assert.deepEqual(types(saved,eight+1200000),[['water-visit','missing']]);
  let calls=0;
  const readWater=async(...args)=>{calls++;return recording(water)(...args)};
  for(const e of [event(side,eight-1),event(side,eight+600000),event(side,eight,'foreign'),event('other')])
    assert.equal((await run(e,readWater)).result,'ignored');
  assert.equal(calls,0);
  await run(event(),readWater);
  assert.deepEqual(types(read().diary,eight+1200000),[['water-visit','missing']]);
  await run(event(side),readWater);
  const updated=read().diary;
  assert.deepEqual(types(updated,eight+1200000),[]);
  assert.equal(updated.visits.length,2);
  const view=snapshot(updated,1,day,eight+hour,false);
  assert.equal(view.visits.length,1);
  assert.doesNotMatch(JSON.stringify(view),/water-visit|source|watchers|reviewed/);
  assert.equal(calls,2);
});

test('a shared review respects each end time, including evidence outside the shorter window',async()=>{
  const d=diary();
  configure(d,{...dry,monitoring:10,grace:15});
  configure(d,{...drink,monitoring:25,grace:5});
  let length;
  const read=async(...args)=>{length=args[1];return recording(food)(...args)};
  await processMotion(d,event(kitchen,eight+599000),30000,read);
  assert.equal(length,30000);
  assert.equal(breakfast(d).ate,false);
  assert.equal(breakfast(d).alert,true);
  assert.equal(snapshot(d,1,day,eight+hour,false).visits.length,0);
  assert.equal(checkWatchers(d,day,eight+hour)[1].monitoring,60);
  removeWatcher(d,'water-visit');
  assert.equal((await processMotion(d,event(kitchen,eight+600000),30000,read)).result,'ignored');
});

test('a failed review interrupts only the affected source and a retry resolves it',async()=>{
  const d=diary();
  configure(d,{...drink,camera:side,trigger:'missing'});
  const delivery=event();
  await processMotion(d,delivery,30000,failure);
  assert.deepEqual(types(d),[['breakfast','interrupted'],['water-visit','missing']]);
  assert.equal(breakfast(d).alert,false);
  assert.equal(breakfast(d).gap,true);
  assert.doesNotMatch(JSON.stringify(d),/private recording data/);
  await processMotion(d,delivery,30000,recording());
  assert.equal(breakfast(d).gap,false);
  assert.equal(breakfast(d).alert,true);
  await processMotion(d,event(),30000,failure);
  await processMotion(d,event(),30000,recording(food));
  assert.equal(breakfast(d).ate,true);
  assert.equal(breakfast(d).alert,false);
  assert.deepEqual(types(d),[['water-visit','missing']]);
});

test('pending work delays a negative decision, expired work is an interruption, late success wins',async t=>{
  const {save,read,run}=memory(t);
  save({diary:diary(),revision:0});
  const delivery=event();
  const job=Promise.withResolvers();
  const inFlight=run(delivery,()=>job.promise);
  const waiting=read().diary;
  assert.equal(breakfast(waiting).pending,true);
  assert.deepEqual(types(waiting),[]);
  assert.equal((await run(delivery,failure)).result,'duplicate');
  const lost=checkWatchers(waiting,day,waiting.gaps[0].pendingUntil)[0];
  assert.equal(lost.notices[0].type,'interrupted');
  job.resolve(await recording(food)({at:eight+30000},30000));
  await inFlight;
  assert.equal(breakfast(read().diary).ate,true);
  assert.deepEqual(types(read().diary),[]);
});

test('sparse empty reviews and subsecond failures cannot create missed-meal warnings',async t=>{
  const {save,read,run}=memory(t);
  save({diary:diary(),revision:0});
  const delivery=event();
  const sparse=async({at},durationMs)=>({start:at,durationMs,output:{visits:[],inspected:new Set([3])}});
  assert.equal((await run(delivery,sparse)).result,'interrupted');
  assert.deepEqual(types(read().diary),[['breakfast','interrupted']]);
  await run(delivery,recording());
  assert.deepEqual(types(read().diary),[['breakfast','missing']]);
  assert.equal((await run(delivery,failure)).result,'duplicate');
  const d=diary();
  await processMotion(d,event(kitchen,eight+50),250,failure);
  assert.deepEqual(types(d),[['breakfast','interrupted']]);
});

test('removing access while a clip is being read cannot save a visit or trigger an alert',async()=>{
  const d=diary();
  configure(d,{...drink,camera:side});
  const result=await processMotion(d,event(side),30000,async(...args)=>{
    d.link.cameras=d.link.cameras.filter(c=>c.id!==side);
    assert.equal(args[2](),false);
    return recording(water)(...args);
  });
  assert.equal(result.result,'ignored');
  assert.deepEqual(d.visits,[]);
  assert.deepEqual(d.gaps,[]);
  assert.deepEqual(types(d),[['breakfast','missing']]);
});

test('unknown cameras, unsupported activities and malformed watcher settings fail closed',()=>{
  const d=diary();
  for(const patch of [{camera:'unknown'},{id:'bad id'},{trigger:'maybe'},{activity:'RABBIT_EATING'},
    {start:-1},{grace:0},{grace:961},{monitoring:0.5},{id:'lunch'},{camera:''}])
    assert.throws(()=>configure(d,{...drink,...patch}));
  assert.throws(()=>change(d,{action:'watcher',...drink}),{status:403});
  assert.deepEqual(d.watchers,[]);
});

test('changing grace through the PWA preserves an independent camera and monitoring interval',async()=>{
  const d=diary();
  configure(d,{...dry,camera:side,monitoring:20,grace:40});
  change(d,{action:'preferences',name:d.name,timeZone:d.timeZone,
    schedule:{...d.schedule,grace:45}},eight+30000);
  const w=rules(d)[0];
  assert.deepEqual([w.camera,w.monitoring,w.grace,w.since],[side,20,45,eight-hour]);
  assert.equal((await processMotion(d,event(),30000,recording(food))).result,'ignored');
  await processMotion(d,event(side),30000,recording(food));
  assert.equal(breakfast(d).ate,true);
  change(d,{action:'camera',device:null},eight+60000);
  assert.equal(breakfast(d).ate,false);
  assert.deepEqual(types(d),[]);
});

test('a sparse review after an early deadline cannot poison the earlier decision',async()=>{
  const d=diary();
  configure(d,{...dry,grace:1});
  await processMotion(d,event(kitchen,eight+50000),20000,async({at},durationMs)=>({
    start:at,durationMs,output:{visits:[],inspected:new Set([0,1,2,3,4,5,6,7,8,9])}
  }));
  assert.deepEqual(types(d,eight+70000),[['breakfast','missing']]);
  assert.equal(d.gaps[0].start,iso(eight+60000));
});

test('a cancelled shared review leaves a coverage gap for the surviving watcher',async()=>{
  const d=diary();
  configure(d,drink);
  const result=await processMotion(d,event(),30000,async(...args)=>{
    removeWatcher(d,drink.id);
    assert.equal(args[2](),false);
    return recording(food)(...args);
  });
  assert.equal(result.result,'ignored');
  assert.deepEqual(types(d),[['breakfast','interrupted']]);
  assert.equal(breakfast(d).alert,false);
});

test('late results only clear a missing alert if the evidence is inside monitoring',async()=>{
  const d=diary();
  configure(d,{...dry,grace:15,monitoring:25});
  const deadline=eight+15*60000;
  assert.deepEqual(types(d,deadline),[['breakfast','missing']]);
  assert.equal((await processMotion(d,event(kitchen,eight+25*60000),30000,recording(food))).result,'ignored');
  assert.deepEqual(types(d),[['breakfast','missing']]);
  await processMotion(d,event(kitchen,deadline+60000),30000,recording(food));
  assert.deepEqual(types(d,deadline),[['breakfast','missing']]);
  assert.deepEqual(types(d,deadline+90000),[]);
});
