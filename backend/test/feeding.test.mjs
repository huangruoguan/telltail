import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {vault} from '../auth.mjs';
import {observations} from '../analysis.mjs';
import {accounts,blank,snapshot} from '../diary.mjs';
import {bestHeadDownSeconds} from '../feeding.mjs';

const day='2026-12-28';
const start=Date.parse(day+'T08:00:00-08:00');
const full=new Set(Array.from({length:125},(_,i)=>i));
const visit={from:0,to:30,station:'dispenser',activity:'EATING_DRY',clearIntake:false,
  intakeSeconds:[],headDown:[{from:0,to:12},{from:22,to:30}],summary:'She dipped her head twice.'};
const parse=(visits,at=start,ms=125000,inspected=full)=>
  observations({visits,inspected},at,ms,i=>'visit-'+i);
const diary=visits=>({...blank(),visits,link:{account:'test',selected:'sample',cameras:[{id:'sample'}]},
  trackingSince:new Date(start).toISOString()});
const meal=(visits,seconds=3600)=>snapshot(diary(visits),0,day,start+seconds*1000,false).meals[0];

test('12 seconds down, 10 looking up and 8 down qualify at the last second without inventing bites',()=>{
  const visits=parse([visit]);
  assert.equal(meal(visits,29.999).ate,false);
  assert.equal(meal(visits,30).basis,'headDown');
  assert.equal(meal(visits).alert,false);
  assert.deepEqual(visits[0].intake,[]);
  assert.equal(bestHeadDownSeconds(visits[0].headDown),20);
  assert.equal(meal(parse([{...visit,activity:'INVESTIGATING'}])).ate,true);
  assert.equal(meal(parse([{...visit,to:125,headDown:[]}])).ate,false);
  assert.equal(meal(parse([visit],start,29999)).ate,false);
  const skipped=new Set(full);
  skipped.delete(4);
  assert.equal(meal(parse([visit],start,30000,skipped)).alert,true);
});

test('the rolling minute can cross a clock boundary and only counts time in the meal window',()=>{
  const split=to=>parse([{...visit,to,headDown:[{from:0,to:12},{from:to-8,to}]}],start+50000);
  assert.equal(meal(split(60)).ate,true);
  assert.equal(meal(split(61)).ate,false);
  const late=parse([{...visit,to:110,headDown:[{from:0,to:1},{from:50,to:62},{from:102,to:110}]}]);
  assert.equal(meal(late).ate,true);
  assert.equal(meal(parse([visit],start-1000)).ate,false);
  assert.equal(meal(parse([visit],start+3571000)).ate,false);
  assert.equal(meal(parse([visit],start+3570000)).ate,true);
});

test('separate visits, other stations and non-feeding activities cannot supply time',()=>{
  const first={...visit,to:12,headDown:[visit.headDown[0]]};
  const second={...visit,from:22,headDown:[visit.headDown[1]]};
  assert.equal(meal(parse([first,second])).ate,false);
  assert.equal(meal(parse([first,{...second,station:'middle',activity:'INVESTIGATING'}])).ate,false);
  for(const patch of [{station:'water'},{station:'obscured'},{station:'elsewhere'},{station:'middle'},
    {station:'middle',activity:'INVESTIGATING'},{activity:'SNIFFING'},{activity:'WAITING_FOR_FOOD'},
    {activity:'DRINKING'},{activity:'LICKING_EMPTY_BOWL'},{activity:'PASSING_BY'}]){
    assert.equal(meal(parse([{...visit,...patch}])).ate,false,JSON.stringify(patch));
  }
  for(const headDown of [[{from:0,to:12},{from:8,to:16}],[{from:-1,to:29}],
    [{from:5,to:31}],[{from:0,to:3.5}],null]){
    assert.throws(()=>parse([{...visit,headDown}]),{status:422});
  }
});

test('lunch survives an encrypted diary round trip without exposing frame evidence to the browser',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const store=accounts(db,vault(randomBytes(32).toString('base64')));
    const visits=parse([visit],start+18000000);
    visits[0].headDown[0].file='do-not-store';
    store.save('test',diary(visits),0);
    const saved=store.read('test').diary;
    assert.doesNotMatch(JSON.stringify(saved),/do-not-store|inspected/);
    const data=snapshot(saved,1,day,start+12*3600000,false);
    assert.equal(data.meals[1].basis,'headDown');
    assert.equal(data.meals[1].ate,true);
    assert.equal(data.meals[1].alert,false);
    assert.equal(data.meals[0].ate,false);
    assert.ok(!Object.hasOwn(data.visits[0],'headDown'));
    saved.schedule.lunch=790;
    assert.equal(snapshot(saved,1,day,start+12*3600000,false).meals[1].ate,false);
  } finally {db.close()}
});
