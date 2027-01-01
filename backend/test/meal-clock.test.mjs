import {test} from 'node:test';
import assert from 'node:assert/strict';
import {blank,change} from '../diary.mjs';
import {mealClock,pruneChecks,skipPastDeadlines} from '../meal-clock.mjs';
import {stagingHandler} from '../../aws/staging.mjs';

const minute=60000,day=1440*minute;
const eight=Date.parse('2027-01-01T16:00:00Z');
function setup() {
  const diary={...blank(),link:{account:'a',cameras:[{id:'food'}],selected:'food'},
    trackingSince:new Date(eight-day).toISOString()};
  const watch={mode:'auto',camera:'session',since:eight-day};
  const prefs={devices:[{recipient:'owner',since:eight-day}],missedMeals:{owner:true},checks:{}};
  const plan=at=>mealClock(diary,watch,prefs,at);
  const opened=at=>{
    const [{w,record,key,cutoff}]=plan(at).due;
    return prefs.checks[key]={...record,online:true,deadline:w.deadline,cutoff};
  };
  return {diary,watch,prefs,plan,opened};
}

test('clock is idle without consent, automatic monitoring, or a selected camera',()=>{
  for(const disable of [s=>s.prefs.devices=[],s=>s.watch.mode='off',s=>s.diary.link.selected=null,
    s=>s.prefs.householdAlerts=false,s=>s.prefs.missedMeals.owner=false]) {
    const s=setup();
    disable(s);
    assert.deepEqual(s.plan(eight),{nextCheckAt:0,due:[]});
  }
  const s=setup();
  s.prefs.devices[0].since=eight+1;
  assert.equal(s.plan(eight+minute).nextCheckAt,eight+300*minute);
});

test('idle ticks never take the lease, open secrets, or use a public endpoint',async()=>{
  const calls=[];
  let hint;
  const handle=stagingHandler({origin:'https://example.com',clock:()=>eight,
    store:{read:key=>{calls.push(key);return hint},claim(){calls.push('lease')}},
    configuration(){calls.push('secrets')},enqueue(){calls.push('job')},push:{}});
  for(const value of [undefined,0,eight+1,'invalid']) {
    hint=value===undefined?undefined:Buffer.from(String(value));
    assert.equal((await handle({mealClock:'v1'})).statusCode,204);
  }
  const rc={domainName:'example.com',http:{method:'POST'}};
  assert.equal((await handle({mealClock:'v1',body:'{}'})).statusCode,403);
  assert.equal((await handle({requestContext:rc,rawPath:'/mealClock',version:'2.0',
    headers:{host:'example.com'},body:'{"mealClock":"v1"}'})).statusCode,404);
  assert.deepEqual(calls,Array(4).fill('NOTIFY#NEXT'));
});

test('a save moves the next check both earlier and later, and clears obsolete work',()=>{
  for(const offset of [-60,60]) {
    const {diary,plan}=setup();
    const before=eight-70*minute;
    assert.equal(plan(before).nextCheckAt,eight);
    change(diary,{action:'preferences',name:'Cat',timeZone:diary.timeZone,schedule:{
      meals:[{id:'breakfast',name:'Snack',start:480+offset}]}},before);
    assert.equal(plan(before).nextCheckAt,eight+offset*minute);
    assert.equal(plan(eight+offset*minute).due[0].step,'open');
  }
  const {diary,plan,prefs,opened}=setup();
  const first=opened(eight);
  diary.schedule.grace=20;
  assert.equal(plan(eight+minute).nextCheckAt,eight+22*minute);
  skipPastDeadlines(prefs,diary,eight+21*minute);
  assert.equal(plan(eight+23*minute).nextCheckAt,eight+300*minute);
  prefs.checks['2027-01-01/breakfast']={...first,sent:true};
  diary.schedule.breakfast=600;
  assert.equal(plan(eight+120*minute).nextCheckAt,eight+300*minute);
  pruneChecks(prefs,diary,eight+2*day);
  assert.deepEqual(prefs.checks,{});
});

test('late grace checks coverage after monitoring, then waits for the real deadline',()=>{
  const {diary,plan,opened}=setup();
  diary.schedule.grace=90;
  const record=opened(eight);
  assert.equal(plan(eight).nextCheckAt,eight+62*minute);
  record.verified=eight+60*minute;
  assert.equal(plan(eight+63*minute).nextCheckAt,eight+90*minute);
  assert.equal(plan(eight+90*minute).due[0].step,'deliver');
});

test('midnight, simultaneous work and DST use the household calendar',()=>{
  const {diary,plan,opened,prefs}=setup();
  diary.schedule={breakfast:0,lunch:1380,monitoring:60,grace:60};
  const last=eight+900*minute;
  opened(last);
  const night=plan(last+62*minute).due;
  assert.deepEqual(night.map(t=>t.key),['2027-01-01/lunch','2027-01-02/breakfast']);
  diary.schedule={meals:[{id:'breakfast',name:'Breakfast',start:150}],monitoring:45,grace:60};
  prefs.checks={};
  assert.equal(plan(Date.parse('2027-03-14T08:00:00Z')).nextCheckAt,Date.parse('2027-03-15T09:30:00Z'));
  diary.schedule.meals[0].start=90;
  const fall=Date.parse('2027-11-07T08:30:00Z');
  assert.equal(plan(fall-minute).nextCheckAt,fall);
  opened(fall);
  assert.ok(plan(fall+60*minute).due.every(t=>t.step!=='open'));
});
