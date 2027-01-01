import {test} from 'node:test';
import assert from 'node:assert/strict';
import {hash} from '../auth.mjs';
import {blank} from '../diary.mjs';
import {resolveRecording} from '../recording.mjs';
import {consumeDownload,withRingClip} from '../ring-clip.mjs';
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
  const env={grant,state,event,history:[event],calls:[],since:at-20000,now:clock()};
  const request=async (url,options)=>{
    env.calls.push(options.method);
    assert.equal(url,'https://api.amazonvision.com/v1/history/devices/food/events?event_types=motion');
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    env.afterHistory?.();
    if(env.status) return new Response(null,{status:env.status});
    return Response.json({data:env.history});
  };
  env.run=()=>resolveRecording({store,request,receiptId,clock:()=>env.now,analysisSince:env.since});
  return env;
}

test('the resolver clamps the recording to the history, grant, camera, consent and dry meal window',async()=>{
  for(const [configure,expected] of [
    [()=>{},at-5000],
    [f=>f.since=at-2000,at-2000],
    [f=>f.grant.linkedAt=at-1000,at-1000],
    [f=>f.state.diary.trackingSince=new Date(at-400).toISOString(),at-400],
  ]) {
    const f=fixture();
    configure(f);
    const info=await f.run();
    assert.equal(info.id,f.event.id);
    assert.equal(info.deviceID,'food');
    assert.deepEqual(info.bounds,{opens:expected,monitoringEnds:at+3000});
    assert.equal(info.at,expected);
    assert.equal(info.limit,at+3000);
    assert.equal(info.failure,undefined);
    assert.deepEqual(f.calls,['GET']);
  }
});

test('the full eligible interval must fit, including rounding headroom',async()=>{
  const f=fixture();
  f.state.diary.schedule.monitoring=120;
  // A start 5 s earlier and the existing 3 s safety margin leave 149 s.
  f.event.attributes.end=at+147000;
  f.grant.creds.expiresAt=at+400000;
  assert.deepEqual(await f.run(),{wait:true});
  f.now=at+150000;
  const info=await f.run();
  assert.equal(info.at,at-4000);
  assert.equal(info.limit-info.at,149000);
  assert.equal(info.failure,undefined);
  assert.deepEqual(f.calls,['GET','GET']);
  f.now=info.limit+120001;
  await assert.rejects(f.run(),{status:422});
  f.now=clock();
  f.event.attributes.end++;
  assert.deepEqual(await f.run(),{failure:'duration'});
  f.event.attributes.end=at+250000;
  assert.deepEqual(await f.run(),{failure:'duration'});
  // A recording extending past the monitoring window can still fit the
  // authorized interval. Never request anything outside that window.
  f.state.diary.schedule.monitoring=60;
  assert.equal((await f.run()).limit,at+3000);
});

test('a missing consent time or ineligible receipt cannot start even a history request',async()=>{
  for(const patch of [
    f=>f.since=undefined,f=>f.since=null,f=>f.since=NaN,f=>f.since=at+1,
    f=>f.grant.receipts=[],f=>f.grant.creds.expiresAt=at,f=>f.state.diary.link.selected=null,
    f=>f.grant.account='different',f=>f.state.diary.schedule.monitoring=30,
    f=>f.grant.receipts[0].source=hash('another camera'),f=>f.grant.linkedAt=at+1
  ]) {
    const f=fixture();
    patch(f);
    await assert.rejects(f.run(),{status:422});
    assert.deepEqual(f.calls,[]);
  }
});

test('a different history ID is accepted only for an exact camera and time match',async()=>{
  const f=fixture();
  const adjacent=structuredClone(f.event);
  adjacent.id='event';
  adjacent.attributes.start=at+1;
  f.history.unshift(adjacent);
  f.event.attributes.start=at;
  f.event.attributes.end=at+2100;
  const info=await f.run();
  assert.equal(info.id,'recording-a');
  assert.equal(info.at,at);
  assert.equal(info.limit,at+2100);
  assert.deepEqual(f.calls,['GET']);
});

test('only a not-yet-ready recording can wait, without a download or second request',async()=>{
  for(const patch of [
    f=>f.history=[],f=>f.event.attributes.start=at+1,f=>f.event.attributes.end=at-1,
    f=>f.event.attributes.start=String(at),f=>f.event.type='other',f=>f.event.relationships.source.data.type='other',
    f=>f.event.attributes.event_type='ding',f=>f.event.relationships.source.data.id='wrong',
    f=>f.now=at+7999,...[416,425,503].map(status=>f=>f.status=status)
  ]) {
    const f=fixture();
    patch(f);
    assert.deepEqual(await f.run(),f.status===503?{wait:true,unavailable:true}:{wait:true});
    assert.deepEqual(f.calls,['GET']);
  }
  const f=fixture();
  f.status=403;
  await assert.rejects(f.run(),{status:502,message:'Ring history unavailable.'});
});

test('ambiguous history or lost access never produces a download ticket',async()=>{
  for(const patch of [
    f=>f.history.push(f.event),f=>f.event.id='',f=>f.history.push({...f.event,id:'event'}),
    f=>f.history.push({...f.event,id:'another',attributes:{...f.event.attributes,end:at}}),
    f=>f.event.attributes.end=at,f=>f.afterHistory=()=>f.state.revision++,
    f=>f.afterHistory=()=>f.grant.receipts=[]
  ]) {
    const f=fixture();
    patch(f);
    await assert.rejects(f.run(),{status:422});
    assert.deepEqual(f.calls,['GET']);
  }
});

test('no timing tolerance moves a window boundary or passes an invalid duration to the reader',async()=>{
  for(const [offset,startOffset,endOffset,headers] of [
    [-1,0,5100,{'x-media-duration':'5050'}],
    [0,0,5049,{'x-media-duration':'5050'}],
    [0,0,7000,{'x-media-duration':'6001'}],
    [0,0,6000,{'x-media-duration':'3999'}],
    [1001,0,7000,{}],
    [-1001,-2000,6000,{}],
    [0,0,6000,{'x-media-duration':'5050','x-media-length':'5000'}],
    [0,0,6000,{'x-media-duration':'5000, 5050'}],
    [0,0,6000,{'x-media-length':'5e3'}],
    [0,0,6000,{'x-media-duration':'5050.001'}],
    [0,0,6000,{'x-media-timestamp':'invalid'}],
    [0,0,6000,{'x-media-duration':'0'}]
  ]) {
    let canceled=false,read=false;
    const request=async()=>({status:200,headers:new Headers({'x-media-timestamp':String(at+offset),...headers}),
      body:{async cancel(){canceled=true},getReader(){read=true;throw Error()}}});
    await assert.rejects(withRingClip({ringToken:'fake',hardwareID:'example',request,clock},
      {deviceID:'food',at},5000,()=>true,{opens:at+startOffset,monitoringEnds:at+endOffset},
      ()=>assert.fail('unexpected consumer')),{status:502});
    assert.equal(canceled,true);
    assert.equal(read,false);
  }
});

test('the worker validates the stream before calling a consumer and erases borrowed media',async()=>{
  const ticket={target:verifiedURL,at,durationMs:5000,bounds:{opens:at,monitoringEnds:at+5000}};
  for(const patch of [
    {status:206},{status:301},{status:403},{headers:{'content-type':'text/plain'}},
    {headers:{'x-media-timestamp':String(at+1)}},{headers:{'x-media-length':'3500'}},
    {headers:{'content-length':String(48*1024*1024+1)}},{media:Buffer.from('malformed-data')},
    {media:container().subarray(0,9)},{headers:{'content-length':String(container().length+1)}},
  ]) {
    const response=new Response(patch.media??container(),{status:patch.status??200,headers:{
      'content-type':'video/mp4','x-media-timestamp':String(at),...patch.headers}});
    await assert.rejects(consumeDownload(ticket,async()=>response,()=>assert.fail('unexpected consumer')),{status:502});
  }
  let copy;
  const get=async()=>new Response(container(),{headers:{'content-type':'video/mp4','x-media-timestamp':String(at)}});
  await assert.rejects(consumeDownload(ticket,get,bytes=>{copy=bytes;throw Error('stop')}),/stop/);
  assert.ok(copy.length>0 && copy.every(b=>b===0));
});

test('the standalone reader erases borrowed media when the consumer throws',async()=>{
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
  const run=()=>withRingClip({ringToken:'fake-access',hardwareID:'fake-hardware',request,clock},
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
  await assert.rejects(f.run(),{status:502,message:'Recording unavailable.'});
  assert.equal(f.calls.length,1);
});

test('second hop rejects redirect chains, unsafe time ranges and partial media without exposing the link',async()=>{
  for(const follow of [
    ()=>new Response(null,{status:303,headers:{location:signed}}),
    ()=>new Response(null,{status:307,headers:{location:signed}}),
    ()=>new Response(null,{status:206}),
    ()=>new Response(null,{status:403}),
    ()=>new Response(container(),{headers:{'x-media-timestamp':String(at-5)}}),
    ()=>new Response(container(),{headers:{'x-media-timestamp':String(at),'x-media-duration':'5001'}}),
    ()=>{throw Error(signed)}
  ]) {
    const f=redirected(signed,{follow});
    await assert.rejects(f.run(),e=>{
      assert.equal(e.status,502);
      assert.equal(e.message,'Recording unavailable.');
      assert.doesNotMatch(e.message,/fixture|token=|https|ring\.com/);
      return true;
    });
    assert.equal(f.calls.length,2);
  }
});
