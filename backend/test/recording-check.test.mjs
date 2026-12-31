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
  const f=fixture(),home={recordingCheckUsed:true,recordingDiagnosticsUsed:true};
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
  home.recordingCheckVersion=3;
  assert.equal(diagnostic.offer(),undefined);
  const hostname=diagnostic.offer(true);
  assert.ok(hostname.challenge);
  assert.notEqual(hostname.challenge,offer.challenge);
  cameras.push({id:'other',name:'Tuanz Cam'});
  assert.equal(diagnostic.offer(true),undefined);
  cameras.pop();
  cameras[0].name='Other';
  await assert.rejects(diagnostic.run(hostname,()=>true,true),{status:409});
  cameras[0].name='Tuanz Cam';
  home.hostnameCheckUsed=true;
  assert.equal(diagnostic.offer(true),undefined);
  assert.ok(diagnostic.offer().challenge);
  await assert.rejects(diagnostic.run(hostname,()=>true),{status:409});
  cameras.push({id:'other',name:'Tuanz Cam'});
  assert.equal(diagnostic.offer(),undefined);
  cameras.pop();
  home.recordingCheckVersion=4;
  assert.equal(diagnostic.offer(true),undefined);
  const duration=diagnostic.offer();
  assert.equal(duration.durationOnly,true);
  assert.notEqual(duration.challenge,offer.challenge);
  await assert.rejects(diagnostic.run(offer,()=>true),{status:409});
  await assert.rejects(diagnostic.run({challenge:duration.challenge},()=>true,true),{status:409});
  cameras[0].name='Other';
  assert.equal(diagnostic.offer(),undefined);
  cameras[0].name='Tuanz Cam';
  cameras.push({id:'other',name:'Tuanz Cam'});
  assert.equal(diagnostic.offer(),undefined);
  cameras.pop();
  for(const marker of ['hostnameCheckUsed','recordingCheckUsed','recordingDiagnosticsUsed']) {
    delete home[marker];
    assert.equal(diagnostic.offer(),undefined);
    home[marker]=true;
  }
  home.recordingCheckVersion=6;
  const tracks=diagnostic.offer();
  assert.ok(tracks.challenge);
  assert.equal(tracks.durationOnly,undefined);
  assert.equal(diagnostic.offer(true),undefined);
  await assert.rejects(diagnostic.run({challenge:duration.challenge},()=>true),{status:409});
  for(const marker of ['hostnameCheckUsed','recordingCheckUsed','recordingDiagnosticsUsed']) {
    delete home[marker];
    assert.equal(diagnostic.offer(),undefined);
    home[marker]=true;
  }
  cameras[0].name='Other';
  assert.equal(diagnostic.offer(),undefined);
  cameras[0].name='Tuanz Cam';
  home.recordingCheckVersion=7;
  await assert.rejects(diagnostic.run(tracks,()=>true),{status:409});
  assert.equal(diagnostic.offer(),undefined);
  assert.equal(diagnostic.offer(true),undefined);
});

test('duration mode cancels the body and reports only bounded timing values even on a match',async()=>{
  for(const [headers,mediaLengthMs,mediaDurationMs] of [
    [{},null,null],
    [{'x-media-length':'5000'},5000,null],
    [{'x-media-duration':'5033.333'},null,5033.333],
    [{'x-media-length':'4999','x-media-duration':'0'},4999,0],
    [{'x-media-length':'5000, 4999','x-media-duration':'900001'},'invalid','invalid'],
    [{'x-media-length':'https://example.invalid/private','x-media-duration':'5e3'},'invalid','invalid'],
    [{'x-media-length':'-15','x-media-duration':'1234567890123'},'invalid','invalid']
  ]) {
    let canceled=0,reads=0;
    const request=async()=>({status:200,headers:new Headers({...headers,'x-media-timestamp':String(at),
      'content-length':'600000',location:'https://private.invalid/secret'}),body:{
      async cancel(){canceled++},getReader(){reads++;throw Error('must not read')}
    }});
    const result=await withRingClip({ringToken:'fake',hardwareID:'example',request,clock,diagnostic:'duration'},
      {deviceID:'food',at},5000,()=>true,{opens:at,monitoringEnds:at+5000},()=>assert.fail('must not consume'));
    assert.deepEqual(result,{requestedMs:5000,mediaLengthMs,mediaDurationMs});
    assert.equal(canceled,1);
    assert.equal(reads,0);
  }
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

test('track check accepts a second of variation in either direction for start and duration',async()=>{
  for(const [offset,extra] of [[0,0],[13,50],[-32,0],[0,-1],[1000,1000],[-1000,-1000],[1000,-1000]]) {
    const f=fixture();
    f.state.diary.schedule.monitoring=90;
    f.headers={'x-media-duration':String(5000+extra),'x-media-timestamp':String(at+offset)};
    f.event.attributes.end=at+Math.max(5000,offset+5000+extra);
    assert.deepEqual(await f.run(),{requestedMs:5000,reportedMs:5000+extra,videoTracks:1,audioTracks:1});
    assert.deepEqual(f.body,{timestamp:at,duration:5000,audio_options:{audio_enabled:true}});
    assert.deepEqual(f.calls,['GET','POST']);
  }
});

test('track checks enforce both history edges, tracking authorization and the meal cutoff',async()=>{
  for(const [offset,patch] of [
    [0,f=>f.event.attributes.end=at+5049],
    [-50,f=>f.event.attributes.start=at-49],
    [-50,f=>f.state.diary.trackingSince=new Date(at-49).toISOString()],
    [-50,f=>f.grant.linkedAt=at-49],
    [0,f=>f.state.diary.schedule.monitoring=60], // 3,000 ms remaining
    [13,f=>f.event.attributes.end=at+5062]
  ]) {
    const f=fixture();
    f.state.diary.schedule.monitoring=90;
    patch(f);
    const length=f.state.diary.schedule.monitoring===60?3000:5000;
    f.headers={'x-media-length':String(length+50),'x-media-timestamp':String(at+offset)};
    await assert.rejects(f.run(),/outside the approved time range/);
    assert.equal(f.body.duration,length);
    assert.deepEqual(f.calls,['GET','POST']);
  }
});

test('no timing tolerance moves a window boundary or passes an invalid duration to the reader',async()=>{
  for(const [diagnostic,offset,startOffset,endOffset,headers] of [
    ['tracks',-1,0,5100,{'x-media-duration':'5050'}],
    ['tracks',0,0,5049,{'x-media-duration':'5050'}],
    ['tracks',0,0,7000,{'x-media-duration':'6001'}],
    ['tracks',0,0,6000,{'x-media-duration':'3999'}],
    ['tracks',1001,0,7000,{}],
    ['tracks',-1001,-2000,6000,{}],
    ['tracks',0,0,6000,{'x-media-duration':'5050','x-media-length':'5000'}],
    ['tracks',0,0,6000,{'x-media-duration':'5000, 5050'}],
    ['tracks',0,0,6000,{'x-media-length':'5e3'}],
    ['tracks',0,0,6000,{'x-media-duration':'5050.001'}],
    ['tracks',0,0,6000,{'x-media-timestamp':'invalid'}],
    [false,0,0,5049,{'x-media-duration':'5050'}]
  ]) {
    let canceled=false,read=false;
    const request=async()=>({status:200,headers:new Headers({'x-media-timestamp':String(at+offset),...headers}),
      body:{async cancel(){canceled=true},getReader(){read=true;throw Error()}}});
    await assert.rejects(withRingClip({ringToken:'fake',hardwareID:'example',request,clock,diagnostic},
      {deviceID:'food',at},5000,()=>true,{opens:at+startOffset,monitoringEnds:at+endOffset},
      ()=>assert.fail('unexpected consumer')),{status:502});
    assert.equal(canceled,true);
    assert.equal(read,false);
  }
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

test('owner diagnostics expose only safe media failure categories and block unsupported redirects',async()=>{
  for(const [patch,message] of [
    [{status:301},/HTTP 301.*blocked/],
    [{status:403},/HTTP 403/],
    [{status:416},/HTTP 416/],
    [{status:425},/HTTP 425/],
    [{status:206},/only part/],
    [{headers:{'x-media-timestamp':''}},/valid clip start/],
    [{headers:{'x-media-timestamp':String(at+1)}},/approved time range.*1 ms late/],
    [{headers:{'x-media-timestamp':String(at-2000)}},/over one second/],
    [{headers:{'x-media-length':'1999'}},/clip duration/],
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

const signed='https://download-us-west-2.ring.com/v1/download?security_token=fixture%2Bonly%3D&req_type=video_download';
const verifiedHost='download-us-east-1.prod.phoenix.devices.amazon.dev';
const verifiedURL=signed.replace('download-us-west-2.ring.com',verifiedHost);
function redirected(location=signed,{status=303,selected=()=>true,follow}={}) {
  const calls=[];
  const request=async(url,opts)=>{
    calls.push({url,opts});
    if(calls.length===1) return new Response('ignored',{status,headers:location?{location}:{}});
    if(follow) return follow();
    return new Response(container(),{headers:{'content-type':'video/mp4','x-media-timestamp':String(at)}});
  };
  const run=()=>withRingClip({ringToken:'fake-access',hardwareID:'fake-hardware',request,clock,diagnostic:true},
    {deviceID:'food',at},5000,selected,{opens:at,monitoringEnds:at+5000},bytes=>bytes.length);
  return {calls,run};
}

test('one trusted 303 uses a clean GET, preserves the signed query and shares the original timeout',async()=>{
  for(const location of [signed,verifiedURL,'https://download-us-east-2.amazonvision.com/v1/download?X-Amz-Signature=synthetic']) {
    const f=redirected(location);
    assert.equal(await f.run(),container().length);
    assert.equal(f.calls.length,2);
    const [post,get]=f.calls;
    assert.equal(post.opts.redirect,'manual');
    assert.equal(post.opts.headers.Authorization,'Bearer fake-access');
    assert.equal(get.url,location);
    assert.equal(get.opts.signal,post.opts.signal);
    assert.deepEqual(get.opts,{method:'GET',redirect:'manual',credentials:'omit',cache:'no-store',
      referrerPolicy:'no-referrer',signal:post.opts.signal});
  }
});

test('the Amazon device download exception allows only the approved hostname and signed HTTPS path',async()=>{
  for(const location of [
    ...['amazon.dev','prod.phoenix.devices.amazon.dev','other.'+verifiedHost,verifiedHost+'.invalid',
      'evil-'+verifiedHost,verifiedHost+'.',verifiedHost+':8443',verifiedHost+'@example.org',
      verifiedHost.replace('us-east-1','us-east-2'),verifiedHost.replace('.prod.','.test.')]
      .map(host=>verifiedURL.replace(verifiedHost,host)),
    verifiedURL.replace('https:','http:'),verifiedURL.replace('/v1/download','/v1/other'),
    verifiedURL.replace('security_token','unknown'),verifiedURL+'#fragment'
  ]) {
    const f=redirected(location);
    await assert.rejects(f.run(),{status:502});
    assert.equal(f.calls.length,1);
  }
});

test('unapproved hosts, ambiguous URLs, unexpected paths and lost selection stop before the second request',async()=>{
  for(const location of [null,'relative/path',signed.replace('https:','http:'),signed.replace('https:',''),
    signed.replace('ring.com','ring.com.example.org'),signed.replace('ring.com','evilring.com'),
    signed.replace('ring.com','ring.com:8443'),signed.replace('ring.com','ring.com.'),
    signed.replace('ring.com','s3.amazonaws.com'),signed.replace('ring.com','other.ring.com'),
    signed.replace('download-us-west-2.ring.com','169.254.169.254'),
    signed.replace('download-us-west-2.ring.com','[::1]'),signed.replace('//','//private:pass@'),
    signed.replace('//','//private@'),signed.replace('//','//%64'),
    signed.replace('/v1/','/other/../v1/'),signed.replace('/v1/','/other/%2e%2e/v1/'),
    signed.replace('/v1/','/other/'),signed+'#fragment',signed+', '+signed,signed.split('?')[0],
    signed.replace('security_token','other')]) {
    const f=redirected(location);
    await assert.rejects(f.run(),e=>{
      assert.equal(e.status,502);
      assert.doesNotMatch(e.message,/fixture|token=|https|pass|ring\.com|private/);
      return true;
    });
    assert.equal(f.calls.length,1);
  }
  let checks=0;
  const f=redirected(signed,{selected:()=>++checks===1});
  await assert.rejects(f.run(),/Camera access changed/);
  assert.equal(f.calls.length,1);
});

test('second hop rejects redirect chains, unsafe time ranges and partial media without exposing the link',async()=>{
  for(const [follow,expected] of [
    [()=>new Response(null,{status:303,headers:{location:signed}}),/second redirect/],
    [()=>new Response(null,{status:307,headers:{location:signed}}),/second redirect/],
    [()=>new Response(null,{status:206}),/only part/],
    [()=>new Response(null,{status:403}),/HTTP 403/],
    [()=>new Response(container(),{headers:{'x-media-timestamp':String(at-5)}}),/5 ms early/],
    [()=>new Response(container(),{headers:{'x-media-timestamp':String(at),'x-media-duration':'5001'}}),/approved time range/],
    [()=>{throw Error(signed)},/did not respond/]
  ]) {
    const f=redirected(signed,{follow});
    await assert.rejects(f.run(),e=>{
      assert.equal(e.status,502);
      assert.match(e.message,expected);
      assert.doesNotMatch(e.message,/fixture|token=|https|ring\.com/);
      return true;
    });
    assert.equal(f.calls.length,2);
  }
});
