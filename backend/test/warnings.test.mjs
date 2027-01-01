import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hash} from '../auth.mjs';
import {defaultLimits} from '../budget.mjs';
import {diaryFull,diaryPage,overviewWarnings} from '../warnings.mjs';

const now=Date.parse('2027-01-01T05:12:00Z'),day='2026-12-31';
function fixture() {
  const context={now,page:{gaps:[],visits:[]},checks:[],ledger:{charges:[{at:now-3000}],since:now-60000},
    save:page=>{context.page=structuredClone(page)}};
  const initial={access:'owner',day,today:day,meals:[],revision:7,selectedCamera:'selected',
    analysis:{limits:defaultLimits}};
  const show=(id,changes={})=>{
    const view=structuredClone({...initial,...changes});
    overviewWarnings(view,context,id);
    return view;
  };
  return {context,initial,show};
}

test('a grouped amber dismissal stores only opaque visibility flags, without a card history',()=>{
  const {show,initial,context}=fixture();
  initial.skippedMeals=[{id:'breakfast',name:'Breakfast'}];
  Object.assign(initial.analysis,{reason:'privacy',weekWarning:true,warning:true,blocked:'burst'});
  const id=show().overview.actions.system;
  const result=show(id);
  assert.deepEqual(result.overview.actions,{});
  assert.deepEqual(result.overview.hidden,['clock','pause','burst','week','month']);
  assert.deepEqual(result.analysis,initial.analysis);
  const flags=context.page.dismissals;
  assert.equal(new Set(flags).size,5);
  assert.ok(flags.every(flag=>typeof flag==='string' && /^[a-zA-Z0-9_-]{43}$/.test(flag)));
  assert.ok(!flags.includes(id));
  assert.deepEqual(show().overview,result.overview);
  const member=show(undefined,{access:'member',analysis:{}});
  assert.deepEqual(member.overview,{hidden:['clock']});
  assert.equal(member.analysis.dismissedWarnings,undefined);
  assert.throws(()=>show(id,{access:'member'}),{status:403});
  const old=show(undefined,{today:'2027-01-01',skippedMeals:[],analysis:{}});
  assert.deepEqual(old.analysis,{});
  assert.equal(old.overview,undefined);
  // A later incident can share the same error code.
  context.ledger.since=now;
  assert.ok(show().overview.actions.system);
  assert.deepEqual(show().analysis,initial.analysis);
});

test('legacy dismissals still hide the same warning without copying its description or time',()=>{
  const {show,initial,context}=fixture();
  const opens='2027-01-01T04:00:00Z',key='meal:meal_1';
  initial.meals=[{id:'meal_1',name:'Snack',opens,gap:true,checkFailed:true}];
  context.checks=[{meal:'meal_1',id:'a',code:'motionMissing'},{meal:'meal_1',id:'b',code:'download'}];
  const id=hash(JSON.stringify([day,key,[opens,[['a','motionMissing'],['b','download']]]]));
  const legacy={...context.page,dismissals:[{id,kind:'checks',name:'Snack',count:2,at:new Date(now).toISOString()}]};
  context.page=diaryPage(legacy);
  assert.deepEqual(context.page.dismissals,[id]);
  assert.equal(legacy.dismissals[0].count,2);
  assert.deepEqual(show().overview,{hidden:[key],actions:{}});
  assert.deepEqual(show(undefined,{access:'member',analysis:{}}).overview,{hidden:[key]});
  assert.deepEqual(show().analysis,initial.analysis);
  context.checks.push({meal:'meal_1',id:'c',code:'download'});
  assert.ok(show().overview.actions[key]);
});

test('a stale group cannot dismiss another condition, even if both use the same Overview card',()=>{
  const {show,initial,context}=fixture();
  initial.selectedCamera=null;
  const camera=show().overview.actions.system;
  initial.analysis.blocked='budget';
  assert.throws(()=>show(camera),{status:409});
  assert.equal(context.page.dismissals,undefined);
  const result=show(show().overview.actions.system);
  assert.deepEqual(result.overview.hidden,['budget','camera']);
  assert.equal(result.analysis.blocked,'budget');
  initial.analysis.blocked='daily';
  const changed=show();
  assert.deepEqual(changed.overview.hidden,['camera']);
  assert.ok(changed.overview.actions.system);
});

test('an additional failed recording is visible without changing the earlier dismissal or any check',()=>{
  const {show,initial,context}=fixture();
  initial.meals=[{id:'meal_1',name:'Snack',opens:'2027-01-01T04:00:00Z',gap:true,checkFailed:true}];
  context.checks=[{meal:'meal_1',id:'first',code:'download'}];
  const id=show().overview.actions['meal:meal_1'];
  const result=show(id);
  assert.deepEqual(result.overview.hidden,['meal:meal_1']);
  context.checks.push({meal:'meal_1',id:'skip',code:'daily'});
  assert.deepEqual(show().overview.hidden,['meal:meal_1']);
  context.checks.push({meal:'meal_1',id:'later',code:'download'});
  const updated=show();
  assert.ok(updated.overview.actions['meal:meal_1']);
  assert.notEqual(updated.overview.actions['meal:meal_1'],id);
  assert.deepEqual(updated.analysis,result.analysis);
  assert.equal(context.checks.length,3);
});

test('full visibility storage preserves existing flags, evidence space and the new warning',()=>{
  const {show,initial,context}=fixture();
  initial.analysis.reason='interrupted';
  const flags=Array.from({length:347},(_,i)=>hash(String(i)));
  context.page.dismissals=flags;
  context.page.visits.push({summary:'a'.repeat(329000)});
  assert.equal(diaryFull(context.page),false);
  const id=show().overview.actions.system;
  assert.throws(()=>show(id),{status:409});
  assert.equal(context.page.dismissals,flags);
  assert.equal(show().overview.actions.system,id);
  context.page.visits.push({summary:'b'.repeat(1024)});
  assert.equal(diaryFull(context.page),true);
});
