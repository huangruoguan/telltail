import {test} from 'node:test';
import assert from 'node:assert/strict';
import {balance,billingDay,reserveAttempt,estimate,reserve,ceiling,warning,defaultLimits,validateLimits} from '../budget.mjs';
import {analysisJobs} from '../analysis-jobs.mjs';
import {hash} from '../auth.mjs';
import {blank} from '../diary.mjs';
import {jobID} from '../../aws/analysis.mjs';

const now=Date.parse('2027-01-28T23:59:00-08:00');
test('AI settings bound both attempt limits and preserve the original spending ceiling',()=>{
  assert.deepEqual(validateLimits(defaultLimits),{burst:12,daily:15,weekWarnUSD:12,warnUSD:50,cutoffUSD:80});
  for(const change of [{burst:0},{burst:61},{burst:1.5},{burst:'12'},{burst:null},{burst:false},
    {daily:0},{daily:1.5},{daily:61},{daily:'15'},{cutoffUSD:null},{cutoffUSD:81},
    {weekWarnUSD:0},{weekWarnUSD:80},{weekWarnUSD:1.5},{weekWarnUSD:'12'},
    {warnUSD:0},{warnUSD:80},{cutoffUSD:20},{warnUSD:2.5},{mode:'auto'},{reserve:0}])
    assert.throws(()=>validateLimits({...defaultLimits,...change}),{status:422});
  for(const bad of [null,[],{},true,undefined,{daily:15,warnUSD:50,cutoffUSD:80}])
    assert.throws(()=>validateLimits(bad),{status:422});
  const old={daily:25,weekWarnUSD:8,warnUSD:40,cutoffUSD:50};
  assert.deepEqual(validateLimits(old),{...old,burst:12});
  assert.deepEqual(validateLimits(old,{...old,burst:4}),{...old,burst:4});
  assert.equal(validateLimits({...old,burst:60}).burst,60);
});

test('an existing four-field ledger uses recent attempts immediately and keeps its saved limits without a write',async()=>{
  const diary=blank(),day=billingDay(now);
  const limits={daily:25,weekWarnUSD:8,warnUSD:40,cutoffUSD:56};
  const charges=Array.from({length:12},(_,i)=>({day,at:now-i*60000,cost:100000}));
  const saved={mode:'off',version:'previous',pending:[],seen:[],limits,charges};
  const jobs=analysisJobs({home:{read:()=>({diary}),getGrant:()=>null},clock:()=>now,
    read:key=>key==='ANALYSIS#STATE'?structuredClone(saved):undefined,
    write:()=>assert.fail('Reading older limits must not rewrite the ledger')});
  const {analysis}=await jobs.display(diary,day,true);
  assert.deepEqual(analysis.limits,{...limits,burst:12});
  assert.equal(analysis.version,'previous');
  assert.equal(analysis.blocked,'burst');
  assert.equal(analysis.burstAttempts,12);
  assert.equal(analysis.burstUsed,1200000);
  assert.equal(analysis.attempts,12);
  assert.equal(analysis.burstNextAt,charges.at(-1).at+4*3600000);
});

test('daily, seven-day and 30-day totals include holds and roll independently of edited limits',()=>{
  const day=86400000;
  const charges=[30*day,30*day-1,7*day,7*day-1,day,0].map((age,i)=>({
    at:now-age,day:billingDay(now-age),cost:i===5?reserve:100000
  }));
  const limits=validateLimits({daily:1,weekWarnUSD:1,warnUSD:1,cutoffUSD:2});
  assert.deepEqual(balance(charges,now,limits),{used:1400000,monthAttempts:5,weekUsed:1200000,weekAttempts:3,
    attempts:1,todayUsed:reserve,burstAttempts:1,burstUsed:reserve,weekWarning:true,warning:true,blocked:'budget'});
  assert.equal(balance(charges,now,{...limits,cutoffUSD:3}).blocked,'daily');
  const after=balance(charges,now+60000,{...limits,cutoffUSD:3});
  assert.equal(after.blocked,null);
  assert.equal(after.todayUsed,0);
  assert.equal(after.attempts,0);
  assert.equal(after.weekAttempts,2);
  assert.equal(after.monthAttempts,4);
  assert.equal(after.used,1300000);
  assert.equal(reserveAttempt({charges,limits},now),false);
});

test('the rolling burst limit frees one attempt at a time across Pacific midnight and counts reservations',()=>{
  const hour=3600000;
  const state={charges:[]};
  for(let n=11;n>=0;n--) assert.equal(reserveAttempt(state,now-n*60000),true);
  assert.equal(reserveAttempt(state,now),false);
  const old=state.charges[0].at;
  const midnight=balance(state.charges,now+60000);
  assert.equal(midnight.attempts,0);
  assert.equal(midnight.burstAttempts,12);
  assert.equal(midnight.burstUsed,12*reserve);
  assert.equal(midnight.blocked,'burst');
  assert.equal(midnight.burstNextAt,old+4*hour);
  assert.equal(reserveAttempt(state,old+4*hour-1),false);
  assert.equal(reserveAttempt(state,old+4*hour),true);
  assert.equal(reserveAttempt(state,old+4*hour),false);
  assert.equal(balance(state.charges,old+4*hour).burstNextAt,old+4*hour+60000);
  const clear=balance(state.charges,old+8*hour);
  assert.equal(clear.burstAttempts,0);
  assert.equal(clear.burstUsed,0);
  assert.equal(clear.burstNextAt,undefined);
  assert.equal(clear.blocked,null);
  assert.equal(clear.monthAttempts,13);
});

test('four hours are elapsed time across both clock changes, independent of a meal or day boundary',()=>{
  for(const start of ['2027-03-14T00:30:00-08:00','2027-11-07T00:30:00-07:00']) {
    const at=Date.parse(start);
    const state={limits:{...defaultLimits,burst:1},charges:[]};
    assert.equal(reserveAttempt(state,at),true);
    assert.equal(reserveAttempt(state,at+4*3600000-1),false);
    assert.equal(reserveAttempt(state,at+4*3600000),true);
  }
});

test('lowering the burst cap accounts for excess attempts and respects the daily and spending caps',()=>{
  const charges=[0,3,1,2].map(n=>({at:now-n*3600000,day:billingDay(now),cost:reserve}));
  const limits={...defaultLimits,burst:2};
  const before=structuredClone(charges);
  const status=balance(charges,now,limits);
  assert.equal(status.blocked,'burst');
  assert.equal(status.burstNextAt,now+3*3600000);
  assert.equal(balance(charges,status.burstNextAt-1,limits).blocked,'burst');
  assert.equal(balance(charges,status.burstNextAt,limits).blocked,null);
  assert.equal(balance(charges,now,{...limits,daily:4}).blocked,'daily');
  assert.equal(balance(charges,now,{...limits,daily:4,cutoffUSD:4}).blocked,'budget');
  assert.equal(balance(charges,now,{...limits,burst:5}).blocked,null);
  assert.deepEqual(charges,before);
});

test('warnings start at their exact dollar amounts and clear independently as charges age out',()=>{
  const day=86400000;
  const charges=[{at:now-8*day,cost:38*reserve},{at:now,cost:12*reserve-1}];
  const flags=at=>{
    const {weekWarning,warning,blocked}=balance(charges,at);
    return [weekWarning,warning,blocked];
  };
  assert.deepEqual(flags(now),[false,false,null]);
  charges[1].cost++;
  assert.deepEqual(flags(now),[true,true,null]);
  assert.deepEqual(flags(now+7*day-1),[true,true,null]);
  assert.deepEqual(flags(now+7*day),[false,true,null]);
  assert.deepEqual(flags(now+22*day),[false,false,null]);
  assert.equal(balance(charges,now+30*day).used,0);
});

test('older mixed visits retain full descriptions for members without sharing the private event list',async()=>{
  const diary=blank(),day='2027-01-28';
  const visit={mixed:true,summary:'The cat sniffed the bowl, then walked away.',activity:'INVESTIGATING'};
  const page={visits:[visit],otherEvents:[{type:'OBJECT',summary:'A toy fell.'}],gaps:[]};
  const jobs=analysisJobs({home:{read:()=>({diary}),getGrant:()=>null},clock:()=>now,
    read:async key=>key==='DIARY#'+day?structuredClone(page):undefined,
    write:()=>assert.fail('No migration write needed')});
  const member=await jobs.display(diary,day,false),owner=await jobs.display(diary,day,true);
  assert.deepEqual(owner.page.visits,member.page.visits);
  assert.equal(member.page.visits[0].summary,visit.summary);
  assert.deepEqual(owner.otherEvents,page.otherEvents);
  assert.equal(member.otherEvents,undefined);
  assert.deepEqual(member.analysis.limits,defaultLimits);
  assert.equal(member.analysis.used,0);
  assert.deepEqual(Object.keys(member.analysis).sort(),[
    'mode','ready','paused','busy','needsReview','limits','attempts','weekAttempts','monthAttempts',
    'todayUsed','burstAttempts','burstUsed','weekUsed','used','warning','weekWarning','blocked'
  ].sort());
});
test('rolling limit holds the last dollar, includes pending spend and does not reset on a renewal date',()=>{
  const state={charges:[{at:now,cost:warning-1}]};
  assert.equal(balance(state.charges,now).warning,false);
  state.charges[0].cost++;
  assert.equal(balance(state.charges,now).warning,true);
  state.charges[0].cost=ceiling-reserve;
  assert.equal(reserveAttempt(state,now),true);
  assert.equal(balance(state.charges,now).blocked,'budget');
  assert.equal(reserveAttempt(state,now+60000),false);
  assert.equal(reserveAttempt(state,now+30*86400000-1),false);
  assert.equal(reserveAttempt(state,now+30*86400000),true);
  assert.equal(state.charges.length,1);
  state.charges[0].cost=ceiling-reserve+1;
  assert.equal(reserveAttempt(state,now+30*86400000),false);
});
test('15 attempts per Pacific day and only one active attempt',()=>{
  const state={charges:[],limits:{...defaultLimits,burst:60}};
  for(let n=0;n<15;n++) assert.equal(reserveAttempt(state,now),true);
  assert.equal(reserveAttempt(state,now),false);
  assert.equal(balance(state.charges,now,state.limits).blocked,'daily');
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
  time+=30*86400000;
  const after=await jobs().display(diary,day,true);
  assert.equal(after.analysis.blocked,null);
  assert.deepEqual(after.analysis.failedChecks,before.analysis.failedChecks);
  assert.deepEqual((await jobs().display(diary,'2027-01-30',true)).analysis.failedChecks,[]);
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
