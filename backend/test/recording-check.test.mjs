import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hash} from '../auth.mjs';
import {blank} from '../diary.mjs';
import {checkRecording,recordingDiagnostic} from '../recording-check.mjs';
import {withRingClip} from '../ring-clip.mjs';
import {container} from './mp4.mjs';

const at=Date.parse('2025-12-30T16:59:57Z'),clock=()=>at+60000;
function fixture() {
  const receiptId=hash(JSON.stringify(['fixture','food','event']));
  const grant={account:'fixture',linkedAt:at-3600000,creds:{token:'fake',hardwareID:'device',expiresAt:at+120000},
    receipts:[{at,id:receiptId,source:hash('food')}]};
  const diary={...blank(),trackingSince:new Date(grant.linkedAt).toISOString(),
    link:{account:'fixture',selected:'food',cameras:[{id:'food',name:'Kitchen'}]}};
  const event={type:'history-events',id:'recording-a',attributes:{event_type:'motion',start:at-5000,end:at+36000},
    relationships:{source:{data:{type:'devices',id:'food'}}}};
  const state={diary,revision:3};
  const store={read:()=>state,getGrant:()=>grant};
  const env={grant,state,event,history:[event],media:container(),calls:[]};
  const request=async (url,options)=>{
    const path=new URL(url);
    env.calls.push(options.method);
    assert.equal(path.origin,'https://api.amazonvision.com');
    assert.equal(options.redirect,options.method==='GET'?'error':'manual');
    if(options.method==='GET') {
      assert.equal(path.pathname+path.search,'/v1/history/devices/food/events?event_types=motion');
      env.afterHistory?.();
      return Response.json({data:env.history});
    }
    assert.equal(path.pathname,'/v1/devices/food/media/video/download');
    env.body=JSON.parse(options.body);
    if(env.failure) throw env.failure;
    return new Response(env.media,{status:env.status??200,headers:{
      'content-type':'video/mp4','x-media-timestamp':String(at),...env.headers}});
  };
  env.run=()=>checkRecording({store,request,receiptId,clock});
  return env;
}

test('follow-up rejects a different or ambiguous camera and cannot be rearmed by a camera change',async()=>{
  const f=fixture(),home={recordingCheckUsed:true};
  const store={id:'test',getGrant:()=>f.grant,read:()=>f.state,loadHome:()=>home};
  const diagnostic=recordingDiagnostic({store,clock});
  const cameras=f.state.diary.link.cameras;
  assert.equal(diagnostic.offer(),undefined);
  cameras.push({id:'front',name:'Tuanz Cam'});
  assert.equal(diagnostic.offer(),undefined);
  cameras[0].name='Tuanz Cam';
  assert.equal(diagnostic.offer(),undefined);
  cameras.pop();
  const offer=diagnostic.offer();
  assert.ok(offer.challenge);
  cameras[0].name='Other';
  await assert.rejects(diagnostic.run(offer,()=>true),{status:409});
  cameras[0].name='Tuanz Cam';
  home.recordingDiagnosticsUsed=true;
  assert.equal(diagnostic.offer(),undefined);
});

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

test('history IDs can differ from notification IDs and cannot override the camera or exact time',async()=>{
  const f=fixture();
  const adjacent=structuredClone(f.event);
  adjacent.id='event'; // Even an ID equal to the notification cannot select this recording.
  adjacent.attributes.start=at+1;
  f.history.unshift(adjacent);
  f.event.attributes.start=at;
  f.event.attributes.end=at+2100;
  assert.equal((await f.run()).requestedMs,2100);
  assert.deepEqual(f.calls,['GET','POST']);
  assert.equal(f.body.timestamp,at);
  assert.equal(f.body.duration,2100);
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
    f=>f.history=[],f=>f.history.push(f.event),f=>f.event.id='',
    f=>f.history.push({...f.event,id:'event'}),
    f=>f.history.push({...f.event,id:'another',attributes:{...f.event.attributes,end:at}}),
    f=>{f.event.id='event';f.event.attributes.start=at+1},
    f=>f.event.attributes.end=at-1,f=>f.event.attributes.start=String(at),
    f=>f.event.type='other',f=>f.event.relationships.source.data.type='other',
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

test('owner diagnostics expose only safe media failure categories and never follow a redirect',async()=>{
  for(const [patch,message] of [
    [{status:301},/HTTP 301.*No redirect/],
    [{status:403},/HTTP 403/],
    [{status:416},/HTTP 416/],
    [{status:425},/HTTP 425/],
    [{status:206},/only part/],
    [{headers:{'x-media-timestamp':''}},/valid clip start/],
    [{headers:{'x-media-timestamp':String(at+1)}},/approved time range.*1 ms late/],
    [{headers:{'x-media-timestamp':String(at-32)}},/approved time range.*32 ms early/],
    [{headers:{'x-media-timestamp':String(at-2000)}},/over one second/],
    [{headers:{'x-media-length':'2999'}},/clip duration/],
    [{headers:{'content-type':'text/plain'}},/MP4 video stream/],
    [{media:Buffer.from('secret-data-from-upstream')},/MP4 header/],
    [{failure:new Error('https://private.invalid/credentials')},/before a response/],
    [{media:new ReadableStream({start(c){c.error(Error('secret stream'));}})},/stream failed/]
  ]) {
    const f=Object.assign(fixture(),patch);
    f.headers={...f.headers,location:'https://private.invalid/credentials'};
    await assert.rejects(f.run(),e=>{
      assert.equal(e.status,502);
      assert.match(e.message,message);
      assert.doesNotMatch(e.message,/secret|private|credentials|https|food/);
      return true;
    });
    assert.deepEqual(f.calls,['GET','POST']);
  }
});

test('partial or malformed media is rejected and borrowed bytes are zeroed even on consumer failure',async()=>{
  for(const patch of [f=>f.status=206,f=>f.media=container().subarray(0,31),
    f=>f.headers={'x-media-length':'3500'},f=>f.headers={'content-length':String(16*1024*1024+1)},
    f=>f.headers={'x-media-timestamp':String(at+1)}]) {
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

test('the in-memory byte limit applies without Content-Length and the reader clears all borrowed buffers',async()=>{
  for(const overflow of [true,false]) {
    const chunk=container();
    const stream=new ReadableStream({start(controller){controller.enqueue(chunk);controller.close()}});
    const request=async()=>new Response(stream,{headers:{'content-type':'video/mp4','x-media-timestamp':String(at)}});
    let borrowed;
    const job=withRingClip({ringToken:'fake',hardwareID:'example',request,limit:chunk.length-Number(overflow)},
      {deviceID:'food',at},1000,()=>true,null,bytes=>{borrowed=bytes;return bytes.length});
    if(overflow) {
      await assert.rejects(job);
      assert.equal(borrowed,undefined);
    } else {
      assert.equal(await job,chunk.length);
      assert.ok(borrowed.every(byte=>byte===0));
    }
    assert.ok(chunk.every(byte=>byte===0));
  }
});
