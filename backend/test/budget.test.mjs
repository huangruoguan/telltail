import {test} from 'node:test';
import assert from 'node:assert/strict';
import {balance,reserveAttempt,estimate,reserve,ceiling,warning} from '../budget.mjs';
import {analysisJobs} from '../analysis-jobs.mjs';
import {hash} from '../auth.mjs';
import {blank} from '../diary.mjs';
import {jobID} from '../../aws/analysis.mjs';

const now=Date.parse('2027-01-28T23:59:00-08:00');
test('rolling limit holds the last dollar, includes pending spend and does not reset on a renewal date',()=>{
  const state={charges:[{at:now,cost:warning-1}]};
  assert.equal(balance(state.charges,now).warning,false);
  state.charges[0].cost++;
  assert.equal(balance(state.charges,now).warning,true);
  state.charges[0].cost=ceiling-reserve;
  assert.equal(reserveAttempt(state,now),true);
  assert.equal(balance(state.charges,now).blocked,'budget');
  assert.equal(reserveAttempt(state,now+60000),false);
  assert.equal(reserveAttempt(state,now+31*86400000),true);
  assert.equal(state.charges.length,1);
  state.charges[0].cost=ceiling-reserve+1;
  assert.equal(reserveAttempt(state,now+31*86400000),false);
});
test('15 attempts per Pacific day and only one active attempt',()=>{
  const state={charges:[]};
  for(let n=0;n<15;n++) assert.equal(reserveAttempt(state,now),true);
  assert.equal(reserveAttempt(state,now),false);
  assert.equal(balance(state.charges,now).blocked,'daily');
  assert.equal(reserveAttempt(state,now+60000),true);
  state.active={};
  assert.equal(reserveAttempt(state,now+60001),false);
});
test('only the active submitted job can reserve a second dollar, once and within the rolling ceiling',()=>{
  const state={charges:[{at:now,cost:ceiling-2*reserve+1}]};
  assert.equal(reserveAttempt(state,now),true);
  const job=state.active={stage:'started'};
  assert.equal(reserveAttempt(state,now,job),false);
  state.charges[0].cost--;
  assert.equal(reserveAttempt(state,now,{...job}),false);
  job.stage='uploading';
  assert.equal(reserveAttempt(state,now,job),false);
  job.stage='started';
  assert.equal(reserveAttempt(state,now,job),true);
  assert.equal(balance(state.charges,now).used,ceiling);
  state.charges[0].cost-=reserve;
  assert.equal(reserveAttempt(state,now,job),false);
  assert.equal(balance(state.charges,now).attempts,2);
});

test('an old one-recording authorization is retired without processing or automatically starting',async()=>{
  const day='2026-12-31',at=Date.parse(day+'T08:06:00-08:00');
  const trackingSince=new Date(at-3600000).toISOString();
  const diary={...blank(),trackingSince,link:{account:'test',selected:'food',cameras:[{id:'food',name:'Tuanz Cam'}]}};
  const grant={account:'test',linkedAt:at-3600000,receipts:[]};
  const camera=hash(JSON.stringify([grant.account,grant.linkedAt,'food',trackingSince]));
  const pending=[{id:'old',day,expires:at+60000}];
  const gap={id:'old',start:new Date(at).toISOString(),end:new Date(at+60000).toISOString(),pendingUntil:at+60000};
  const records=new Map([
    ['ANALYSIS#STATE',{mode:'once',version:'previous',pending,charges:[],seen:[],verified:camera,camera}],
    ['DIARY#'+day,{visits:[],gaps:[gap,{...gap,id:'earlier',pendingUntil:at-1}]}]
  ]);
  const jobs=()=>analysisJobs({home:{read:()=>({diary,revision:3}),getGrant:()=>grant},clock:()=>at,
    read:k=>structuredClone(records.get(k)),write:(k,v)=>records.set(k,structuredClone(v)),
    enqueue:()=>assert.fail('no job allowed'),request:()=>assert.fail('no media allowed')});
  assert.deepEqual(await jobs().broker({step:'prepare',id:'old'}),{action:'stop'});
  const {analysis}=await jobs().display(diary,day,true);
  assert.equal(analysis.mode,'off');
  assert.equal(analysis.busy,false);
  assert.equal(analysis.tested,undefined);
  assert.deepEqual(analysis.failedChecks.map(f=>f.code),['paused','unfinished']);
  assert.equal(records.get('ANALYSIS#STATE').verified,undefined);
  assert.deepEqual(records.get('ANALYSIS#STATE').pending,[]);
  await assert.rejects(jobs().control({mode:'auto',version:'previous',revision:3}));
  await jobs().control({mode:'auto',version:analysis.version,revision:3});
  assert.equal(records.get('ANALYSIS#STATE').mode,'auto');
  assert.deepEqual(await jobs().broker({step:'prepare',id:'old'}),{action:'stop'});
});

test('a blocked motion remains a failed check for its own date after the spending limit resets',async()=>{
  const at=Date.parse('2026-12-31T08:06:00-08:00');
  let time=at;
  const trackingSince=new Date(at-3600000).toISOString();
  const diary={...blank(),trackingSince,link:{account:'test',selected:'food',cameras:[{id:'food',name:'Tuanz Cam'}]}};
  const receipt={at,id:'motion',source:hash('food')};
  const grant={account:'test',linkedAt:at-3600000,receipts:[receipt]};
  const charges=[{at:at-86400000,day:'2026-12-30',cost:ceiling-reserve+1}];
  const records=new Map([['ANALYSIS#STATE',{mode:'auto',pending:[],charges,since:at-3600000,
    camera:hash(JSON.stringify([grant.account,grant.linkedAt,'food',trackingSince]))}]]);
  const jobs=()=>analysisJobs({home:{read:()=>({diary}),getGrant:()=>grant},clock:()=>time,
    read:k=>structuredClone(records.get(k)),write:(k,v)=>records.set(k,structuredClone(v)),
    enqueue:()=>assert.fail('no job allowed'),request:()=>assert.fail('no media allowed')});
  await jobs().admit(receipt);
  await jobs().admit({...receipt,duplicate:true});
  const day='2026-12-31';
  const before=await jobs().display(diary,day,true);
  assert.equal(before.analysis.blocked,'budget');
  assert.deepEqual(before.analysis.last,{status:'failed',code:'budget',at,cost:0});
  assert.equal(before.analysis.attempts,0);
  assert.deepEqual(records.get('ANALYSIS#STATE').charges,charges);
  assert.equal(before.analysis.failedChecks.length,1);
  time+=31*86400000;
  const after=await jobs().display(diary,day,true);
  assert.equal(after.analysis.blocked,null);
  assert.deepEqual(after.analysis.failedChecks,before.analysis.failedChecks);
  assert.deepEqual((await jobs().display(diary,'2027-01-31',true)).analysis.failedChecks,[]);
});
test('standard and long context rates, cache writes, conservative rounding and invalid usage',()=>{
  assert.equal(estimate({input:9165,output:627,cached:0,cacheWrite:0}),98400);
  assert.equal(estimate({input:10,output:1,cached:1,cacheWrite:2}),117);
  assert.equal(estimate({input:272001,output:1,cached:0,cacheWrite:0}),4352076);
  assert.equal(estimate({input:10000,output:10}),100400);
  for(const usage of [{},{input:0,output:20},{input:2,output:-1},{input:1,output:2,cached:2,cacheWrite:0}])
    assert.equal(estimate(usage),null);
});
test('worker accepts only a single opaque ID from the configured queue',()=>{
  const record={eventSource:'aws:sqs',eventSourceARN:'jobs',body:'a21a7af8-f5db-49ed-868a-3376269d8515'};
  assert.equal(jobID({Records:[record]},'jobs'),record.body);
  for(const records of [[record,record],[{...record,body:'{"id":"x"}'}],[{...record,eventSourceARN:'failures'}],[]])
    assert.throws(()=>jobID({Records:records},'jobs'));
});
