import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,generateKeyPairSync,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {createApp} from '../server.mjs';
import {vault,hash} from '../auth.mjs';
import {blank} from '../diary.mjs';
import {ringRealm} from '../ring-staging.mjs';
import {stagingHandler} from '../../aws/staging.mjs';
import {runJob} from '../../aws/analysis.mjs';
import {container} from './mp4.mjs';

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),alg:'RS256',kid:'fixture',use:'sig'};
const google='person@example.org',email='owner@example.org',account='ava1.ring.account.TEST';
const config={ownerEmail:google,clientID:'pilot',clientSecret:'fixture-secret',hmacKey:'test-hmac'};
const origin='https://test.example.org',form='application/x-www-form-urlencoded',json='application/json';
const eight=Date.parse('2026-12-30T16:00:00Z'),minute=60000;
const mac=message=>createHmac('sha256',config.hmacKey).update(message);
const sig=raw=>'sha256='+mac(raw).digest('hex');
const address=(time,id=account)=>'/ring/link?time='+time+'&nonce='+mac(time+':'+id).digest('base64url');
const cameras=['food','yard','front','sensor'];
const devices={
  data:cameras.map(id=>({type:'devices',id,attributes:{name:id},relationships:{
    capabilities:{data:{type:'device-capabilities',id:'c-'+id}}}})),
  included:cameras.map(id=>({type:'device-capabilities',id:'c-'+id,attributes:{
    ...(id==='sensor'?{}:{video:{codecs:['AVC']}}),motion_detection:{configurations:['enabled']}}})).reverse()
};
function harness(t,override={},aws=false) {
  const db=new DatabaseSync(':memory:');
  const calls=[];
  let nonce;
  const env={now:eight-minute,claims:{email:google,email_verified:true},devices};
  const googleRequest=async url=>{
    if(url.endsWith('/certs')) return Response.json({keys:[jwk]});
    const now=Math.floor(env.now/1000);
    const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
    const token=enc({alg:'RS256',kid:'fixture'})+'.'+enc({iss:'https://accounts.google.com',aud:'test',
      sub:'subject',exp:now+1000,iat:now,nonce,...env.claims});
    return Response.json({id_token:token+'.'+sign('RSA-SHA256',Buffer.from(token),privateKey).toString('base64url')});
  };
  const request=async(url,opts)=>{
    calls.push({url,opts});
    if(url==='https://oauth.ring.com/oauth/token') {
      const rotating=opts.body.get('grant_type')==='refresh_token';
      return Response.json({access_token:rotating?'renewed':'access-private',refresh_token:'refresh-private',expires_in:14400});
    }
    if(url==='https://api.amazonvision.com/v1/users/me')
      return Response.json({data:{type:'users',id:account,attributes:{email}}});
    if(url==='https://api.amazonvision.com/v1/accounts/me/app-integrations')
      return Response.json({data:{attributes:{status:opts.method==='PATCH'?(env.completed??'completed'):'awaiting'}}});
    if(url==='https://api.amazonvision.com/v1/devices?include=capabilities')
      return Response.json(env.devices);
    if(env.recording) return env.recording(url,opts);
    throw Error('Unexpected network destination');
  };
  const cfg={secret:randomBytes(32).toString('base64'),clientID:'test',clientSecret:'test',
    googleRequest,ringConfig:{...config,request},...override};
  const app=createApp({db,origin,...cfg,clock:()=>env.now});
  t.after(()=>{app.emit('close');db.close()});
  const rows=new Map(),queue=[];
  const store={
    async claim(){if(env.busy) throw Error('Busy'); return {data:env.blob}},
    async read(key){return rows.get(key)},
    async finish(lock,bytes,updates=[]){
      if(env.failed) throw Error('Failure');
      if(bytes) env.blob=bytes;
      for(const [key,value] of updates) rows.set(key,value);
    }
  };
  const run=event=>stagingHandler({origin,store,clock:()=>env.now,configuration:async()=>cfg,
    enqueue:aws==='analysis'?async id=>{if(env.queueDown) throw Error();queue.push(id)}:undefined})(event);
  async function send(url,{cookie='',raw,type=json,headers={}}={}) {
    if(aws) {
      // Simulate a fresh Lambda and SQLite connection for every HTTP request.
      const [rawPath,rawQueryString='']=url.split('?');
      const r=await run({version:'2.0',rawPath,rawQueryString,cookies:cookie.split('; '),
        headers:{host:'test.example.org','content-type':type,...headers},
        requestContext:{domainName:'test.example.org',http:{method:raw===undefined?'GET':'POST'}},
        isBase64Encoded:true,body:raw===undefined?'':Buffer.from(raw).toString('base64')});
      return {status:r.statusCode,headers:{...r.headers,Location:r.headers.location,
        'Set-Cookie':r.cookies?.length===1?r.cookies[0]:r.cookies},
        body:r.isBase64Encoded?Buffer.from(r.body,'base64'):r.body&&JSON.parse(r.body)};
    }
    const req=Readable.from(raw===undefined?[]:[Buffer.from(raw)]);
    Object.assign(req,{method:raw===undefined?'GET':'POST',url,headers:{host:'test.example.org',cookie,'content-type':type,...headers}});
    const res={headers:{},setHeader(k,v){this.headers[k]=v},writeHead(status,h){this.status=status;Object.assign(this.headers,h)},
      end(data){this.body=data&&JSON.parse(data)}};
    await app.listeners('request')[0](req,res);
    return res;
  }
  async function login(previous) {
    const start=await send('/auth/google');
    const params=new URL(start.headers.Location).searchParams;
    nonce=params.get('nonce');
    assert.equal(params.get('scope'),'openid email');
    const result=await send('/auth/callback?code=one&state='+params.get('state'),
      {cookie:[previous,start.headers['Set-Cookie'].split(';')[0]].filter(Boolean).join('; ')});
    if(result.headers.Location!=='/') return null;
    return result.headers['Set-Cookie'][1].split(';')[0];
  }
  const exchange=()=>send('/ring/token',{type:form,raw:'code=a%2Bb&client_id=pilot&extra=ok'});
  const redirect=async(id=account)=>{
    const res=await send(address(env.now,id));
    assert.equal(res.headers.Location,'/');
    assert.match(res.headers['Set-Cookie'],/HttpOnly; SameSite=Lax; Secure/);
    return res.headers['Set-Cookie'].split(';')[0];
  };
  const post=(url,cookie,data={},from=origin)=>send('/api/v1/'+url,{cookie,raw:JSON.stringify(data),headers:{origin:from,'x-telltail':'1'}});
  const session=async cookie=>(await send('/api/v1/session',{cookie})).body;
  const diary=async cookie=>(await send('/api/v1/diary',{cookie})).body;
  async function link(){
    assert.equal((await exchange()).status,200);
    const cookie=await redirect()+'; '+await login();
    const {challenge}= (await session(cookie)).linking;
    const result=await post('ring/confirm',cookie,{challenge});
    assert.equal(result.status,200);
    return cookie;
  }
  async function choose(cookie,device='food'){
    const {revision}=await diary(cookie);
    return post('diary',cookie,{revision,command:{action:'camera',device}});
  }
  const event=({at=env.now,source='food',owner=account,type='motion_detected',id='event-'+at,rid='req-'+at}={})=>{
    const raw=JSON.stringify({meta:{version:'1.1',account_id:owner,request_id:rid},
      data:{id,type,attributes:{source,timestamp:at,sub_type:'human'}}},null,1);
    return send('/ring/webhook',{raw,headers:{'x-signature':sig(raw)}});
  };
  return {env,calls,db,send,login,exchange,redirect,post,session,diary,link,choose,event,queue,rows,
    broker:analysisJob=>run({analysisJob})};
}

test('AWS pilot keeps Google, Ring and camera state across cold starts and never acknowledges a failed write',async t=>{
  const h=harness(t,{},true);
  assert.equal((await h.send('/auth/example',{raw:'{}'})).status,404);
  assert.equal((await h.send('/Local/ring-staging.sqlite')).status,404);
  assert.equal((await h.send('/ring/webhook',{raw:'{}'})).status,401);
  assert.equal((await h.send('/api/v1/diary',{headers:{host:'attacker.invalid'}})).status,403);
  assert.match((await h.send('/')).body.toString(),/Telltail/);
  assert.equal(h.env.blob,undefined);
  const cookie=await h.link();
  assert.equal((await h.choose(cookie)).status,200);
  assert.equal((await h.diary(cookie)).selectedCamera,'food');
  const motion={at:eight+minute};
  h.env.now=motion.at;
  h.env.busy=true;
  assert.equal((await h.event(motion)).status,503);
  h.env.busy=false;
  h.env.failed=true;
  assert.equal((await h.event(motion)).status,503);
  h.env.failed=false;
  assert.equal((await h.diary(cookie)).ringTest.lastMotion,null);
  assert.equal((await h.event(motion)).status,200);
  const d=await h.diary(cookie);
  assert.equal(d.ringTest.lastMotion,new Date(motion.at).toISOString());
  assert.ok(d.meals.every(m=>!m.alert && !m.monitored));
  assert.doesNotMatch(h.env.blob.toString(),/access-private|refresh-private|example.org|food|ava1.ring.account/);
  assert.equal(h.calls.length,5);
  h.env.blob[32]^=1;
  assert.equal((await h.send('/api/v1/diary',{cookie})).status,503);
});

test('staging requires HTTPS, credentials and a verified, allowlisted Google account',async t=>{
  for(const opt of [{origin:'http://localhost'},{ringConfig:config,demo:true,origin:'https://localhost'},{ringConfig:{}}])
    assert.throws(()=>harness(t,opt));
  const h=harness(t);
  h.env.claims.email_verified=false;
  assert.equal(await h.login(),null);
  h.env.claims={email:'different@example.org',email_verified:true};
  assert.equal(await h.login(),null);
  assert.equal((await h.post('ring/confirm','')).status,401);
  assert.equal((await h.send('/ring/token',{type:form,raw:'client_id=wrong&code=a'})).status,403);
  assert.equal((await h.send('/ring/token',{type:form,raw:'client_id=pilot&code=a&code=b'})).status,400);
  assert.equal((await h.send('/ring/token',{raw:'{}'})).status,415);
  assert.equal(h.calls.length,0);
  const normal=harness(t,{ringConfig:undefined});
  assert.equal((await normal.exchange()).status,403);
  assert.equal((await normal.event()).status,403);
  assert.equal(normal.calls.length,0);
});
test('form grant, verified callback and explicit confirmation activate only shared camera devices',async t=>{
  const h=harness(t);
  await Promise.all([h.exchange(),h.exchange()]);
  assert.equal(h.calls.length,2);
  assert.equal(h.calls[0].opts.body.get('code'),'a+b');
  assert.equal(h.calls[0].opts.body.get('client_secret'),config.clientSecret);
  assert.equal(h.calls[0].opts.body.get('grant_type'),'authorization_code');
  const handle=await h.redirect();
  assert.deepEqual(await h.session(handle),{signedIn:false,demo:false,linking:true});
  const cookie=handle+'; '+await h.login();
  const {linking}=await h.session(cookie);
  assert.equal(linking.ringEmail,email);
  assert.equal(linking.googleEmail,google);
  assert.equal((await h.post('ring/confirm',cookie,{challenge:'other'})).status,400);
  assert.equal((await h.post('ring/confirm',cookie,linking,'https://other.example')).status,403);
  assert.equal(h.calls.length,2);
  assert.equal((await h.post('ring/confirm',cookie,linking)).status,200);
  assert.equal((await h.post('ring/confirm',cookie,linking)).status,400);
  assert.equal(h.calls.length,5);
  assert.equal(h.calls[2].opts.method,'POST');
  assert.deepEqual(JSON.parse(h.calls[2].opts.body),{nonce:mac(h.env.now+':'+account).digest('base64url')});
  assert.equal(h.calls[3].opts.method,'PATCH');
  assert.deepEqual(JSON.parse(h.calls[3].opts.body),{status:'completed'});
  for(const [i,{opts}] of h.calls.entries()){
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers.Hardware_Id,h.calls[0].opts.headers.Hardware_Id);
    assert.equal(opts.headers['User-Agent'],'Telltail/0.1');
    if(i) assert.equal(opts.headers.Authorization,'Bearer access-private');
  }
  const d=await h.diary(cookie);
  assert.deepEqual(d.ringTest,{linked:true,lastMotion:null});
  assert.deepEqual(d.cameras.map(c=>c.id),['food','yard','front']);
  assert.equal(d.selectedCamera,null);
  assert.equal((await h.choose(cookie,'sensor')).status,403);
  const blob=h.db.prepare('SELECT body FROM ring_staging').get().body;
  for(const value of [JSON.stringify(d),Buffer.from(blob).toString()])
    assert.doesNotMatch(value,/access-private|refresh-private|owner@example|ava1.ring.account|fixture-secret/);
});
test('expired, future, cross-account and cancelled requests cannot claim credentials',async t=>{
  const h=harness(t);
  await h.exchange();
  const sid=await h.login();
  const now=h.env.now;
  for(const url of [address(now-600000),address(now+1),address(now)+'&time='+now,'/ring/link?time='+now])
    assert.equal((await h.send(url)).status,400);
  const wrong=sid+'; '+await h.redirect('other');
  assert.equal((await h.session(wrong)).linking.expired,true);
  const cookie=sid+'; '+await h.redirect();
  const {linking}=await h.session(cookie);
  assert.equal((await h.post('ring/cancel',cookie)).status,200);
  assert.equal((await h.post('ring/confirm',cookie,linking)).status,400);
  assert.equal(h.calls.length,2);
  const second=harness(t);
  await second.exchange();
  const other=await second.login()+'; '+await second.redirect();
  second.env.now+=600000;
  assert.equal((await second.session(other)).linking.expired,true);
});
test('an incomplete activation is never reported as linked',async t=>{
  const h=harness(t);
  h.env.completed='awaiting';
  await h.exchange();
  const cookie=await h.login()+'; '+await h.redirect();
  assert.equal((await h.post('ring/confirm',cookie,(await h.session(cookie)).linking)).status,502);
  assert.equal((await h.diary(cookie)).ringTest.linked,false);
  assert.equal(h.calls.length,4);
});
test('a failed discovery after activation can be retried without another grant',async t=>{
  const h=harness(t);
  h.env.devices={};
  const cookie=await h.link();
  const diary=await h.diary(cookie);
  assert.equal(diary.ringTest.linked,true);
  assert.deepEqual(diary.cameras,[]);
  h.env.devices=devices;
  assert.equal((await h.post('ring/refresh',cookie)).status,200);
  assert.equal((await h.diary(cookie)).cameras.length,3);
  assert.equal(h.calls.filter(c=>c.url.includes('oauth.ring.com')).length,1);
});
test('webhook requires the original signed bytes, limits body size and handles malformed deliveries',async t=>{
  const h=harness(t);
  const send=(raw,signed=raw)=>h.send('/ring/webhook',{raw,headers:{'x-signature':sig(signed)}});
  assert.equal((await send('{} ','{}')).status,401);
  assert.equal((await send('not json')).status,400);
  assert.equal((await send('{}')).status,400);
  assert.equal((await send('x'.repeat(65537))).status,413);
  assert.equal((await h.send('/ring/webhook',{raw:'{}'})).status,401);
  assert.equal((await h.event()).status,200);
  assert.equal(h.calls.length,0);
});
test('only unique selected motion in a dry window updates the test, with no media, verdicts or alerts',async t=>{
  const h=harness(t);
  const cookie=await h.link();
  await h.choose(cookie);
  h.env.now=eight+11*60*minute;
  const last=async()=>(await h.diary(cookie)).ringTest.lastMotion;
  for(const p of [{at:eight-1},{at:eight+60*minute},{at:eight+360*minute},{at:eight+600*minute},
    {at:eight,source:'front'},{at:eight,type:'button_press'},{at:eight,owner:'other'}])
    assert.equal((await h.event(p)).status,200);
  assert.equal(await last(),null);
  const first={at:eight,id:'same',rid:'first'};
  for(const p of [first,first,{...first,rid:'new',at:eight+minute},{...first,id:'new',at:eight+minute}])
    assert.equal((await h.event(p)).status,200);
  assert.equal(await last(),new Date(eight).toISOString());
  const lunch=eight+300*minute;
  await h.event({at:lunch});
  assert.equal(await last(),new Date(lunch).toISOString());
  const diary=await h.diary(cookie);
  assert.ok(diary.meals.every(m=>!m.monitored && !m.alert));
  assert.deepEqual(diary.visits,[]);
  assert.equal(h.calls.length,5);
  await h.choose(cookie,'front');
  assert.equal(await last(),null);
});
test('device withdrawal pauses selection, refresh rotates the token, unlink clears access',async t=>{
  const h=harness(t);
  const cookie=await h.link();
  await h.choose(cookie);
  h.env.now=eight+300*minute;
  await h.event({type:'device_removed'});
  assert.equal((await h.diary(cookie)).selectedCamera,null);
  assert.equal((await h.choose(cookie)).status,403);
  assert.equal((await h.post('ring/refresh',cookie)).status,200);
  assert.equal(h.calls.at(-2).opts.body.get('refresh_token'),'refresh-private');
  assert.equal(h.calls.at(-1).opts.headers.Authorization,'Bearer renewed');
  assert.equal((await h.choose(cookie)).status,200);
  await h.event({type:'app_integration_removed',source:account});
  assert.equal((await h.diary(cookie)).ringTest.linked,false);
  assert.equal(h.db.prepare('SELECT COUNT(*) AS n FROM ring_staging').get().n,0);
  assert.equal((await h.post('ring/refresh',cookie)).status,403);
  assert.equal((await h.event()).status,200);
  assert.deepEqual((await h.diary(cookie)).cameras,[]);
});

const second={sub:'second',email:'fixture.member@gmail.com',email_verified:true};
const share={action:'share',email:second.email};
const schedule={breakfast:480,lunch:1080,monitoring:300,grace:60};
const legacyContext='telltail:pilot:v1:test.example.org';
const homeState=(key,blob)=>key.open(blob.subarray(8),'telltail:home:v1:test.example.org');

const route='ring/check-recording';
test('one owner-confirmed Tuanz Cam attempt accepts Ring timing variation and rejects replays',async t=>{
  for(const [version,status] of [[3,200],[3,301],[3,303],[4,301],[4,303],[5,301],[5,303],[6,301],[6,303]]) {
    const durationOnly=version===4;
    const secret=randomBytes(32).toString('base64'),key=vault(secret);
    const h=harness(t,{secret},true);
    h.env.devices=structuredClone(devices);
    h.env.devices.data[0].attributes.name='Tuanz Cam';
    const owner=await h.link();
    await h.choose(owner);
    await h.post('household',owner,share);
    const prior=homeState(key,h.env.blob),row=prior.household[0],context='household:'+row.id;
    const home=key.open(Buffer.from(row.body,'base64'),context);
    row.body=key.seal({...home,recordingCheckUsed:true,recordingDiagnosticsUsed:true,
      recordingCheckVersion:version,hostnameCheckUsed:true},context).toString('base64');
    h.env.blob=Buffer.concat([Buffer.from('TT-HOME1'),key.seal(prior,'telltail:home:v1:test.example.org')]);
    h.env.now=eight;
    await h.event();
    h.env.now+=minute;
    const {check}= (await h.diary(owner)).ringTest;
    const offer={challenge:check.challenge};
    assert.equal(check.durationOnly,durationOnly?true:undefined);
    assert.match(offer.challenge,/^[\w-]{43}$/);
    h.env.claims=second;
    const member=await h.login();
    h.calls.length=0;
    assert.equal((await h.post(route,member,offer)).status,403);
    const oldChallenge=hash(JSON.stringify(['recording-diagnostics-v'+version,home.id,eight-minute,
      (await h.diary(owner)).revision,hash(JSON.stringify([account,'food','event-'+eight])),eight]));
    assert.equal((await h.post(route,owner,{challenge:oldChallenge})).status,409);
    assert.equal((await h.post(route,owner,{...offer,durationOnly:false})).status,409);
    assert.equal((await h.post('ring/check-hostname',owner,offer)).status,409);
    assert.equal(h.calls.length,0);
    const location='https://download-us-east-1.prod.phoenix.devices.amazon.dev/v1/download?security_token=fixture-only';
    let canceled=false;
    h.env.recording=(url,opts)=>{
      if(url===location) {
        assert.equal(opts.method,'GET');
        assert.equal(opts.headers,undefined);
        assert.equal(opts.body,undefined);
        assert.equal(opts.credentials,'omit');
        if(durationOnly) return {status:200,headers:new Headers({'x-media-length':'4998',
          'x-media-duration':'5001',location,'x-media-timestamp':String(eight)}),body:{
          async cancel(){canceled=true},getReader(){throw Error('unexpected read')}
        }};
        return new Response(container(),{headers:{'content-type':'video/mp4',
          'x-media-timestamp':String(version>=5?eight+13:eight),...(version>=5?{'x-media-duration':'5050'}:{})}});
      }
      if(opts.method==='GET') return Response.json({data:[{type:'history-events',id:'recording-a',
        attributes:{event_type:'motion',start:eight-4000,end:eight+30000},
        relationships:{source:{data:{type:'devices',id:'food'}}}}]});
      const saved=homeState(key,h.env.blob).household[0];
      assert.deepEqual(key.open(Buffer.from(saved.body,'base64'),context),
        {...home,member:{...home.member,subject:key.account(home.realm+':second')},
          recordingCheckUsed:true,recordingDiagnosticsUsed:true,recordingCheckVersion:7,hostnameCheckUsed:true});
      assert.equal(url,'https://api.amazonvision.com/v1/devices/food/media/video/download');
      assert.equal(opts.redirect,'manual');
      assert.deepEqual(JSON.parse(opts.body),{timestamp:eight,duration:5000,audio_options:{audio_enabled:true}});
      return new Response(container(),{status,headers:{'content-type':'video/mp4',
        'x-media-timestamp':String(eight),location}});
    };
    const result=await h.post(route,owner,offer);
    if(status===301) assert.deepEqual(result.body,{error:'Ring returned HTTP 301. This redirect was blocked.'});
    else if(durationOnly) {
      assert.equal(canceled,true);
      assert.equal(result.status,200);
      assert.match(result.headers['cache-control'],/no-store/);
      assert.deepEqual(result.body,{requestedMs:5000,mediaLengthMs:4998,mediaDurationMs:5001});
      assert.deepEqual((await h.diary(owner)).visits,[]);
    }
    else {
      assert.equal(result.status,200);
      assert.deepEqual(result.body,{requestedMs:5000,videoTracks:1,audioTracks:1,
        ...(version>=5?{reportedMs:5050}:{})});
      assert.deepEqual((await h.diary(owner)).visits,[]);
    }
    assert.equal((await h.post(route,owner,offer)).status,409);
    await h.event();
    h.env.now+=minute;
    const after=(await h.diary(owner)).ringTest;
    assert.equal(after.check,undefined);
    assert.equal(after.hostnameCheck,undefined);
    assert.deepEqual(h.calls.map(c=>c.opts.method),status===303?['GET','POST','GET']:['GET','POST']);
  }
});

async function recordingFixture(t) {
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=harness(t,{secret},true),owner=await h.link();
  await h.choose(owner);
  h.env.now=eight;
  await h.event();
  h.calls.length=0;
  assert.equal((await h.diary(owner)).ringTest.check,undefined);
  h.env.now+=10000;
  const offer=(await h.diary(owner)).ringTest.check;
  assert.match(offer.challenge,/^[\w-]{43}$/);
  const marker=()=>{
    const row=homeState(key,h.env.blob).household[0];
    return key.open(Buffer.from(row.body,'base64'),'household:'+row.id).recordingCheckUsed;
  };
  h.env.recording=(url,opts)=>{
    if(url==='https://api.amazonvision.com/v1/history/devices/food/events?event_types=motion') {
      return Response.json({data:[{type:'history-events',id:'ring-recording-1',attributes:{
        event_type:'motion',start:eight-5000,end:eight+30000},relationships:{source:{data:{type:'devices',id:'food'}}}}]});
    }
    assert.equal(url,'https://api.amazonvision.com/v1/devices/food/media/video/download');
    assert.equal(marker(),true);
    assert.deepEqual(JSON.parse(opts.body),{timestamp:eight,duration:5000,audio_options:{audio_enabled:true}});
    if(h.env.lost) throw Error('private provider failure');
    return new Response(container(),{headers:{'content-type':'video/mp4','x-media-timestamp':String(eight)}});
  };
  return {...h,owner,offer,marker};
}

test('only explicit owner confirmation spends the household recording check, even across cold starts',async t=>{
  const h=await recordingFixture(t);
  const {owner,offer}=h;
  const before=await h.diary(owner);
  await h.post('household',owner,share);
  h.env.claims=second;
  const member=await h.login();
  assert.ok(member);
  assert.equal((await h.diary(member)).ringTest,undefined);
  assert.equal((await h.post(route,member,offer)).status,403);
  assert.equal((await h.post(route,'',offer)).status,401);
  assert.equal((await h.post(route,owner,offer,'https://other.invalid')).status,403);
  assert.equal((await h.send('/api/v1/'+route,{cookie:owner,headers:{origin},raw:JSON.stringify(offer)})).status,403);
  assert.equal((await h.send('/api/v1/'+route,{cookie:owner})).status,404);
  for(const invalid of [{},{challenge:'forged'},{...offer,device:'yard'},{...offer,durationMs:60000}])
    assert.equal((await h.post(route,owner,invalid)).status,409);
  assert.equal(h.calls.length,0);
  assert.equal(h.marker(),undefined);
  const result=await h.post(route,owner,offer);
  assert.equal(result.status,200);
  assert.deepEqual(result.body,{requestedMs:5000,videoTracks:1,audioTracks:1});
  assert.match(result.headers['cache-control'],/no-store/);
  assert.equal(h.marker(),true);
  const after=await h.diary(owner);
  delete before.ringTest.check;
  assert.deepEqual(after,before);
  assert.equal((await h.post(route,owner,offer)).status,409);
  await h.event();
  h.env.now+=minute;
  assert.equal((await h.diary(owner)).ringTest.check,undefined);
  assert.deepEqual(h.calls.map(c=>c.opts.method),['GET','POST']);
});

test('unmatched or overlapping history leaves the one download available without automatic retries',async t=>{
  const h=await recordingFixture(t);
  const original=h.env.recording;
  for(const ambiguous of [false,true]) {
    h.env.recording=async (...args)=>{
      const {data:[item]}=await (await original(...args)).json();
      return Response.json({data:ambiguous?[item,{...item,id:'another'}]:[]});
    };
    const response=await h.post(route,h.owner,h.offer);
    assert.equal(response.status,422);
    assert.match(response.body.error,ambiguous?/Several recordings/:/No matching camera motion/);
    assert.equal(h.marker(),undefined);
    assert.deepEqual((await h.diary(h.owner)).ringTest.check,h.offer);
  }
  assert.deepEqual(h.calls.map(c=>c.opts.method),['GET','GET']);
  h.env.recording=original;
  assert.equal((await h.post(route,h.owner,h.offer)).status,200);
  assert.deepEqual(h.calls.map(c=>c.opts.method),['GET','GET','GET','POST']);
});

test('a failed durable write prevents the download and an uncertain media outcome cannot be replayed',async t=>{
  const h=await recordingFixture(t);
  h.env.failed=true;
  assert.equal((await h.post(route,h.owner,h.offer)).status,503);
  assert.equal(h.marker(),undefined);
  assert.deepEqual(h.calls.map(c=>c.opts.method),['GET']);
  h.env.failed=false;
  h.env.lost=true;
  const failure=await h.post(route,h.owner,h.offer);
  assert.equal(failure.status,502);
  assert.doesNotMatch(JSON.stringify(failure.body),/private|provider|food|event-/);
  assert.equal(h.marker(),true);
  assert.equal((await h.post(route,h.owner,h.offer)).status,409);
  assert.deepEqual(h.calls.map(c=>c.opts.method),['GET','GET','POST']);
});

test('a newer motion, camera switch, expired token or disconnect invalidates the reviewed event',async t=>{
  for(const change of [
    async h=>{await h.event();h.env.now+=minute},
    h=>h.choose(h.owner,'yard'),
    async h=>{h.env.now+=4*60*minute;h.owner=await h.login();
      assert.deepEqual((await h.diary(h.owner)).ringTest.check,{refresh:true})},
    h=>h.event({type:'app_integration_removed',source:account})
  ]) {
    const h=await recordingFixture(t);
    await change(h);
    assert.equal((await h.post(route,h.owner,h.offer)).status,409);
    assert.equal(h.calls.length,0);
    assert.equal(h.marker(),undefined);
  }
});

function oldPilot(key) {
  const realm=ringRealm(config),owner=key.account(realm+':subject');
  const profile={...blank(),name:'Tuanzi',schedule,
    trackingSince:new Date(eight-2*minute).toISOString(),
    link:{account,selected:'food',cameras:[{id:'food',name:'Test camera'}]},
    visits:[{id:'first',activity:'DRINKING',summary:'A drink.',intake:[],
      start:new Date(eight).toISOString(),end:new Date(eight+5000).toISOString()}]};
  const grant={owner,account,linkedAt:eight-3*minute,
    creds:{token:'prior',refresh:'private',expiresAt:eight+900000,hardwareID:'fixture'},
    receipts:[{at:eight,source:hash('food'),requestID:hash('req-'+eight),id:'previous'}]};
  return {sessions:[{owner,digest:hash(realm+'old-session'),idle:eight+60*minute,expiry:eight+120*minute}],
    diaries:[{owner,revision:9,body:key.seal(profile,owner+':9').toString('base64')}],
    ring_staging:[{owner,realm,body:key.seal(grant,realm+':'+owner).toString('base64')}]};
}

test('a legacy pilot upgrades exactly once without relinking, resetting settings or losing receipts',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=harness(t,{secret},true),old=oldPilot(key);
  h.env.now=eight+minute;
  h.env.blob=key.seal(old,legacyContext);
  const previous=h.env.blob,cookie='__Host-telltail=old-session';
  h.env.failed=true;
  assert.equal((await h.send('/api/v1/diary',{cookie})).status,503);
  assert.deepEqual(h.env.blob,previous);
  h.env.failed=false;
  const d=await h.diary(cookie);
  assert.equal(d.access,'owner');
  assert.equal(d.name,'Tuanz');
  assert.equal(d.revision,9);
  assert.equal(d.selectedCamera,'food');
  assert.equal(d.visits[0].summary,'A drink.');
  assert.equal(d.ringTest.lastMotion,new Date(eight).toISOString());
  assert.deepEqual(d.schedule,schedule);
  assert.throws(()=>key.open(h.env.blob,legacyContext));
  const data=homeState(key,h.env.blob);
  const id=data.household[0].id;
  assert.match(id,/^home_/);
  assert.notEqual(id,old.diaries[0].owner);
  assert.equal(data.diaries[0].owner,id);
  assert.equal(data.ring_staging[0].owner,id);
  const grant=key.open(Buffer.from(data.ring_staging[0].body,'base64'),ringRealm(config)+':'+id);
  assert.equal(grant.creds.refresh,'private');
  assert.equal(grant.owner,undefined);
  assert.equal((await h.event({rid:'req-'+eight})).status,200);
  assert.equal((await h.diary(cookie)).ringTest.lastMotion,d.ringTest.lastMotion);
  assert.equal((await h.event()).status,200);
  assert.equal((await h.diary(await h.login())).ringTest.lastMotion,new Date(h.env.now).toISOString());
  assert.equal(h.calls.length,0);
  assert.equal(homeState(key,h.env.blob).household[0].id,id);
});

test('ambiguous or mismatched legacy state stays untouched',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=harness(t,{secret},true);
  for(const broken of [
    x=>x.ring_staging[0].owner='other',
    x=>x.diaries.push({...x.diaries[0],owner:'other'}),
    x=>x.ring_staging[0].realm='other',
    x=>x.diaries[0].body='corrupt',
    x=>x.ring_staging=[]
  ]) {
    const before=oldPilot(key);
    broken(before);
    const bytes=key.seal(before,legacyContext);
    h.env.blob=bytes;
    assert.equal((await h.send('/api/v1/session')).status,503);
    assert.deepEqual(h.env.blob,bytes);
  }
  assert.equal(h.calls.length,0);
});

test('the second Google login can edit only the shared meal schedule, including the webhook window',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=harness(t,{secret},true),owner=await h.link();
  await h.choose(owner);
  const before=await h.diary(owner);
  const id=homeState(key,h.env.blob).household[0].id;
  assert.equal((await h.post('household',owner,share)).status,200);
  h.env.claims=second;
  const member=await h.login();
  assert.ok(member && member!==owner);
  const shared=await h.diary(member);
  assert.equal(shared.access,'member');
  assert.deepEqual(shared.meals,before.meals);
  assert.equal(shared.selectedCamera,null);
  assert.deepEqual(shared.cameras,[]);
  assert.doesNotMatch(JSON.stringify(shared),/example.org|gmail.com|ava1.ring|yard|lastMotion/);
  const edit={revision:shared.revision,command:{action:'schedule',schedule,name:'Different',timeZone:'UTC',device:'yard'}};
  assert.equal((await h.post('diary',member,edit)).status,200);
  assert.equal((await h.post('diary',member,edit)).status,409);
  const updated=await h.diary(owner);
  assert.deepEqual(updated.schedule,schedule);
  assert.equal(updated.name,before.name);
  assert.equal(updated.timeZone,before.timeZone);
  assert.equal(updated.selectedCamera,'food');
  h.env.now=eight+11*60*minute;
  await h.event({at:eight+5*60*minute});
  assert.equal((await h.diary(owner)).ringTest.lastMotion,null);
  await h.event();
  assert.equal((await h.diary(owner)).ringTest.lastMotion,new Date(h.env.now).toISOString());
  const state=homeState(key,h.env.blob);
  assert.deepEqual(state.diaries.map(row=>row.owner),[id]);
  assert.equal(state.ring_staging[0].owner,id);
  assert.doesNotMatch(JSON.stringify(state),/fixture.member|gmail.com|access-private/);
  assert.equal(h.calls.length,5);
});

test('members cannot change cameras, profile or sharing, or inspect or approve a pending Ring link',async t=>{
  const h=harness(t);
  const owner=await h.login();
  assert.equal((await h.send('/api/v1/household')).status,401);
  assert.equal((await h.post('household',owner,share,'https://wrong.example')).status,403);
  for(const email of [google,'','@gmail.com','bad','a@example.org','a@gmail.com,b@gmail.com'])
    assert.equal((await h.post('household',owner,{...share,email})).status,422);
  const result=await h.post('household',owner,share);
  assert.equal(result.status,200);
  assert.equal((await h.post('household',owner,{...share,email:'third@gmail.com'})).status,409);
  h.env.claims=second;
  const member=await h.login();
  assert.ok(member);
  assert.equal((await h.send('/api/v1/household',{cookie:member})).status,403);
  assert.equal((await h.post('household',member,{action:'remove',id:result.body.member.id})).status,403);
  for(const action of ['preferences','camera','log'])
    assert.equal((await h.post('diary',member,{revision:0,command:{action}})).status,403);
  await h.exchange();
  assert.equal((await h.send(address(h.env.now),{cookie:member})).status,403);
  const link=await h.redirect(),cookie=member+'; '+link;
  assert.deepEqual(await h.session(cookie),{signedIn:true,demo:false});
  for(const path of ['ring/confirm','ring/refresh','ring/cancel'])
    assert.equal((await h.post(path,cookie)).status,403);
  await h.send('/auth/logout',{cookie,raw:'{}',headers:{origin,'x-telltail':'1'}});
  assert.equal((await h.session(member)).signedIn,false);
  assert.equal((await h.session(owner+'; '+link)).linking.googleEmail,google);
  assert.equal(h.calls.length,2);
});

test('only the verified primary address can join and removing access invalidates all existing sessions',async t=>{
  const h=harness(t,{},true);
  const owner=await h.login();
  h.env.claims=second;
  assert.equal(await h.login(),null);
  const {member}=(await h.post('household',owner,share)).body;
  for(const patch of [{email_verified:false},{email:'fixturemember@gmail.com'},{email:undefined},{sub:'subject'}]){
    h.env.claims={...second,...patch};
    assert.equal(await h.login(),null);
  }
  h.env.claims={...second,email:second.email.toUpperCase()};
  const a=await h.login(),b=await h.login();
  assert.ok(a && b);
  h.env.claims={...second,sub:'replacement'};
  assert.equal(await h.login(),null);
  const remove={action:'remove',id:member.id};
  assert.equal((await h.post('household',owner,remove)).status,200);
  h.env.claims=second;
  assert.equal(await h.login(),null);
  await h.post('household',owner,share);
  assert.equal((await h.post('household',owner,remove)).status,409);
  for(const cookie of [a,b]) {
    assert.equal((await h.session(cookie)).signedIn,false);
    assert.equal((await h.send('/api/v1/diary',{cookie})).status,401);
  }
  assert.ok(await h.login());
  h.env.claims={...second,email:'outside@gmail.com'};
  assert.equal(await h.login(owner),null);
  assert.equal((await h.session(owner)).signedIn,false);
});

test('owner-only hostname diagnostic consumes one attempt without reading media or following any redirect',async t=>{
  const path='ring/check-hostname';
  const signed='https://Download-Region.media.example.org/v1/download?security_token=private-value';
  for(const [status,location,expected] of [
    [303,signed,'download-region.media.example.org'],
    [303,'https://download-us-west-2.ring.com/v1/download?security_token=private-value','download-us-west-2.ring.com'],
    [303,'http://other.example.org/path?secret'],
    [303,'https://user:secret@download.example.org/path'],
    [303,'https://127.0.0.1/path'],
    [303,'https://example.org:8080/path'],
    [303,'/private-path'],
    [303,null],
    [200,signed],[302,signed],[403,signed]
  ]) {
    const secret=randomBytes(32).toString('base64'),key=vault(secret);
    const h=harness(t,{secret},true);
    h.env.devices=structuredClone(devices);
    h.env.devices.data[0].attributes.name='Tuanz Cam';
    const owner=await h.link();
    await h.choose(owner);
    await h.post('household',owner,share);
    h.env.claims=second;
    const member=await h.login();
    h.env.now=eight;
    await h.event();
    h.env.now+=minute;
    const original=(await h.diary(owner)).ringTest;
    assert.equal(original.hostnameCheck,undefined);
    const prior=homeState(key,h.env.blob),row=prior.household[0],context='household:'+row.id;
    const home={...key.open(Buffer.from(row.body,'base64'),context),
      recordingCheckUsed:true,recordingDiagnosticsUsed:true,recordingCheckVersion:3};
    row.body=key.seal(home,context).toString('base64');
    h.env.blob=Buffer.concat([Buffer.from('TT-HOME1'),key.seal(prior,'telltail:home:v1:test.example.org')]);
    const before=await h.diary(owner);
    const offer=before.ringTest.hostnameCheck;
    assert.equal(before.ringTest.check,undefined);
    assert.match(offer.challenge,/^[\w-]{43}$/);
    assert.equal((await h.diary(member)).ringTest,undefined);
    h.calls.length=0;
    assert.equal((await h.post(path,'',offer)).status,401);
    assert.equal((await h.post(path,member,offer)).status,403);
    assert.equal((await h.post(path,owner,offer,'https://other.invalid')).status,403);
    assert.equal((await h.post(path,owner,{...offer,device:'yard'})).status,409);
    assert.equal((await h.post(path,owner,original.check)).status,409);
    assert.equal((await h.post(route,owner,offer)).status,409);
    assert.equal(h.calls.length,0);
    let cancelled=false,read=false;
    h.env.recording=(url,opts)=>{
      if(url==='https://api.amazonvision.com/v1/history/devices/food/events?event_types=motion')
        return Response.json({data:[{type:'history-events',id:'fixture-motion',attributes:{
          event_type:'motion',start:eight-5000,end:eight+30000},relationships:{source:{data:{type:'devices',id:'food'}}}}]});
      const saved=homeState(key,h.env.blob).household[0];
      assert.deepEqual(key.open(Buffer.from(saved.body,'base64'),context),{...home,hostnameCheckUsed:true,recordingCheckVersion:7});
      assert.equal(url,'https://api.amazonvision.com/v1/devices/food/media/video/download');
      assert.equal(opts.redirect,'manual');
      assert.deepEqual(JSON.parse(opts.body),{timestamp:eight,duration:1000,audio_options:{audio_enabled:false}});
      return {status,headers:new Headers(location?{location}:{}),body:{
        cancel(){cancelled=true},getReader(){read=true;throw Error('private-media')}
      }};
    };
    const outcome=await h.post(path,owner,offer);
    assert.equal(outcome.status,expected?200:502);
    assert.equal(cancelled,true);
    assert.equal(read,false);
    assert.match(outcome.headers['cache-control'],/no-store/);
    if(expected) assert.deepEqual(outcome.body,{hostname:expected});
    assert.doesNotMatch(JSON.stringify(outcome.body),/https|security_token|private|secret|v1\/download/);
    assert.equal((await h.post(path,owner,offer)).status,409);
    assert.equal((await h.post(route,owner,original.check)).status,409);
    delete before.ringTest.hostnameCheck;
    assert.deepEqual(await h.diary(owner),before);
    assert.deepEqual(h.calls.map(c=>c.opts.method),['GET','POST']);
  }
});

// Synthetic first-party boundaries. No live access, recordings, keys or SDK.
async function pilot(t) {
  const h=harness(t,{},'analysis'),e=h.env;
  e.devices=structuredClone(devices);
  e.devices.data[0].attributes.name='Tuanz Cam';
  const cookie=await h.link();
  await h.choose(cookie);
  const diary=()=>h.diary(cookie);
  const mode=async mode=>{
    const {revision,analysis:{version}}=await diary();
    return (await h.post('analysis',cookie,{mode,revision,version})).status;
  };
  const arm=async()=>{assert.equal(await mode('once'),200)};
  const motion=async(at=eight)=>{
    e.now=at;
    e.at=at;
    assert.equal((await h.event()).status,200);
    e.now+=75000;
    return h.queue.at(-1);
  };
  const target='https://download-us-east-1.prod.phoenix.devices.amazon.dev/v1/download?security_token=temporary';
  const count={history:0,get:0,uploads:0,paid:0,deletes:0,saves:0};
  e.recording=async(url,options)=>{
    if(url.includes('/history/')) {
      count.history++;
      const history={type:'history-events',id:e.historyID??'recording',attributes:{
        event_type:'motion',start:e.at,end:e.at+(e.length??33000)},
        relationships:{source:{data:{type:'devices',id:'food'}}}};
      return Response.json({data:e.noHistory?[]:[history]});
    }
    if(url.endsWith('/configurations')) return Response.json({data:{type:'device-configurations',
      attributes:{image_enhancements:{privacy_zones:e.zones===undefined?[]:e.zones}}}});
    if(url.endsWith('/download')) {
      e.download=JSON.parse(options.body);
      return new Response(null,{status:e.readiness?.shift()??e.ringStatus??303,headers:{location:target}});
    }
    throw Error();
  };
  const request=async(url,o)=>{
    if(url===target) {
      count.get++;
      e.getOptions=o;
      await e.downloading?.();
      return new Response(container(),{headers:{'content-type':'video/mp4',...(e.noLength?{}:{'x-media-length':String(e.download.duration)}),
        'x-media-timestamp':String(e.download.timestamp+(e.offset??0))}});
    }
    if(url.startsWith('https://api.openai.com/v1/')) assert.equal(o.headers.Authorization,'Bearer wif-test');
    if(url==='https://api.openai.com/v1/files') {
      count.uploads++;
      e.form=o.body;
      if(e.uploadLost) throw Error();
      await e.uploading?.();
      return Response.json({id:'file-synthetic'});
    }
    if(url.endsWith('/files/file-synthetic') && o.method==='DELETE') {
      count.deletes++;
      return Response.json({deleted:!e.cleanupFailed});
    }
    if(url==='https://api.openai.com/v1/responses') {
      count.paid++;
      e.body=JSON.parse(o.body);
      if(e.lost) throw Error();
      await e.processing?.();
      if(e.reject) return new Response(null,{status:e.reject});
      const visits=e.visits??[{from:0,to:30,station:'dispenser',activity:'EATING_DRY',clearIntake:false,intakeSeconds:[],
        sound:'dry_clicks',soundSeconds:[1,21],headDown:[{from:0,to:12},{from:16,to:28}],summary:'She ate kibble.'}];
      return Response.json({status:'completed',usage:e.noUsage?undefined:{
        input_tokens:e.input??10000,output_tokens:500,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}
      },output:[
        {type:'video_read_call',call_id:'x',start_seconds:0,end_seconds:30},
        {type:'video_read_call_output',call_id:'x',output:{audio:{start_seconds:0,end_seconds:30},
          frames:Array.from({length:e.sparse?10:Math.ceil(e.download.duration/1000)},(_,timestamp_seconds)=>({timestamp_seconds}))}},
        {type:'message',content:[{type:'output_text',text:e.bad?'bad':JSON.stringify({visits,otherEvent:e.otherEvent??null})}]}
      ]});
    }
    throw Error();
  };
  async function run(id) {
    await runJob(id,{remaining:()=>420000,authenticate:async()=>e.missingKey?{failure:'sts'}:{token:'wif-test'},request,
      sleep:async ms=>{e.now+=ms},jitter:()=>0,async call(message){
        const result=await h.broker(message);
        if(!result.action) throw Error('Broker failed');
        if(message.step==='finish' && ++count.saves===1 && e.lostSave) throw Error();
        if(message.step==='start' && e.lostStart) throw Error();
        return result;
      }});
  }
  return {...h,e,cookie,view:diary,mode,arm,motion,run,count};
}

test('default off, owner-only versioned controls, no browser job route or replay on arming',async t=>{
  const h=await pilot(t);
  assert.equal((await h.view()).analysis.mode,'off');
  assert.equal(await h.mode('auto'),409);
  assert.equal((await h.post('analysis',h.cookie,{mode:'once',version:'stale'})).status,409);
  assert.equal((await h.post('analysis',h.cookie,{mode:'off'},'https://evil.invalid')).status,403);
  assert.equal((await h.post('analysis',h.cookie,{analysisJob:{step:'prepare'}})).status,422);
  assert.equal((await h.post('analysis/job',h.cookie,{step:'prepare'})).status,404);
  await h.motion();
  assert.equal(h.queue.length,0);
  await h.arm();
  await h.event({at:eight});
  await h.event({source:'yard'});
  await h.event({at:eight+3600000});
  assert.equal(h.queue.length,0);
  assert.equal((await h.post('household',h.cookie,{action:'share',email:'other@gmail.com'})).status,200);
  h.e.claims={email:'other@gmail.com',email_verified:true,sub:'member'};
  const member=await h.login();
  assert.equal((await h.diary(member)).analysis,undefined);
  assert.equal((await h.post('analysis',member,{mode:'off'})).status,403);
  assert.equal((await h.view()).analysis.mode,'once');
});

test('cold-start end-to-end, one dry visit, owner review, safe settlement retry and recording deduplication',async t=>{
  const h=await pilot(t);
  await h.arm();
  const id=await h.motion();
  assert.match(id,/^[a-f0-9-]{36}$/);
  await h.event({at:eight});
  assert.equal(h.queue.length,1);
  h.e.lostSave=true;
  await h.run(id);
  await h.run(id);
  const d=await h.view();
  assert.deepEqual(h.count,{history:1,get:1,uploads:1,paid:1,deletes:1,saves:2});
  assert.equal(d.analysis.mode,'off');
  assert.equal(d.analysis.tested,true);
  assert.equal(d.analysis.used,100000);
  assert.equal(d.analysis.attempts,1);
  assert.equal(d.visits.length,1);
  assert.deepEqual(d.otherEvents,[]);
  assert.match(d.visits[0].summary,/24 seconds.*Clicks/);
  assert.equal(d.meals[0].ate,true);
  assert.equal(h.e.getOptions.headers,undefined);
  assert.equal(h.e.download.audio_options.audio_enabled,true);
  assert.equal(h.e.form.get('expires_after[seconds]'),'3600');
  assert.equal(h.e.body.store,false);
  assert.equal(h.e.body.max_tool_calls,6);
  assert.equal(h.e.body.max_output_tokens,4096);
  assert.ok(h.rows.has('DIARY#2026-12-30'));
  for(const row of h.rows.values()) assert.doesNotMatch(row.toString(),/file-synthetic|security_token|PETKIT|wif-test|ftyp/);
  assert.doesNotMatch(JSON.stringify(d),/file-synthetic|security_token|wif-test|recordingID/);
  assert.equal(await h.mode('auto'),200);
  await h.run(await h.motion(eight+2*minute));
  assert.equal(h.count.paid,1);
  h.e.historyID='other';
  await h.run(await h.motion(eight+4*minute));
  assert.equal(h.count.paid,2);
  assert.equal((await h.view()).visits.length,2);
  assert.equal((await h.view()).analysis.mode,'auto');
});

test('private events use the same paid request and encrypted day, with no cat visit or meal credit',async t=>{
  const h=await pilot(t);
  h.e.visits=[];
  h.e.lostSave=true;
  const cases=[
    ['HUMAN','A person passed by the bowls.'],
    ['OBJECT','The vacuum moved.'],
    ['OTHER','A shadow crossed the floor.']
  ];
  const expected=[];
  await h.arm();
  for(const [i,[type,summary]] of cases.entries()) {
    if(i===1) assert.equal(await h.mode('auto'),200);
    h.e.otherEvent={type,summary,extra:'drop-this'};
    h.e.historyID='recording-'+i;
    const at=eight+2*i*minute;
    const id=await h.motion(at);
    await h.run(id);
    await h.run(id);
    expected.push({type,summary,at:new Date(at).toISOString(),complete:true});
    const view=await h.view();
    assert.deepEqual(view.otherEvents,expected);
    assert.deepEqual(view.visits,[]);
    assert.equal(view.meals[0].ate,false);
    assert.equal(view.analysis.last.count,0);
    assert.equal(h.count.paid,i+1);
    assert.equal(h.count.deletes,i+1);
  }
  const schema=h.e.body.text.format.schema;
  assert.ok(schema.required.includes('otherEvent'));
  assert.match(h.e.body.instructions,/Keep visits strictly about the cat/);
  assert.equal(h.e.body.store,false);
  assert.doesNotMatch(h.rows.get('DIARY#2026-12-30').toString(),/vacuum|person|shadow/);
  const yesterday=await h.send('/api/v1/diary?day=2026-12-29',{cookie:h.cookie});
  assert.deepEqual(yesterday.body.otherEvents,[]);
});

test('members never receive other events or mixed scene text, even via schedule updates',async t=>{
  const h=await pilot(t);
  await h.arm();
  h.e.otherEvent={type:'HUMAN',summary:'A person crossed the kitchen.'};
  h.e.visits=[{activity:'DRINKING',from:1,to:6,station:'water',summary:'She drank as a person crossed the kitchen.',
    intakeSeconds:[],clearIntake:false,headDown:[],sound:'none',soundSeconds:[]}];
  await h.run(await h.motion());
  const owner=await h.view();
  assert.equal(owner.otherEvents[0].summary,h.e.otherEvent.summary);
  assert.equal(owner.visits.length,1);
  assert.equal((await h.post('household',h.cookie,share)).status,200);
  h.e.claims=second;
  const cookie=await h.login();
  const member=await h.diary(cookie);
  const forged=await h.send('/api/v1/diary?day=2026-12-30&access=owner&otherEvents=true',{cookie});
  const edit=await h.post('diary',cookie,{revision:member.revision,command:{action:'schedule',schedule}});
  assert.equal(edit.status,200);
  assert.equal(forged.status,200);
  for(const view of [member,forged.body,edit.body]) {
    assert.equal(view.access,'member');
    assert.equal(view.visits[0].activity,'DRINKING');
    assert.doesNotMatch(JSON.stringify(view),/otherEvent|mixed|HUMAN|person|kitchen/);
  }
  assert.deepEqual((await h.view()).otherEvents,owner.otherEvents);
  assert.equal((await h.send('/api/v1/diary')).status,401);
});

test('unsafe private text is discarded without affecting cat evidence or retrying',async t=>{
  const h=await pilot(t);
  h.e.otherEvent={type:'OBJECT',summary:'https://private.example/secret'};
  await h.arm();
  await h.run(await h.motion());
  const d=await h.view();
  assert.doesNotMatch(JSON.stringify(d),/private.example/);
  assert.equal(d.meals[0].ate,true);
  assert.equal(h.count.paid,1);
});

test('queue failure is retryable, orphan dispatch after a failed commit cannot authorize a download',async t=>{
  const h=await pilot(t);
  await h.arm();
  h.e.now=eight;
  h.e.failed=true;
  assert.equal((await h.event()).status,503);
  h.e.failed=false;
  await h.run(h.queue[0]);
  assert.equal(h.count.history,0);
  h.e.queueDown=true;
  assert.equal((await h.event()).status,503);
  h.e.queueDown=false;
  await h.motion();
  assert.equal(h.queue.length,2);
  await h.run(h.queue[1]);
  assert.equal(h.count.paid,1);
});

for(const [flag,value,reason,cost,paid,deletes] of [
  ['lost',true,'uncertain',1000000,1,1],['lostStart',true,'uncertain',1000000,0,1],
  ['noUsage',true,'uncertain',1000000,1,1],['input',150000,'overspend',1220000,1,1],
  ['cleanupFailed',true,'cleanup',100000,1,3],['uploadLost',true,'cleanup',0,0,0],
  ['missingKey',true,'credentials',0,0,0],['reject',429,'quota',1000000,1,1],
  ['reject',401,'credentials',1000000,1,1],['reject',503,'uncertain',1000000,1,1],
  ['bad',true,'interrupted',100000,1,1],['sparse',true,'interrupted',100000,1,1]
]) test('no paid retry on '+flag+' '+value,async t=>{
  const h=await pilot(t);
  await h.arm();
  h.e[flag]=value;
  const id=await h.motion();
  await h.run(id);
  await h.run(id);
  const {analysis}=await h.view();
  assert.equal(analysis.mode,'off');
  assert.equal(analysis.reason,reason);
  assert.equal(analysis.used,cost);
  assert.equal(h.count.paid,paid);
  assert.equal(h.count.deletes,deletes);
  assert.ok(h.count.uploads<=1);
  assert.equal(await h.mode('auto'),409);
});

test('only one outstanding reservation, crash after paid fence stops all jobs and holds one dollar',async t=>{
  const h=await pilot(t);
  await h.arm();
  const id=await h.motion(),a=await h.broker({step:'prepare',id});
  await h.motion(eight+2*minute);
  assert.equal(h.queue.length,1);
  assert.equal((await h.broker({step:'prepare',id})).action,'stop');
  const pair={id,attempt:a.attempt};
  assert.equal((await h.broker({...pair,step:'upload',start:a.at,length:a.durationMs})).action,'proceed');
  assert.equal((await h.broker({...pair,step:'start',attempt:'wrong'})).action,'stop');
  assert.equal((await h.broker({...pair,step:'start'})).action,'proceed');
  assert.equal((await h.broker({...pair,step:'start'})).action,'stop');
  h.e.now+=8*minute;
  await h.run(id);
  const s=(await h.view()).analysis;
  assert.equal(s.reason,'uncertain');
  assert.equal(s.used,1000000);
  assert.equal(s.busy,false);
  assert.equal(s.attempts,1);
  assert.equal(h.count.get,0);
});

test('concurrent auto jobs wait behind the single durable reservation',async t=>{
  const h=await pilot(t);
  await h.arm();
  await h.run(await h.motion());
  assert.equal(await h.mode('auto'),200);
  h.e.historyID='auto';
  const id=await h.motion(eight+2*minute);
  assert.equal((await h.broker({step:'prepare',id})).action,'download');
  const second=await h.motion(eight+4*minute);
  assert.notEqual(id,second);
  assert.equal((await h.broker({step:'prepare',id:second})).action,'wait');
  assert.equal((await h.view()).analysis.used,1100000);
});

test('pause during download, upload or inference prevents further disclosure and settles any started call',async t=>{
  for(const step of ['downloading','uploading','processing']) {
    const h=await pilot(t);
    await h.arm();
    h.e[step]=async()=>{assert.equal(await h.mode('off'),200)};
    await h.run(await h.motion());
    const d=await h.view();
    assert.equal(d.visits.length,0);
    assert.equal(h.count.paid,step==='processing'?1:0);
    assert.equal(h.count.uploads,step==='downloading'?0:1);
    assert.equal(h.count.deletes,h.count.uploads);
    assert.equal(d.analysis.used,h.count.paid*100000);
  }
});

test('unknown or configured zones, wrong interval, repeated not-ready history and stale jobs never reach OpenAI',async t=>{
  for(const scenario of [{zones:null},{zones:[{}]},{offset:-1001},{noHistory:true},{ringStatus:425},{expired:true}]) {
    const h=await pilot(t);
    await h.arm();
    const id=await h.motion();
    Object.assign(h.e,scenario);
    if(scenario.expired) h.e.now+=6*minute;
    await h.run(id);
    assert.equal(h.count.uploads,0);
    assert.ok(h.count.history<=7);
    if(scenario.zones!==undefined) assert.equal((await h.view()).analysis.reason,'privacy');
    if(scenario.expired) assert.equal(h.count.history,0);
  }
});

test('readiness polls reuse the same interval and a complete HTTP 200 can omit length',async t=>{
  const h=await pilot(t);
  await h.arm();
  h.e.noLength=true;
  h.e.readiness=[416,425,303];
  await h.run(await h.motion());
  assert.equal(h.count.paid,1);
  assert.equal(h.count.history,3);
  const requests=h.calls.filter(c=>c.url.endsWith('/download')).map(c=>c.opts.body);
  assert.equal(new Set(requests).size,1);
  assert.equal((await h.view()).analysis.tested,true);
});

test('grace does not control analysis, but camera or monitoring edits cancel outstanding work',async t=>{
  for(const edit of ['grace','camera','monitoring','revoke']) {
    const h=await pilot(t);
    await h.arm();
    const id=await h.motion(eight+2*minute);
    const d=await h.view();
    if(edit==='camera') await h.choose(h.cookie,'yard');
    else if(edit==='revoke') await h.event({type:'device_removed'});
    else {
      const command={action:'preferences',name:d.name,timeZone:d.timeZone,schedule:{...d.schedule,[edit]:1}};
      assert.equal((await h.post('diary',h.cookie,{revision:d.revision,command})).status,200);
    }
    await h.run(id);
    assert.equal(h.count.paid,edit==='grace'?1:0);
    if(edit==='revoke' || edit==='camera') assert.equal((await h.view()).analysis.mode,'off');
  }
});

test('one bounded refresh for an expired Ring grant, no reauthorization or catch-up',async t=>{
  const h=await pilot(t);
  await h.arm();
  await h.run(await h.motion(eight+5*60*minute));
  assert.equal(h.calls.filter(c=>c.url.includes('oauth.ring.com')).length,2);
  assert.equal(h.count.paid,1);
});

test('long recordings have one bounded analysis and leave a coverage gap',async t=>{
  const h=await pilot(t);
  await h.arm();
  h.e.length=180000;
  await h.run(await h.motion());
  assert.ok(h.e.download.duration<=150000);
  assert.equal(h.count.paid,1);
  const d=await h.view();
  assert.equal(d.analysis.last.complete,false);
  assert.equal(d.analysis.tested,false);
  assert.equal(d.meals[0].gap,true);
});

test('two consecutive invalid auto results stop further spending and require a new successful test',async t=>{
  const h=await pilot(t);
  await h.arm();
  await h.run(await h.motion());
  assert.equal(await h.mode('auto'),200);
  h.e.bad=true;
  for(let i=1;i<=3;i++) {
    h.e.historyID='recording'+i;
    await h.run(await h.motion(eight+2*i*minute));
  }
  const d=await h.view();
  assert.equal(h.count.paid,3);
  assert.equal(d.analysis.used,300000);
  assert.equal(d.analysis.mode,'off');
  assert.equal(d.analysis.tested,false);
  assert.equal(d.analysis.reason,'interrupted');
});
