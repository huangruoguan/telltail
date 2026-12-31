import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hash} from '../auth.mjs';
import {blank} from '../diary.mjs';
import {checkRecording} from '../recording-check.mjs';
import {withRingClip} from '../video.mjs';

// Synthetic boxes with no encoded images or sound.
function box(type,...parts) {
  const body=Buffer.concat(parts),header=Buffer.alloc(8);
  header.writeUInt32BE(body.length+8);
  header.write(type,4);
  return Buffer.concat([header,body]);
}
const track=kind=>box('trak',box('mdia',box('hdlr',Buffer.alloc(8),Buffer.from(kind))));
const container=(audio=true)=>Buffer.concat([box('ftyp',Buffer.from('isom')),
  box('moov',track('vide'),...(audio?[track('soun')]:[])),box('mdat',Buffer.from('soun'))]);
const at=Date.parse('2025-12-30T16:59:57Z'),clock=()=>at+60000;
function fixture() {
  const receiptId=hash(JSON.stringify(['fixture','food','event']));
  const grant={account:'fixture',linkedAt:at-3600000,creds:{token:'fake',hardwareID:'device',expiresAt:at+120000},
    receipts:[{at,id:receiptId,source:hash('food')}]};
  const diary={...blank(),trackingSince:new Date(grant.linkedAt).toISOString(),
    link:{account:'fixture',selected:'food',cameras:[{id:'food',name:'Kitchen'}]}};
  const event={type:'history-events',id:'event',attributes:{event_type:'motion',start:at-5000,end:at+36000},
    relationships:{source:{data:{type:'devices',id:'food'}}}};
  const state={diary,revision:3};
  const store={read:()=>state,getGrant:()=>grant};
  const env={grant,state,event,history:[event],media:container(),calls:[]};
  const request=async (url,options)=>{
    const path=new URL(url);
    env.calls.push(options.method);
    assert.equal(path.origin,'https://api.amazonvision.com');
    assert.equal(options.redirect,'error');
    if(options.method==='GET') {
      assert.equal(path.pathname+path.search,'/v1/history/devices/food/events?event_types=motion');
      env.afterHistory?.();
      return Response.json({data:env.history});
    }
    assert.equal(path.pathname,'/v1/devices/food/media/video/download');
    env.body=JSON.parse(options.body);
    return new Response(env.media,{status:env.status??200,headers:{'content-type':'video/mp4','x-media-timestamp':String(at)}});
  };
  env.run=()=>checkRecording({store,request,receiptId,clock});
  return env;
}

test('one exact receipt selects at most five seconds, cut off at monitoring end, and checks actual track headers',async()=>{
  for(const audio of [true,false]) {
    const f=fixture();
    f.media=container(audio);
    assert.deepEqual(await f.run(),{requestedMs:3000,videoTracks:1,audioTracks:audio?1:0});
    assert.deepEqual(f.calls,['GET','POST']);
    assert.deepEqual(f.body,{timestamp:at,duration:3000,audio_options:{audio_enabled:true}});
    assert.equal(f.state.diary.visits.length,0);
  }
  const f=fixture();
  f.state.diary.schedule.monitoring=90;
  assert.equal((await f.run()).requestedMs,5000);
});

test('invalid eligibility never requests history, and ambiguous history or lost access never downloads',async()=>{
  for(const patch of [
    f=>f.grant.receipts=[],f=>f.grant.creds.expiresAt=at,f=>f.state.diary.link.selected=null,
    f=>f.grant.account='different',f=>f.state.diary.schedule.monitoring=30
  ]) {
    const f=fixture();
    patch(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.calls,[]);
  }
  for(const patch of [
    f=>f.history=[],f=>f.history.push(f.event),f=>f.event.id='wrong',
    f=>f.event.attributes.event_type='ding',f=>f.event.relationships.source.data.id='wrong',
    f=>f.event.attributes.end=at,f=>f.afterHistory=()=>f.state.revision++,
    f=>f.afterHistory=()=>f.grant.receipts=[]
  ]) {
    const f=fixture();
    patch(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.calls,['GET']);
  }
});

test('partial or malformed media is rejected and borrowed bytes are zeroed even on consumer failure',async()=>{
  for(const patch of [f=>f.status=206,f=>f.media=container().subarray(0,31)]) {
    const f=fixture();
    patch(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.calls,['GET','POST']);
  }
  const request=async()=>new Response(container(),{headers:{'content-type':'video/mp4','x-media-timestamp':String(at)}});
  let borrowed;
  await assert.rejects(withRingClip({ringToken:'fake',hardwareID:'example',request},{deviceID:'food',at},
    1000,()=>true,{opens:at,monitoringEnds:at+1000},bytes=>{borrowed=bytes;throw Error('fixture')}));
  assert.ok(borrowed.length>0 && borrowed.every(byte=>byte===0));
});
