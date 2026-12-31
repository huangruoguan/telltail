import {test} from 'node:test';
import assert from 'node:assert/strict';
import {balance,reserveAttempt,estimate,reserve,ceiling,warning} from '../budget.mjs';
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
