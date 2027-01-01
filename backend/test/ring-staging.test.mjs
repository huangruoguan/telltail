import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createECDH,createHmac,randomBytes,generateKeyPairSync,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {createApp} from '../server.mjs';
import {vault,hash} from '../auth.mjs';
import {blank} from '../diary.mjs';
import {defaultLimits} from '../budget.mjs';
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
  const rows=new Map(),queue=[],reads=[],writes=[];
  const store={
    async claim(){
      writes.push('claim');
      if(env.busy) throw Error('Busy');
      env.beforeClaim?.();
      return {data:env.blob};
    },
    async read(key){
      reads.push(key);
      if(env.readFailure) throw Error('Read failed');
      return key==='staging-v1'?env.blob:rows.get(key);
    },
    async finish(lock,bytes,updates=[]){
      writes.push('finish');
      if(env.failed) throw Error('Failure');
      if(bytes) env.blob=bytes;
      for(const [key,value] of updates) rows.set(key,value);
    }
  };
  const run=event=>stagingHandler({origin,store,clock:()=>env.now,configuration:async()=>cfg,push:env.push,report:env.report,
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
  return {env,calls,db,send,login,exchange,redirect,post,session,diary,link,choose,event,queue,rows,reads,writes,
    tick:()=>run({mealClock:'v1'}),broker:analysisJob=>run({analysisJob})};
}

test('anonymous browser requests do not read, write or wait for the household',async t=>{
  const h=harness(t,{},'analysis');
  h.env.busy=h.env.readFailure=true;
  const session=await h.send('/api/v1/session',{cookie:'other=value; __Host-telltail-push=device'});
  assert.equal(session.status,200);
  assert.deepEqual(session.body,{signedIn:false,demo:false});
  assert.equal(session.headers['cache-control'],'private, no-store');
  assert.equal(session.headers['strict-transport-security'],'max-age=31536000');
  assert.deepEqual(await h.session('__Host-telltail-ring=handle'),{signedIn:false,demo:false,linking:true});
  for(const path of ['diary','household','notifications','theme.m4a']) {
    const r=await h.send('/api/v1/'+path);
    assert.equal(r.status,401);
    assert.deepEqual(r.body,{error:'Sign in to view your diary.'});
  }
  for(const path of ['analysis','diary','household','notifications','ring/confirm','ring/refresh','ring/cancel','warnings/dismiss'])
    assert.equal((await h.post(path,'')).status,401);
  assert.equal((await h.post('diary','__Host-telltail=untrusted',{},'https://other.example')).status,403);
  assert.equal((await h.send('/auth/logout',{raw:'{}'})).status,403);
  const logout=await h.send('/auth/logout',{raw:'{}',headers:{origin,'x-telltail':'1'}});
  assert.equal(logout.status,200);
  assert.equal(logout.headers['Set-Cookie'].length,3);
  for(const cookie of logout.headers['Set-Cookie']) assert.match(cookie,/Max-Age=0; HttpOnly; SameSite=Lax; Secure/);
  assert.deepEqual(h.reads,[]);
  assert.deepEqual(h.writes,[]);
  assert.deepEqual(h.queue,[]);
  assert.deepEqual(h.calls,[]);
});

test('unknown, revoked and idle session cookies only read the household and never rewrite it',async t=>{
  const h=harness(t,{},true);
  const revoked=await h.login();
  assert.equal((await h.send('/auth/logout',{cookie:revoked,raw:'{}',headers:{origin,'x-telltail':'1'}})).status,200);
  const active=await h.login(),saved=h.env.blob;
  h.reads.length=h.writes.length=0;
  h.env.busy=true;
  for(const cookie of ['__Host-telltail='+randomBytes(32).toString('base64url'),revoked,active]) {
    if(cookie===active) h.env.now+=7*86400000;
    assert.deepEqual(await h.session(cookie),{signedIn:false,demo:false});
    assert.equal((await h.send('/api/v1/diary',{cookie})).status,401);
    assert.equal((await h.post('household',cookie)).status,401);
  }
  assert.deepEqual(h.reads,Array(9).fill('staging-v1'));
  h.env.readFailure=true;
  assert.equal((await h.send('/api/v1/session',{cookie:active})).status,503);
  assert.deepEqual(h.writes,[]);
  assert.equal(h.env.blob,saved);
});

test('only a pending Google callback takes the lease and a failed callback is consumed once',async t=>{
  const h=harness(t,{},true);
  const begin=await h.send('/auth/google');
  const pending=begin.headers['Set-Cookie'].split(';')[0];
  const callback=async cookie=>{
    const r=await h.send('/auth/callback?error=cancelled',{cookie});
    assert.equal(r.status,303);
    assert.equal(r.headers.Location,'/?signin=failed');
    assert.match(r.headers['Set-Cookie'],/^__Host-telltail-signin=;.*Max-Age=0/);
  };
  assert.deepEqual(h.writes,['claim','finish']);
  h.writes.length=0;
  await callback('');
  assert.deepEqual(h.reads,[]);
  await callback('__Host-telltail-signin=unknown');
  assert.deepEqual(h.writes,[]);
  await callback(pending);
  assert.deepEqual(h.writes,['claim','finish']);
  h.writes.length=0;
  await callback(pending);
  assert.deepEqual(h.writes,[]);
  const next=await h.send('/auth/google');
  h.env.now+=10*minute;
  h.writes.length=0;
  await callback(next.headers['Set-Cookie'].split(';')[0]);
  assert.deepEqual(h.writes,[]);
});

test('a session revoked between the check and the lease cannot authorize a diary request',async t=>{
  const h=harness(t,{},true);
  const cookie=await h.login(),prior=h.env.blob;
  await h.send('/auth/logout',{cookie,raw:'{}',headers:{origin,'x-telltail':'1'}});
  const revoked=h.env.blob;
  h.env.blob=prior;
  h.env.beforeClaim=()=>{h.env.blob=revoked};
  h.reads.length=h.writes.length=0;
  assert.equal((await h.send('/api/v1/diary',{cookie})).status,401);
  assert.deepEqual(h.reads,['staging-v1']);
  assert.deepEqual(h.writes,['claim','finish']);
  assert.equal((await h.session(cookie)).signedIn,false);
});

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
test('only unique selected motion in a dry window updates camera status without analysis',async t=>{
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
const guest=n=>({sub:'guest-'+n,email:'guest'+n+'@gmail.com',email_verified:true});
const share={action:'share',email:second.email};
const schedule={breakfast:480,lunch:1080,monitoring:300,grace:60};
const legacyContext='telltail:pilot:v1:test.example.org';
const homeState=(key,blob)=>key.open(blob.subarray(8),'telltail:home:v1:test.example.org');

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
    assert.equal((await h.send('/api/v1/session',{cookie:'__Host-telltail=old-session'})).status,503);
    assert.deepEqual(h.env.blob,bytes);
  }
  assert.equal(h.calls.length,0);
});

test('members see only the selected camera and cannot move the webhook window, even with a cached editor',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=harness(t,{secret},true);
  h.env.devices=structuredClone(devices);
  for(const [i,c] of h.env.devices.data.entries()) c.attributes.name='Device '+i;
  const owner=await h.link();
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
  assert.equal(before.cameras.length,3);
  assert.deepEqual(shared.cameras,[{id:shared.selectedCamera,name:'Device 0'}]);
  assert.doesNotMatch(JSON.stringify(shared),/Device [12]/);
  assert.deepEqual(shared.ringTest,{linked:true});
  assert.doesNotMatch(JSON.stringify(shared),/example.org|gmail.com|ava1.ring|"food"\s*[,}]|"yard"|"front"|lastMotion/);
  const edit={revision:shared.revision,command:{action:'schedule',schedule,name:'Different',timeZone:'UTC',device:'yard'}};
  assert.equal((await h.post('diary',member,edit)).status,403);
  assert.equal((await h.post('diary',member,{revision:shared.revision,command:{
    action:'preferences',name:shared.name,timeZone:shared.timeZone,schedule}})).status,403);
  assert.equal((await h.choose(member,'yard')).status,403);
  assert.deepEqual(await h.diary(owner),before);
  assert.equal((await h.post('diary',owner,{revision:before.revision,command:{
    action:'preferences',name:before.name,timeZone:before.timeZone,schedule}})).status,200);
  const updated=await h.diary(owner);
  assert.deepEqual(updated.schedule,schedule);
  assert.deepEqual((await h.diary(member)).schedule,updated.schedule);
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
  assert.equal((await h.choose(owner,'yard')).status,200);
  const changed=await h.diary(member);
  assert.deepEqual(changed.cameras,[{id:shared.selectedCamera,name:'Device 1'}]);
  assert.equal((await h.choose(owner,null)).status,200);
  const none=await h.diary(member);
  assert.deepEqual(none.cameras,[]);
  assert.equal(none.selectedCamera,null);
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
  assert.equal((await h.post('household',owner,{...share,email:'third@gmail.com'})).status,200);
  h.env.claims=second;
  const member=await h.login();
  assert.ok(member);
  const sharing=await h.send('/api/v1/household',{cookie:member});
  assert.equal(sharing.status,200);
  assert.deepEqual(sharing.body,{member:{email:second.email}});
  assert.equal((await h.post('household',member,{action:'remove',id:result.body.members[0].id})).status,403);
  assert.equal((await h.post('household',member,share)).status,403);
  for(const action of ['preferences','schedule','camera','log'])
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

test('the owner and seven distinct invitations fill a household even before anyone joins',async t=>{
  const h=harness(t,{},true),owner=await h.login();
  const add=email=>h.post('household',owner,{action:'share',email});
  const roster=async()=>(await h.send('/api/v1/household',{cookie:owner})).body;
  assert.deepEqual(await roster(),{limit:8,members:[]});
  assert.equal((await add('  FIXTURE.MEMBER@gmail.com ')).status,200);
  for(const duplicate of [second.email,'fixturemember@gmail.com','f.ixture.member@gmail.com'])
    assert.equal((await add(duplicate)).status,409);
  for(let n=2;n<=7;n++) assert.equal((await add(guest(n).email)).status,200);
  const full=await roster();
  assert.equal(full.members.length,7);
  assert.equal(new Set(full.members.map(m=>m.id)).size,7);
  assert.equal((await add(guest(8).email)).status,409);
  assert.deepEqual(await roster(),full);
  h.env.claims=guest(8);
  assert.equal(await h.login(),null);
  h.env.claims=second;
  const first=await h.login();
  h.env.claims={...guest(2),sub:second.sub};
  assert.equal(await h.login(),null);
  h.env.claims=guest(2);
  const next=await h.login();
  assert.ok(first && next);
  assert.deepEqual(await roster(),full);
  for(const [cookie,email] of [[first,second.email],[next,guest(2).email]]) {
    const view=await h.send('/api/v1/household',{cookie});
    assert.deepEqual(view.body,{member:{email}});
    assert.equal((await h.post('household',cookie,{action:'remove',id:full.members[2].id})).status,403);
  }
  const remove={action:'remove',id:full.members[1].id};
  assert.equal((await h.post('household',owner,remove)).status,200);
  assert.equal((await h.session(first)).signedIn,true);
  assert.equal((await h.session(next)).signedIn,false);
  assert.equal((await add(guest(8).email)).status,200);
  assert.equal((await h.post('household',owner,remove)).status,409);
  assert.deepEqual((await roster()).members.slice(0,-1),full.members.filter(m=>m.id!==remove.id));
});

test('only the verified primary address can join and removing access invalidates all existing sessions',async t=>{
  const h=harness(t,{},true);
  const owner=await h.login();
  h.env.claims=second;
  assert.equal(await h.login(),null);
  const {members:[member]}=(await h.post('household',owner,share)).body;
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

// Synthetic first-party boundaries. No live access, recordings, keys or SDK.
async function pilot(t,override={}) {
  const h=harness(t,override,'analysis'),e=h.env;
  e.devices=structuredClone(devices);
  e.devices.data[0].attributes.name='Tuanz Cam';
  const cookie=await h.link();
  await h.choose(cookie);
  const diary=()=>h.diary(cookie);
  const mode=async mode=>{
    const {revision,analysis:{version}}=await diary();
    return (await h.post('analysis',cookie,{mode,revision,version})).status;
  };
  const start=async()=>{assert.equal(await mode('auto'),200)};
  const limits=async values=>{
    const {revision,analysis:{version}}=await diary();
    return (await h.post('analysis',cookie,{action:'limits',revision,version,limits:values})).status;
  };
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
      if(e.fileResponses?.length) return e.fileResponses.shift();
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
      if(e.modelResponses?.length) return e.modelResponses.shift();
      if(e.reject) return new Response(null,{status:e.reject});
      const visits=e.visits??[{from:0,to:30,station:'dispenser',activity:'EATING_DRY',clearIntake:false,intakeSeconds:[],
        sound:'dry_clicks',soundSeconds:[1,21],headDown:[{from:0,to:12},{from:16,to:28}],summary:'She ate kibble.'}];
      return Response.json({status:'completed',usage:e.noUsage?undefined:{
        input_tokens:e.input??10000,output_tokens:500,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}
      },output:[
        {type:'video_read_call',call_id:'x',start_seconds:0,end_seconds:30},
        {type:'video_read_call_output',call_id:'x',output:{audio:{start_seconds:0,end_seconds:30},
          frames:Array.from({length:e.sparse?10:Math.ceil(e.download.duration/1000)-(e.omitted??0)},(_,timestamp_seconds)=>({timestamp_seconds}))}},
        {type:'message',content:[{type:'output_text',text:e.bad?'bad':JSON.stringify({visits,otherEvent:e.otherEvent??null})}]}
      ]});
    }
    throw Error();
  };
  async function run(id) {
    await runJob(id,{remaining:()=>e.remaining??420000,now:()=>e.now,request,
      async authenticate(){
        e.signIns=(e.signIns??0)+1;
        if(e.missingKey) return {failure:'sts'};
        return e.identities?.shift()??{token:'wif-test',expiresAt:e.now+(e.lifetime??299000)};
      },
      sleep:async ms=>{e.now+=ms;await e.waiting?.(ms)},jitter:()=>0,async call(message){
        const result=await h.broker(message);
        if(!result.action) throw Error('Broker failed');
        if(message.step==='finish' && ++count.saves===1 && e.lostSave) throw Error();
        if(message.step==='start' && e.lostStart) throw Error();
        if(message.step==='retry' && e.lostRetry) throw Error();
        return result;
      }});
  }
  return {...h,e,cookie,view:diary,mode,start,limits,motion,run,count};
}

async function clockPilot(t,override={}) {
  const h=await pilot(t,override),{e}=h;
  const sent=[],probe=e.recording;
  e.reports=[];
  e.report=code=>e.reports.push(code);
  e.push={
    keys:()=>({publicKey:'public',privateKey:'never-expose'}),
    async send(site,pair,device,message) {
      sent.push({site,device,message});
      if(e.lostPush) throw Error('lost reply');
      return e.pushStatus??201;
    },
  };
  e.noHistory=true;
  e.recording=async (url,o)=>{
    if(url.endsWith('/devices/food/status')) {
      await e.duringStatus?.();
      return Response.json({data:{type:'device-status',attributes:{online:e.online??true}}});
    }
    return probe(url,o);
  };
  const subscription={endpoint:'https://web.push.apple.com/private-test',
    keys:{p256dh:createECDH('prime256v1').generateKeys('base64url'),auth:randomBytes(16).toString('base64url')}};
  const enroll=async (topic,cookie=h.cookie,sub=subscription)=>{
    const {body:{publicKey}}=await h.post('notifications',cookie,{action:'prepare'});
    const result=await h.post('notifications',cookie,{action:'enable',topic,subscription:sub,publicKey});
    assert.equal(result.status,200);
    assert.equal(result.body[topic],true);
    return cookie.split('; __Host-telltail-push=')[0]+'; '+result.headers['Set-Cookie'].split(';')[0];
  };
  const subscribe=async (cookie=h.cookie,sub=subscription)=>{
    const prepared=await h.post('notifications',cookie,{action:'prepare'});
    assert.deepEqual(prepared.body,{publicKey:'public'});
    const pref=await h.post('notifications',cookie,{action:'enable',subscription:sub,publicKey:prepared.body.publicKey});
    assert.equal(pref.status,200);
    assert.equal(pref.body.enabled,true);
    assert.equal(pref.body.missedMeals,true);
    assert.equal(pref.body.registered,true);
    assert.match(pref.headers['Set-Cookie'],/^__Host-telltail-push=.+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure/);
    return cookie+'; '+pref.headers['Set-Cookie'].split(';')[0];
  };
  const status=async cookie=>(await h.send('/api/v1/notifications',{cookie})).body;
  const hint=()=>Number(h.rows.get('NOTIFY#NEXT')?.toString()??0);
  const tick=async m=>{
    e.now=eight+minute*m;
    assert.deepEqual(await h.tick(),{statusCode:204});
  };
  const savePlan=async (start,grace=60,monitoring=60)=>{
    const {name,revision,timeZone}=await h.view();
    const res=await h.post('diary',h.cookie,{revision,command:{action:'preferences',name,timeZone,
      schedule:{monitoring,grace,meals:[{id:'breakfast',name:'Snack',start}]}}});
    assert.equal(res.status,200);
  };
  const invite=async(identity=second)=>{
    const added=await h.post('household',h.cookie,{action:'share',email:identity.email});
    assert.equal(added.status,200);
    const member=added.body.members.find(m=>m.email===identity.email);
    e.claims=identity;
    const cookie=await h.login();
    assert.ok(cookie);
    return {cookie,id:member.id};
  };
  const opt=(cookie,action,enabled)=>h.post('notifications',cookie,{action,enabled});
  const endpoint=name=>({...subscription,endpoint:'https://web.push.apple.com/'+name});
  return {...h,enroll,subscribe,subscription,sent,status,hint,tickAt:tick,savePlan,invite,opt,endpoint};
}

test('signed-out logout only takes the lease to revoke a real device',async t=>{
  const h=await clockPilot(t);
  const device=(await h.subscribe()).split('; ').at(-1);
  const session=h.cookie.split('; ').find(c=>c.startsWith('__Host-telltail='));
  const logout=cookie=>h.send('/auth/logout',{cookie,raw:'{}',headers:{origin,'x-telltail':'1'}});
  h.e.now+=7*86400000;
  h.writes.length=0;
  assert.deepEqual(await h.session(session+'; '+device),{signedIn:false,demo:false});
  assert.equal((await logout('__Host-telltail-push=unknown')).status,200);
  assert.deepEqual(h.writes,[]);
  const result=await logout(device);
  assert.equal(result.status,200);
  assert.match(result.headers['Set-Cookie'].at(-1),/^__Host-telltail-push=;.*Max-Age=0/);
  assert.deepEqual(h.writes,['claim','finish']);
  h.writes.length=0;
  assert.equal((await logout(device)).status,200);
  assert.deepEqual(h.writes,[]);
  assert.equal((await h.status(await h.login())).deviceCount,0);
  assert.equal(h.sent.length,0);
});

test('an existing single-member home keeps its grant, signed-in devices, alerts, camera and plan',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=await clockPilot(t,{secret});
  await h.start();
  const first=await h.invite(),phone=await h.subscribe(first.cookie);
  const before=await h.view(),prefs=await h.status(phone),next=h.hint();
  const snapshot=homeState(key,h.e.blob),row=snapshot.household[0];
  const context='household:'+row.id;
  const {members,...home}=key.open(Buffer.from(row.body,'base64'),context);
  row.body=key.seal({...home,member:members[0]},context).toString('base64');
  h.e.blob=Buffer.concat([h.e.blob.subarray(0,8),key.seal(snapshot,'telltail:home:v1:test.example.org')]);
  assert.deepEqual(await h.status(phone),prefs);
  assert.deepEqual((await h.send('/api/v1/household',{cookie:first.cookie})).body,{member:{email:second.email}});
  const added=await h.invite(guest(2));
  assert.deepEqual(await h.status(phone),prefs);
  assert.equal((await h.status(added.cookie)).missedMeals,false);
  assert.equal(h.hint(),next);
  assert.deepEqual(await h.view(),before);
  const saved=homeState(key,h.e.blob).household[0];
  const after=key.open(Buffer.from(saved.body,'base64'),context);
  assert.equal(after.member,undefined);
  assert.deepEqual(after.members[0],members[0]);
  assert.equal(after.members[1].id,added.id);
  assert.equal((await h.diary(first.cookie)).access,'member');
  assert.equal(h.sent.length,0);
});

test('eight personal subscriptions receive one alert each and keep independent controls',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const phones=[await h.subscribe()];
  const endpoints=[h.subscription.endpoint],invites=[];
  for(let n=1;n<=7;n++) {
    const person=await h.invite(guest(n)),endpoint=h.endpoint('phone-'+n);
    invites.push(person);
    assert.equal((await h.status(person.cookie)).missedMeals,false);
    phones.push(await h.subscribe(person.cookie,endpoint));
    endpoints.push(endpoint.endpoint);
  }
  for(const phone of phones) assert.equal((await h.status(phone)).deviceCount,1);
  const stolen=invites[0].cookie+'; '+phones[2].split('; ').at(-1);
  assert.equal((await h.status(stolen)).registered,false);
  assert.equal((await h.opt(stolen,'personal',false)).status,403);
  assert.equal((await h.post('notifications',stolen,{action:'disable'})).status,403);
  assert.equal((await h.post('notifications',invites[0].cookie,{action:'enable',publicKey:'public',
    subscription:h.endpoint('phone-2')})).status,409);
  await h.tickAt(0);
  await h.tickAt(62);
  assert.deepEqual(h.sent.map(d=>d.device.endpoint),endpoints);
  assert.equal((await h.post('notifications',phones[3],{action:'disable'})).status,200);
  await h.tickAt(300);
  assert.equal((await h.post('household',h.cookie,{action:'remove',id:invites[4].id})).status,200);
  assert.equal((await h.session(phones[5])).signedIn,false);
  assert.equal((await h.status(phones[4])).enabled,true);
  await h.tickAt(362);
  assert.deepEqual(h.sent.slice(8).map(d=>d.device.endpoint),endpoints.filter((_,i)=>i!==3 && i!==5));
  assert.equal(h.count.paid+h.queue.length,0);
});

test('a sixth device needs a free slot for that person and switching members drops only the old device',async t=>{
  const h=await clockPilot(t);
  const a=await h.invite(),otherSession=await h.login();
  const b=await h.invite(guest(2));
  const phone=await h.subscribe(a.cookie,h.endpoint('phone'));
  const devices=[];
  for(let i=1;i<5;i++) devices.push(await h.subscribe(a.cookie,h.endpoint('device-'+i)));
  const full=await h.post('notifications',a.cookie,{action:'enable',publicKey:'public',
    subscription:h.endpoint('extra')});
  assert.equal(full.status,409);
  assert.match(full.body.error,/5 devices.*Manage devices/);
  for(const device of [phone,...devices]) assert.equal((await h.status(device)).enabled,true);
  const other=await h.subscribe(b.cookie,h.endpoint('another'));
  const off=await h.post('notifications',devices[1],{action:'disable'});
  assert.equal(off.body.deviceCount,4);
  assert.match(off.headers['Set-Cookie'],/__Host-telltail-push=;.*Max-Age=0/);
  const sixth=await h.subscribe(a.cookie,h.endpoint('extra'));
  assert.equal((await h.status(sixth)).deviceCount,5);
  assert.equal((await h.status(devices[1])).enabled,false);
  assert.equal((await h.status(devices[2])).enabled,true);
  const switched=await h.login(phone);
  assert.equal((await h.session(a.cookie)).signedIn,false);
  assert.equal((await h.status(switched)).registered,false);
  assert.equal((await h.status(otherSession)).deviceCount,4);
  assert.equal((await h.status(other)).deviceCount,1);
  assert.equal((await h.status(other)).enabled,true);
});

test('idle and absolute login expiry leave personal alerts active without signing back in',async t=>{
  for(const days of [7,30]) {
    const h=await clockPilot(t);
    await h.start();
    const owner=await h.subscribe(),member=await h.subscribe((await h.invite()).cookie,h.endpoint('member'));
    const devices=[owner,member],start=h.e.now;
    if(days===30) for(const n of [5,10,15,20,25,29]) {
      h.e.now=start+n*86400000;
      for(const phone of devices) assert.equal((await h.session(phone)).signedIn,true);
    }
    h.e.now=start+days*86400000;
    for(const phone of devices) {
      assert.equal((await h.session(phone)).signedIn,false);
      assert.equal((await h.send('/api/v1/notifications',{cookie:phone})).status,401);
    }
    await h.tickAt(days*1440);
    await h.tickAt(days*1440+62);
    assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.subscription.endpoint,h.endpoint('member').endpoint]);
  }
});

test('new and upgraded devices still receive a missed meal after 180 days and one year without app activity',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=await clockPilot(t,{secret});
  await h.start();
  await h.subscribe();
  await h.subscribe((await h.invite()).cookie,h.endpoint('second'));
  const context='telltail:analysis:v1:test.example.org:'+homeState(key,h.e.blob).household[0].id+':NOTIFY#STATE';
  const state=key.open(h.rows.get('NOTIFY#STATE'),context);
  assert.ok(state.devices.every(d=>d.until===undefined));
  const legacy=state.devices[0];
  legacy.until=h.e.now+180*86400000;
  delete legacy.addedAt;
  delete legacy.label;
  state.devices.push({...legacy,id:'old',endpoint:h.endpoint('expired').endpoint,until:h.e.now-1});
  h.rows.set('NOTIFY#STATE',key.seal(state,context));
  // Breakfast is 08:00 Pacific, one hour earlier in UTC during summer.
  for(const start of [180*1440-60,365*1440]) {
    await h.tickAt(start);
    await h.tickAt(start+62);
    await h.tickAt(start+63);
    assert.deepEqual(h.sent.splice(0).map(s=>s.device.endpoint),[h.subscription.endpoint,h.endpoint('second').endpoint]);
  }
  const updated=key.open(h.rows.get('NOTIFY#STATE'),context);
  assert.equal(updated.devices.length,2);
  assert.equal(updated.devices[0].addedAt,eight-minute);
  assert.ok(updated.devices.every(d=>d.until===undefined));
  // This installation has lost both cookies by the time its member returns.
  const login=await h.login();
  const restored=await h.post('notifications',login,{action:'sync',subscription:h.endpoint('second')});
  assert.equal(restored.body.registered,true);
  assert.equal(restored.body.deviceCount,1);
  assert.equal((await h.status(login+'; '+restored.headers['Set-Cookie'].split(';')[0])).enabled,true);
  assert.equal(h.count.paid+h.queue.length,0);
});

test('a returning phone keeps its slot while the push service retires an abandoned device after day 180',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const phone=await h.subscribe(),abandoned=h.endpoint('old-browser');
  await h.subscribe(h.cookie,abandoned);
  const send=h.e.push.send;
  h.e.push.send=async(...args)=>{
    const code=await send(...args);
    return args[2].endpoint===abandoned.endpoint?410:code;
  };
  h.e.now+=179*86400000;
  const session=await h.login(phone);
  const returned=session+'; '+phone.split('; ').at(-1);
  const sync=await h.post('notifications',returned,{action:'sync',subscription:h.subscription});
  assert.equal(sync.body.deviceCount,2);
  assert.equal(sync.body.registered,true);
  for(const day of [181,182]) {
    const start=day*1440-60;
    await h.tickAt(start);
    await h.tickAt(start+62);
    assert.equal((await h.status(returned)).deviceCount,1);
    assert.equal((await h.status(returned)).registered,true);
  }
  assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.subscription.endpoint,abandoned.endpoint,h.subscription.endpoint]);
});

test('repair requires an exact live subscription and the same member, and renews only the device cookie',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const owner=await h.subscribe(),guest=await h.invite();
  const sync=(cookie,subscription=h.subscription)=>h.post('notifications',cookie,{action:'sync',subscription});
  const different=h.endpoint('other');
  const wrongKeys={...h.subscription,keys:{...h.subscription.keys,auth:randomBytes(16).toString('base64url')}};
  assert.equal((await sync('')).status,401);
  const switched=await sync(guest.cookie);
  assert.equal(switched.body.registered,false);
  assert.equal(switched.body.disconnect,true);
  assert.equal(switched.headers['Set-Cookie'],undefined);
  assert.equal((await sync(h.cookie,different)).body.registered,false);
  assert.equal((await sync(h.cookie,wrongKeys)).body.registered,false);
  assert.equal((await sync(owner,wrongKeys)).body.needsSetup,true);
  assert.equal((await sync(owner,{endpoint:h.subscription.endpoint})).status,422);
  assert.equal((await h.post('notifications',h.cookie,{action:'sync',subscription:h.subscription,recipient:guest.id})).status,422);
  assert.equal((await h.post('notifications',owner,{action:'sync',subscription:h.subscription},'https://wrong.invalid')).status,403);
  const renewed=await sync(owner);
  assert.equal(renewed.headers['Set-Cookie'].split(';')[0],owner.split('; ').at(-1));
  assert.match(renewed.headers['Set-Cookie'],/Max-Age=15552000; HttpOnly; SameSite=Lax; Secure/);
  await h.tickAt(0);
  assert.equal((await h.post('notifications',owner,{action:'test'})).body.outcome,'accepted');
  h.e.now+=1000;
  const recovered=await sync(h.cookie);
  assert.equal(recovered.body.registered,true);
  assert.equal(recovered.body.deviceCount,1);
  const phone=h.cookie+'; '+recovered.headers['Set-Cookie'].split(';')[0];
  assert.equal((await h.status(phone)).registered,true);
  assert.equal((await h.status(owner)).registered,false);
  assert.equal((await h.post('notifications',phone,{action:'test'})).status,429);
  await h.tickAt(62);
  assert.deepEqual(h.sent.map(s=>s.message.type??s.message.meal),['test','Breakfast']);
  await h.post('notifications',phone,{action:'disable'});
  assert.equal((await sync(phone)).body.registered,false);
  assert.equal((await sync(h.cookie)).body.deviceCount,0);
  assert.equal(h.hint(),eight+300*minute);
});

test('each person can see and remove only their own devices, even at the five-device limit',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const owner=await h.subscribe(),guest=await h.invite();
  const list=cookie=>h.post('notifications',cookie,{action:'devices'});
  const remove=(cookie,id)=>h.post('notifications',cookie,{action:'remove',id});
  const first=h.endpoint('first');
  const enroll=await h.send('/api/v1/notifications',{cookie:guest.cookie,headers:{
    origin,'x-telltail':'1','user-agent':'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Private Detail'},
    raw:JSON.stringify({action:'enable',subscription:first,publicKey:'public'})});
  assert.equal(enroll.status,200);
  const mobile=guest.cookie+'; '+enroll.headers['Set-Cookie'].split(';')[0];
  const laptop=await h.subscribe(guest.cookie,h.endpoint('laptop'));
  for(let i=2;i<5;i++) await h.subscribe(guest.cookie,h.endpoint('device-'+i));
  const {body:info}=await list(laptop);
  assert.equal(info.devices.length,5);
  assert.equal(info.limit,5);
  assert.equal(info.devices[0].current,true);
  assert.deepEqual(Object.keys(info.devices[0]).sort(),['addedAt','cameraConnection','current','id','label','missedMeals']);
  assert.doesNotMatch(JSON.stringify(info),/apple.com|Private Detail|endpoint|recipient|p256dh|auth|@/);
  const id=info.devices.find(d=>d.label==='iPhone').id;
  assert.equal((await list(owner)).body.devices.length,1);
  assert.equal((await remove(owner,id)).status,409);
  assert.equal((await list('')).status,401);
  assert.equal((await h.post('notifications',laptop,{action:'devices',recipient:guest.id})).status,422);
  assert.equal((await h.post('notifications',guest.cookie,{action:'enable',subscription:h.endpoint('sixth'),publicKey:'public'})).status,409);
  const result=await remove(guest.cookie,id);
  assert.equal(result.body.removedCurrent,false);
  assert.equal(result.body.devices.length,4);
  assert.equal((await remove(mobile,id)).status,409);
  assert.equal((await h.status(mobile)).registered,false);
  assert.equal((await h.post('notifications',mobile,{action:'sync',subscription:first})).body.registered,false);
  assert.equal((await h.status(owner)).registered,true);
  const sixth=await h.subscribe(guest.cookie,h.endpoint('sixth-new'));
  const fresh=(await list(sixth)).body.devices;
  assert.equal(fresh.length,5);
  const here=await remove(sixth,fresh[0].id);
  assert.equal(here.body.removedCurrent,true);
  assert.match(here.headers['Set-Cookie'],/__Host-telltail-push=;.*Max-Age=0/);
  await h.tickAt(0);
  await h.tickAt(62);
  assert.equal(h.sent.length,5);
  assert.ok(!h.sent.some(s=>s.device.endpoint===first.endpoint));
});

test('missed meals start off per device and enrolling a phone does not enroll any other browser',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const off={enabled:false,missedMeals:false,cameraConnection:false,registered:false,deviceCount:0};
  assert.deepEqual(await h.status(h.cookie),{...off,householdAlerts:true});
  assert.equal(h.hint(),eight);
  assert.equal(h.rows.has('NOTIFY#STATE'),true);
  assert.equal((await h.post('notifications','',{action:'prepare'})).status,401);
  assert.equal((await h.post('notifications',h.cookie,{action:'prepare'},'https://untrusted.invalid')).status,403);
  const {cookie:member}=await h.invite();
  assert.deepEqual(await h.status(member),{...off,paused:false});
  assert.equal((await h.post('notifications',member,{action:'prepare'})).status,200);
  const device=await h.subscribe();
  assert.deepEqual(await h.status(device),{enabled:true,registered:true,missedMeals:true,cameraConnection:false,deviceCount:1,householdAlerts:true});
  assert.deepEqual(await h.status(h.cookie),{...off,deviceCount:1,householdAlerts:true});
  assert.deepEqual(await h.status(member),{...off,paused:false});
  assert.equal(h.hint(),eight);
  for(const blob of [h.e.blob,h.rows.get('NOTIFY#STATE'),JSON.stringify(await h.view())])
    assert.doesNotMatch(blob.toString(),/never-expose|push.apple.com|private-test/);
  assert.equal((await h.post('notifications',device,{action:'disable'})).status,200);
  assert.equal(h.hint(),eight);
  assert.deepEqual(await h.status(device),{...off,householdAlerts:true});
  const secondDevice=await h.subscribe();
  const logout=await h.send('/auth/logout',{cookie:secondDevice,headers:{origin,'x-telltail':'1'},raw:'{}'});
  assert.equal(logout.status,200);
  assert.equal(h.hint(),eight);
});

test('legacy subscriptions remain with the owner even when a member visits Notifications first',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=await clockPilot(t,{secret});
  await h.start();
  const owner=await h.subscribe();
  const context='telltail:analysis:v1:test.example.org:'+homeState(key,h.e.blob).household[0].id+':NOTIFY#STATE';
  const old=key.open(h.rows.get('NOTIFY#STATE'),context);
  delete old.devices[0].recipient;
  delete old.devices[0].missedMeals;
  delete old.devices[0].cameraConnection;
  delete old.missedMeals;
  delete old.householdAlerts;
  h.rows.set('NOTIFY#STATE',key.seal(old,context));
  const member=await h.invite();
  assert.equal((await h.status(member.cookie)).missedMeals,false);
  assert.equal((await h.status(owner)).enabled,true);
  assert.equal((await h.status(owner)).householdAlerts,true);
  const phone=await h.subscribe(member.cookie,h.endpoint('second'));
  assert.equal((await h.status(phone)).deviceCount,1);
  const saved=key.open(h.rows.get('NOTIFY#STATE'),context);
  assert.deepEqual(saved.keys,old.keys);
  assert.equal(saved.devices[0].id,old.devices[0].id);
  assert.equal(saved.devices[0].since,old.devices[0].since);
  assert.equal(saved.devices[0].missedMeals,true);
  assert.equal(saved.devices[0].cameraConnection,false);
  assert.equal(saved.devices[1].recipient,member.id);
  assert.doesNotMatch(JSON.stringify(saved),/@gmail|@example/);
  await h.tickAt(0);
  await h.tickAt(62);
  await h.tickAt(63);
  assert.deepEqual(h.sent.map(x=>x.device.endpoint),[h.subscription.endpoint,h.endpoint('second').endpoint]);
  assert.equal(h.count.history,1);
});

test('members can test only their device and cannot alter other subscriptions or the household switch',async t=>{
  const h=await clockPilot(t);
  const owner=await h.subscribe(),member=await h.invite();
  const phone=await h.subscribe(member.cookie,h.endpoint('member'));
  const forged=member.cookie+'; '+owner.split('; ').at(-1);
  assert.equal((await h.status(forged)).registered,false);
  assert.equal((await h.opt(phone,'household',false)).status,403);
  assert.equal((await h.opt(owner,'household',1)).status,422);
  assert.equal((await h.post('notifications',phone,{action:'personal',enabled:false,recipient:'owner'})).status,422);
  for(const action of ['test','disable','prepare'])
    assert.equal((await h.post('notifications',forged,{action})).status,403);
  assert.equal((await h.post('notifications',phone,{action:'enable',publicKey:'public',subscription:h.subscription})).status,409);
  assert.equal((await h.post('notifications',phone,{action:'test'},'https://untrusted.invalid')).status,403);
  assert.deepEqual(await h.status(phone),{enabled:true,missedMeals:true,cameraConnection:false,registered:true,deviceCount:1,paused:false});
  assert.deepEqual((await h.post('notifications',phone,{action:'test'})).body,{outcome:'accepted'});
  assert.equal((await h.post('notifications',phone,{action:'test'})).status,429);
  assert.deepEqual(h.sent.map(x=>x.device.endpoint),[h.endpoint('member').endpoint]);
  assert.equal((await h.status(owner)).enabled,true);
  assert.equal((await h.status(owner)).householdAlerts,true);
  assert.equal((await h.post('analysis',phone,{mode:'auto'})).status,403);
});

test('a device can opt out mid-meal without silencing another device or another person',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const phone=await h.subscribe(),laptop=await h.subscribe(h.cookie,h.endpoint('laptop'));
  const member=await h.subscribe((await h.invite()).cookie,h.endpoint('member'));
  await h.tickAt(0);
  for(const enabled of [false,true]) {
    const stale=await h.opt(laptop,'personal',enabled);
    assert.equal(stale.status,422);
    assert.match(stale.body.error,/Refresh Telltail/);
  }
  assert.equal((await h.status(laptop)).enabled,true);
  assert.equal((await h.post('notifications',laptop,{action:'disable'})).status,200);
  assert.equal((await h.status(laptop)).missedMeals,false);
  assert.equal((await h.status(phone)).missedMeals,true);
  assert.equal((await h.status(phone)).deviceCount,1);
  assert.equal((await h.status(member)).enabled,true);
  await h.tickAt(62);
  assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.subscription.endpoint,h.endpoint('member').endpoint]);
  const reconnected=await h.subscribe(h.cookie,h.endpoint('laptop'));
  assert.equal((await h.status(reconnected)).enabled,true);
  assert.equal((await h.status(laptop)).registered,false);
  assert.equal((await h.status(phone)).enabled,true);
  await h.post('notifications',member,{action:'disable'});
  await h.tickAt(300);
  await h.tickAt(362);
  assert.deepEqual(h.sent.slice(2).map(s=>s.device.endpoint),[h.subscription.endpoint,h.endpoint('laptop').endpoint]);
  assert.equal(h.count.paid+h.queue.length,0);
});

test('old account pauses stay off on every device until each explicitly opts in',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=await clockPilot(t,{secret});
  await h.start();
  const phone=await h.subscribe(),laptop=await h.subscribe(h.cookie,h.endpoint('laptop'));
  const person=await h.invite(),member=await h.subscribe(person.cookie,h.endpoint('member'));
  const context='telltail:analysis:v1:test.example.org:'+homeState(key,h.e.blob).household[0].id+':NOTIFY#STATE';
  const old=key.open(h.rows.get('NOTIFY#STATE'),context);
  old.missedMeals={[old.devices[0].recipient]:false,[person.id]:true};
  h.rows.set('NOTIFY#STATE',key.seal(old,context));
  assert.equal((await h.status(phone)).enabled,false);
  assert.equal((await h.status(laptop)).deviceCount,0);
  assert.equal((await h.status(member)).enabled,true);
  assert.equal((await h.post('notifications',laptop,{action:'test'})).status,410);
  await h.tickAt(0);
  await h.tickAt(62);
  assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.endpoint('member').endpoint]);
  const active=await h.subscribe(h.cookie);
  assert.equal((await h.status(active)).deviceCount,1);
  assert.equal((await h.status(laptop)).enabled,false);
  assert.equal((await h.status(phone)).enabled,false);
  assert.equal(key.open(h.rows.get('NOTIFY#STATE'),context).missedMeals,undefined);
  await h.tickAt(300);
  await h.tickAt(362);
  assert.deepEqual(h.sent.slice(1).map(s=>s.device.endpoint),[h.endpoint('member').endpoint,h.subscription.endpoint]);
});

test('reconnecting the same push endpoint preserves its test cooldown',async t=>{
  const h=await clockPilot(t);
  const phone=await h.subscribe();
  assert.equal((await h.post('notifications',phone,{action:'test'})).status,200);
  const reconnected=await h.subscribe();
  assert.equal((await h.post('notifications',reconnected,{action:'test'})).status,429);
  assert.equal(h.sent.length,1);
});

test('pausing household delivery during verification leaves coverage active and resuming waits for the next meal',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const owner=await h.subscribe(),guest=await h.invite(),member=await h.subscribe(guest.cookie,h.endpoint('member'));
  await h.tickAt(0);
  h.e.duringStatus=async()=>{
    delete h.e.duringStatus;
    assert.equal((await h.opt(owner,'household',false)).status,200);
  };
  await h.tickAt(62);
  assert.equal(h.sent.length,0);
  assert.equal(h.hint(),eight+300*minute);
  const ledger=h.rows.get('ANALYSIS#STATE');
  assert.equal((await h.view()).meals[0].alert,true);
  assert.equal((await h.status(owner)).householdAlerts,false);
  assert.deepEqual(await h.status(member),{enabled:true,missedMeals:true,cameraConnection:false,registered:true,deviceCount:1,paused:true});
  const calls=h.calls.length;
  h.reads.length=0;
  await h.tickAt(63);
  assert.deepEqual(h.reads,['NOTIFY#NEXT']);
  assert.equal(h.calls.length,calls);
  assert.deepEqual(h.rows.get('ANALYSIS#STATE'),ledger);
  assert.equal((await h.post('notifications',member,{action:'test'})).body.outcome,'accepted');
  await h.post('notifications',member,{action:'disable'});
  const reconnected=await h.subscribe(guest.cookie,h.endpoint('member'));
  assert.equal((await h.status(reconnected)).paused,true);
  assert.equal(h.hint(),eight+300*minute);
  await h.opt(owner,'household',true);
  assert.equal(h.hint(),eight+300*minute);
  await h.tickAt(300);
  await h.tickAt(362);
  assert.deepEqual(h.sent.map(s=>s.message.type??s.message.meal),['test','Lunch','Lunch']);
});

test('repeat sign-in retains a device, switching users or logging out revokes only that installation',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const owner=await h.subscribe(),member=await h.invite();
  const phone=await h.subscribe(member.cookie,h.endpoint('member'));
  const laptop=await h.subscribe(member.cookie,h.endpoint('laptop'));
  const again=await h.login(phone);
  const same=again+'; '+phone.split('; ').at(-1);
  assert.equal((await h.status(same)).registered,true);
  const logout=await h.send('/auth/logout',{cookie:laptop,headers:{origin,'x-telltail':'1'},raw:'{}'});
  assert.equal(logout.status,200);
  assert.equal((await h.status(same)).deviceCount,1);
  h.e.claims={email:google,email_verified:true};
  const switched=await h.login(same);
  assert.equal((await h.status(switched)).registered,false);
  assert.equal((await h.status(owner)).registered,true);
  h.e.claims=second;
  const back=await h.login();
  assert.equal((await h.status(back)).deviceCount,0);
  assert.equal((await h.status(back)).missedMeals,false);
  await h.tickAt(0);
  await h.tickAt(62);
  assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.subscription.endpoint]);
});

test('revoking sharing removes the member from a check in flight and a new invitation starts fresh',async t=>{
  for(const paused of [false,true]) {
    const secret=randomBytes(32).toString('base64'),key=vault(secret);
    const h=await clockPilot(t,{secret});
    await h.start();
    const owner=await h.subscribe(),member=await h.invite();
    const phone=await h.subscribe(member.cookie,h.endpoint('member'));
    await h.subscribe(member.cookie,h.endpoint('other'));
    const remove=async()=>{
      const result=await h.post('household',owner,{action:'remove',id:member.id});
      assert.equal(result.status,200);
    };
    await h.tickAt(0);
    if(paused) {
      await h.opt(owner,'household',false);
      await remove();
    } else h.e.duringStatus=remove;
    await h.tickAt(62);
    assert.deepEqual(h.sent.map(s=>s.device.endpoint),paused?[]:[h.subscription.endpoint]);
    const context='telltail:analysis:v1:test.example.org:'+homeState(key,h.e.blob).household[0].id+':NOTIFY#STATE';
    const saved=key.open(h.rows.get('NOTIFY#STATE'),context);
    assert.equal(saved.devices.length,1);
    assert.equal(saved.devices[0].endpoint,h.subscription.endpoint);
    assert.equal(saved.missedMeals,undefined);
    assert.equal((await h.post('notifications',phone,{action:'test'})).status,401);
    const fresh=await h.invite();
    assert.notEqual(fresh.id,member.id);
    assert.deepEqual(await h.status(fresh.cookie+'; '+phone.split('; ').at(-1)),
      {enabled:false,registered:false,deviceCount:0,missedMeals:false,cameraConnection:false,paused});
    assert.equal((await h.status(owner)).registered,true);
  }
});

test('only the enrolled person can test this device, even with Meal watch paused',async t=>{
  const h=await clockPilot(t);
  const send=(cookie,data={},from)=>h.post('notifications',cookie,{action:'test',...data},from);
  assert.equal((await send('')).status,401);
  assert.equal((await send(h.cookie)).status,410);
  assert.equal(h.rows.has('NOTIFY#STATE'),false);
  const phone=await h.subscribe();
  const secondSub={...h.subscription,endpoint:'https://web.push.apple.com/second'};
  const tablet=await h.subscribe(h.cookie,secondSub);
  await h.post('household',h.cookie,{action:'share',email:second.email});
  h.e.claims=second;
  const member=await h.login();
  assert.equal((await send(member+'; '+phone.split('; ').at(-1))).status,403);
  assert.equal((await send(phone,{},'https://untrusted.invalid')).status,403);
  assert.equal((await send(phone,{subscription:secondSub})).status,422);
  assert.equal((await send(phone,{message:'Private text'})).status,422);
  assert.equal(h.sent.length,0);
  const before=h.calls.length;
  const reply=await send(phone);
  assert.equal(reply.status,200);
  assert.deepEqual(reply.body,{outcome:'accepted'});
  assert.equal(h.sent.length,1);
  const {site,device,message}=h.sent[0];
  assert.equal(site,origin);
  assert.equal(device.endpoint,h.subscription.endpoint);
  assert.deepEqual(Object.keys(message).sort(),['tag','type']);
  assert.equal(message.type,'test');
  assert.match(message.tag,/^[\w-]{32}$/);
  assert.equal((await send(phone)).status,429);
  assert.deepEqual((await send(tablet)).body,{outcome:'accepted'});
  assert.equal(h.sent[1].device.endpoint,secondSub.endpoint);
  assert.equal(h.sent.length,2);
  assert.equal(h.calls.length,before);
  assert.equal(h.hint(),0);
  assert.equal(h.queue.length+h.count.get+h.count.paid,0);
  assert.equal([...h.rows.keys()].some(key=>key==='ANALYSIS#STATE'||key.startsWith('DIARY#')),false);
  h.e.now+=10000;
  assert.equal((await send(phone)).status,200);
  assert.notEqual(h.sent[2].message.tag,message.tag);
  await h.post('notifications',phone,{action:'disable'});
  assert.equal((await send(phone)).status,410);
  assert.equal(h.sent.length,3);
});

test('a test waits for the commit and never changes a scheduled meal or its delivery claim',async t=>{
  const h=await clockPilot(t);
  const device=await h.subscribe();
  const send=()=>h.post('notifications',device,{action:'test'});
  await h.start();
  await h.tickAt(0);
  const next=h.hint(),ledger=h.rows.get('ANALYSIS#STATE');
  h.e.failed=true;
  assert.equal((await send()).status,503);
  assert.equal(h.sent.length,0);
  h.e.failed=false;
  await h.tickAt(61.95);
  assert.deepEqual((await send()).body,{outcome:'accepted'});
  assert.equal(h.hint(),next);
  assert.deepEqual(h.rows.get('ANALYSIS#STATE'),ledger);
  await h.tickAt(62);
  await h.tickAt(63);
  assert.deepEqual(h.sent.map(s=>s.message.type??s.message.meal),['test','Breakfast']);
  assert.equal(h.queue.length+h.count.paid,0);
});

test('failed tests report safe outcomes without retries and retire only an expired device',async t=>{
  for(const [status,outcome] of [[404,'expired'],[410,'expired'],[401,'authorization'],
    [403,'authorization'],[500,'rejected'],[0,'unconfirmed']]) {
    const h=await clockPilot(t);
    const phone=await h.subscribe();
    const other=await h.subscribe(h.cookie,{...h.subscription,endpoint:'https://web.push.apple.com/other'});
    h.e.pushStatus=status;
    h.e.lostPush=!status;
    const send=()=>h.post('notifications',phone,{action:'test'});
    const r=await send();
    assert.deepEqual(r.body,{outcome});
    const gone=outcome==='expired';
    assert.equal((await h.status(phone)).enabled,!gone);
    assert.equal((await h.status(other)).enabled,true);
    assert.equal((await send()).status,gone?410:429);
    assert.equal(h.sent.length,1);
    assert.doesNotMatch(JSON.stringify([r,h.e.reports]),/private-test|never-expose|lost reply/);
  }
});

test('an opted-in snack without motion sends once after grace, without a Ring download or GPT request',async t=>{
  const h=await clockPilot(t);
  await h.subscribe();
  assert.equal(h.hint(),0);
  await h.start();
  assert.equal(h.hint(),eight);
  await h.savePlan(490,5,5);
  assert.equal(h.hint(),eight+10*minute);
  const before=h.calls.length;
  await h.tickAt(0);
  assert.equal(h.calls.length,before);
  await h.tickAt(10);
  assert.equal(h.hint(),eight+17*minute);
  await h.tickAt(15);
  assert.equal(h.sent.length,0);
  await h.tickAt(17);
  await h.tickAt(18);
  assert.equal(h.sent.length,1);
  assert.equal(h.sent[0].message.meal,'Snack');
  assert.equal(h.sent[0].message.day,'2026-12-30');
  assert.equal(h.sent[0].site,origin);
  assert.equal(h.count.get+h.count.paid+h.queue.length,0);
  assert.deepEqual(h.calls.slice(before).map(({url})=>new URL(url).pathname),[
    '/v1/devices/food/status','/v1/devices/food/status','/v1/history/devices/food/events']);
  await h.savePlan(510,5,5);
  assert.equal(h.hint(),eight+1470*minute);
});

test('monitoring edits after a completed non-meal review keep one push at the revised check time',async t=>{
  for(const [initial,editAt,updated,verify] of [[5,2,15,12],[15,2,8,10],[15,11,20,12],[15,11,8,11]]) {
    const h=await clockPilot(t);
    await h.start();
    await h.subscribe();
    await h.savePlan(480,10,initial);
    await h.tickAt(0);
    h.e.noHistory=false;
    h.e.visits=[];
    await h.run(await h.motion(eight+20000));
    assert.equal((await h.view()).analysis.last.complete,true);
    h.e.now=eight+editAt*minute;
    await h.savePlan(480,10,updated);
    if(verify>editAt) await h.tickAt(verify-1);
    assert.equal(h.sent.length,0);
    await h.tickAt(verify);
    const view=await h.view();
    assert.equal(view.meals[0].alert,true);
    assert.deepEqual(view.analysis.failedChecks,[]);
    assert.equal(h.sent.length,1,initial+' to '+updated+' at +'+editAt);
    await h.savePlan(480,10,15);
    await h.tickAt(17);
    assert.deepEqual(h.sent.map(s=>s.message.meal),['Snack']);
    assert.equal(h.count.paid,1);
  }
});

test('a queued non-meal check survives shortening and still sends once after further edits',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.subscribe();
  await h.savePlan(480,5,15);
  await h.tickAt(0);
  h.e.noHistory=false;
  h.e.visits=[];
  const id=await h.motion(eight+20000);
  await h.savePlan(480,10,10);
  await h.run(id);
  const v=await h.view();
  assert.equal(v.analysis.last.complete,true);
  assert.deepEqual(v.analysis.failedChecks,[]);
  await h.tickAt(7);
  assert.equal(h.sent.length,0);
  h.e.now=eight+11*minute;
  await h.savePlan(480,10,15);
  await h.tickAt(12);
  await h.tickAt(13);
  assert.deepEqual(h.sent.map(s=>s.message.meal),['Snack']);
  assert.equal(h.count.paid,1);
});

test('extending monitoring after a gap allows fresh motion but no backfill or false miss',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.subscribe();
  await h.savePlan(480,10,3);
  await h.tickAt(0);
  await h.tickAt(5);
  h.e.now=eight+6*minute;
  await h.savePlan(480,10,15);
  await h.event({at:eight+4*minute});
  assert.equal(h.queue.length,0);
  await h.tickAt(12);
  const meal=(await h.view()).meals[0];
  assert.equal(meal.monitored,false);
  assert.equal(meal.alert,false);
  assert.equal(h.sent.length,0);
  h.e.noHistory=false;
  await h.run(await h.motion(eight+13*minute));
  assert.equal((await h.view()).meals[0].ate,true);
  assert.equal(h.count.paid,1);
});

test('a delayed offline event from before a duration edit still blocks a false push',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.subscribe();
  await h.savePlan(480,10,5);
  await h.tickAt(0);
  h.e.now=eight+2*minute;
  await h.savePlan(480,10,15);
  h.e.now+=minute;
  await h.event({at:eight+minute,type:'device_offline'});
  await h.tickAt(12);
  const meal=(await h.view()).meals[0];
  assert.equal(meal.cameraGap,true);
  assert.equal(meal.alert,false);
  assert.equal(h.sent.length,0);
});

test('a disconnect, opt-out, retime, or pause during Ring verification cancels the pending delivery',async t=>{
  for(const action of ['disconnect','disable','edit','pause']) {
    const h=await clockPilot(t);
    await h.start();
    const device=await h.subscribe();
    await h.tickAt(0);
    h.e.duringStatus=async()=>{
      if(action==='disconnect') await h.event({type:'app_integration_removed',source:account});
      if(action==='disable') await h.post('notifications',device,{action:'disable'});
      if(action==='edit') await h.savePlan(600);
      if(action==='pause') await h.mode('off');
    };
    await h.tickAt(62);
    assert.equal(h.sent.length,0,action);
    const next={disconnect:eight+67*minute,disable:eight+300*minute,edit:eight+120*minute,pause:0};
    assert.equal(h.hint(),next[action],action);
  }
});

test('unmatched Ring history, offline status and signed outages create a coverage issue instead of a push',async t=>{
  for(const reason of ['unreceived','offline','signed','unknown']) {
    const h=await clockPilot(t);
    await h.start();
    await h.subscribe();
    await h.tickAt(0);
    if(reason==='signed') {
      h.e.now=eight+30*minute;
      await h.event({type:'device_offline'});
    } else if(reason==='offline') h.e.online=false;
    else if(reason==='unknown') h.e.recording=async()=>{throw Error()};
    else {h.e.noHistory=false;h.e.at=eight+minute}
    await h.tickAt(62);
    await h.tickAt(63);
    const view=await h.view();
    assert.equal(h.sent.length,0,reason);
    assert.equal(view.meals[0].alert,false,reason);
    assert.equal(view.meals[0].gap,true,reason);
    assert.equal(view.analysis.failedChecks[0].code,reason==='unreceived'?'motionMissing':
      reason==='unknown'?'cameraUnavailable':'cameraOffline');
    assert.equal(h.queue.length,0);
  }
});

test('a pending recording holds a miss, then the same diary evidence cancels it when eating is confirmed',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.subscribe();
  await h.tickAt(0);
  h.e.noHistory=false;
  const job=await h.motion(eight+59*minute);
  h.e.processing=async()=>{
    await h.tickAt(62);
    assert.equal(h.sent.length,0);
    assert.equal(h.hint(),eight+63*minute);
  };
  await h.run(job);
  await h.tickAt(63);
  assert.equal((await h.view()).meals[0].ate,true);
  assert.equal(h.sent.length,0);
  assert.equal(h.count.paid,1);
});

test('a claimed push is never replayed after a lost reply and a gone endpoint is retired',async t=>{
  for(const status of [410,404,0,403,503]) {
    const h=await clockPilot(t);
    await h.start();
    const device=await h.subscribe();
    h.e.lostPush=!status;
    h.e.pushStatus=status;
    await h.tickAt(0);
    await h.tickAt(62);
    await h.tickAt(64);
    assert.equal(h.sent.length,1);
    const gone=status===410 || status===404;
    assert.equal((await h.status(device)).enabled,!gone);
    if(gone) assert.equal(h.hint(),eight+300*minute);
    assert.deepEqual(h.e.reports,gone?[]:[status===0?'push-unconfirmed':status===403?'push-authorization':'push-rejected']);
  }
});

test('a reviewed non-meal matches Ring history without exposing the private event in a push',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.subscribe();
  await h.tickAt(0);
  h.e.noHistory=false;
  h.e.visits=[];
  h.e.otherEvent={type:'HUMAN',summary:'A person crossed the kitchen.'};
  const job=await h.motion(eight+3*minute);
  await h.run(job);
  await h.tickAt(62);
  assert.equal(h.count.paid,1);
  assert.equal(h.sent.length,1);
  assert.deepEqual(Object.keys(h.sent[0].message),['tag','day','meal']);
  assert.doesNotMatch(JSON.stringify(h.sent[0].message),/kitchen|HUMAN|Tuanz|Cam/);
});

test('delivery waits for a committed claim, and racing ticks see it before sending',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.subscribe();
  await h.tickAt(0);
  h.e.now=eight+62*minute;
  h.e.duringStatus=async()=>{h.e.failed=true};
  assert.equal((await h.tick()).statusCode,503);
  assert.equal(h.sent.length,0);
  h.e.failed=false;
  h.e.duringStatus=async()=>{
    delete h.e.duringStatus;
    await h.tickAt(63);
  };
  await h.tickAt(63);
  assert.equal(h.sent.length,1);
});

test('long grace waits without extending Ring history checks and honors a late offline webhook',async t=>{
  for(const late of [false,true]) {
    const h=await clockPilot(t);
    await h.start();
    await h.subscribe();
    await h.savePlan(480,60,20);
    await h.tickAt(0);
    await h.tickAt(22);
    assert.equal(h.sent.length,0);
    assert.equal(h.hint(),eight+60*minute);
    if(late) await h.event({type:'device_offline',at:eight+10*minute});
    await h.tickAt(60);
    assert.equal(h.count.history,1);
    assert.equal(h.sent.length,late?0:1);
  }
});

test('only an owner with a current version can edit AI limits without changing watch or camera settings',async t=>{
  const h=await pilot(t);
  const original=await h.view();
  assert.deepEqual(original.analysis.limits,{burst:12,daily:15,weekWarnUSD:12,warnUSD:50,cutoffUSD:80});
  const limits={burst:6,daily:24,weekWarnUSD:3,warnUSD:10,cutoffUSD:16};
  const command={action:'limits',revision:original.revision,version:original.analysis.version,limits};
  const send=async(patch={},cookie=h.cookie,from)=> (await h.post('analysis',cookie,{...command,...patch},from)).status;
  assert.equal(await send({},h.cookie,'https://evil.invalid'),403);
  assert.equal(await send({revision:command.revision-1}),409);
  assert.equal(await send({version:'expired'}),409);
  assert.equal(await send({mode:'auto'}),422);
  assert.equal(await send({limits:{...limits,burst:0}}),422);
  assert.equal(await send({limits:{...limits,burst:61}}),422);
  assert.equal(await send({limits:{...limits,cutoffUSD:81}}),422);
  assert.equal(await send({limits:{...limits,weekWarnUSD:16}}),422);
  assert.equal(await send({limits:{...limits,charges:[]}}),422);
  assert.equal(await send({action:'unrecognized'}),422);
  assert.deepEqual(await h.view(),original);
  assert.equal(await send(),200);
  const edited=await h.view();
  assert.deepEqual(edited.analysis.limits,limits);
  assert.equal(edited.analysis.mode,'off');
  assert.equal(edited.analysis.attempts,0);
  assert.deepEqual(edited.schedule,original.schedule);
  assert.equal(edited.selectedCamera,original.selectedCamera);
  assert.notEqual(edited.analysis.version,command.version);
  assert.equal(await send(),409);
  assert.equal((await h.post('analysis',h.cookie,{mode:'auto',version:command.version,revision:command.revision})).status,409);
  assert.equal((await h.post('household',h.cookie,share)).status,200);
  h.e.claims=second;
  const member=await h.login();
  assert.equal(await send({version:edited.analysis.version},member),403);
  const shared=await h.diary(member);
  assert.deepEqual(shared.analysis.limits,limits);
  assert.equal(shared.analysis.version,undefined);
  assert.deepEqual(await h.view(),edited);
  assert.doesNotMatch(h.rows.get('ANALYSIS#STATE').toString(),/burst|weekWarnUSD|warnUSD|cutoffUSD/);
  assert.deepEqual(h.queue,[]);
});

test('12 attempts at breakfast leave room for 12 at lunch on a 25-attempt day, with no backfill',async t=>{
  const h=await pilot(t);
  assert.equal(await h.limits({...defaultLimits,daily:25}),200);
  await h.start();
  h.e.visits=[];
  for(const offset of [0,300]) {
    for(let i=0;i<12;i++) {
      h.e.historyID='check-'+offset+'-'+i;
      await h.run(await h.motion(eight+(offset+2*i)*minute));
    }
    const full=await h.view();
    assert.equal(full.analysis.blocked,'burst');
    assert.equal(full.analysis.burstAttempts,12);
    assert.equal(full.analysis.burstUsed,1200000);
    assert.equal(full.analysis.mode,'auto');
    assert.equal(full.analysis.attempts,offset?24:12);
    assert.equal(h.count.paid,full.analysis.attempts);
    const counts={...h.count};
    await h.motion(eight+(offset+26)*minute);
    const skipped=await h.view();
    assert.equal(h.queue.length,full.analysis.attempts);
    assert.deepEqual(h.count,counts);
    assert.equal(skipped.analysis.last.code,'burst');
    assert.equal(skipped.analysis.last.cost,0);
    assert.equal(skipped.analysis.used,full.analysis.used);
    assert.equal(skipped.meals[offset?1:0].checkFailed,false);
    if(!offset) {
      assert.equal(full.analysis.burstNextAt,eight+240*minute+75000);
      h.e.now=full.analysis.burstNextAt-1;
      assert.equal((await h.view()).analysis.blocked,'burst');
      h.e.now++;
      const released=await h.view();
      assert.equal(released.analysis.blocked,null);
      assert.equal(released.analysis.burstAttempts,11);
      assert.equal(released.analysis.attempts,12);
      assert.equal(released.analysis.mode,'auto');
      assert.equal(released.meals[0].alert,false);
      assert.equal(released.meals[0].gap,true);
      assert.equal(released.meals[0].checkFailed,false);
      assert.deepEqual(h.count,counts);
    }
  }
  assert.equal((await h.post('household',h.cookie,share)).status,200);
  h.e.claims=second;
  const member=await h.diary(await h.login());
  assert.equal(member.analysis.burstUsed,1200000);
  assert.equal(member.analysis.burstAttempts,12);
  assert.equal(member.analysis.blocked,'burst');
  assert.equal(member.analysis.burstNextAt,undefined);
  assert.equal(member.analysis.failedChecks,undefined);
  assert.equal(member.analysis.attempts,24);
  assert.equal(member.analysis.todayUsed,2400000);
});

test('queued work and a cached limits editor cannot bypass a burst cap, and raising it never replays a skip',async t=>{
  const h=await pilot(t);
  await h.start();
  await h.run(await h.motion());
  const queued=await h.motion(eight+2*minute);
  const counts={...h.count};
  assert.equal(await h.limits({...defaultLimits,burst:1}),200);
  assert.equal(await h.limits({daily:25,weekWarnUSD:10,warnUSD:30,cutoffUSD:60}),200);
  await h.run(queued);
  const full=await h.view();
  assert.equal(full.analysis.limits.burst,1);
  assert.equal(full.analysis.blocked,'burst');
  assert.equal(full.analysis.failedChecks[0].code,'burst');
  assert.equal(full.analysis.mode,'auto');
  assert.deepEqual(h.count,counts);
  assert.equal(await h.limits({...full.analysis.limits,burst:2}),200);
  await h.run(queued);
  const open=await h.view();
  assert.equal(open.analysis.blocked,null);
  assert.equal(open.analysis.burstAttempts,1);
  assert.equal(open.analysis.burstUsed,full.analysis.burstUsed);
  assert.deepEqual(open.analysis.failedChecks,full.analysis.failedChecks);
  assert.deepEqual(h.count,counts);
  h.e.historyID='next';
  await h.run(await h.motion(eight+4*minute));
  assert.equal(h.count.paid,2);
  assert.equal((await h.view()).analysis.blocked,'burst');
});

test('a daily limit edit preserves spend and affects only eligible new motion, with no replay',async t=>{
  const h=await pilot(t);
  const limits={daily:1,weekWarnUSD:1,warnUSD:1,cutoffUSD:2};
  assert.equal(await h.limits(limits),200);
  await h.start();
  await h.run(await h.motion());
  const first=await h.view();
  assert.equal(first.analysis.blocked,'daily');
  assert.equal(first.analysis.mode,'auto');
  assert.equal(first.analysis.todayUsed,100000);
  assert.equal(first.analysis.weekAttempts,1);
  await h.motion(eight+2*minute);
  assert.equal(h.queue.length,1);
  assert.equal(await h.limits({...limits,daily:20}),200);
  const changed=await h.view();
  assert.equal(changed.analysis.blocked,null);
  assert.equal(changed.analysis.used,first.analysis.used);
  assert.equal(changed.analysis.attempts,1);
  assert.equal(changed.analysis.failedChecks[0].code,'daily');
  assert.equal(changed.meals[0].ate,true);
  assert.equal(h.queue.length,1);
  h.e.historyID='second';
  await h.run(await h.motion(eight+4*minute));
  assert.equal((await h.view()).analysis.attempts,2);
  await h.motion(eight+120*minute);
  assert.equal(h.queue.length,2);
  assert.equal(h.count.paid,2);
});

test('lowering either attempt cap during download or upload prevents further disclosure or paid submission',async t=>{
  for(const cap of ['daily','burst']) for(const stage of ['downloading','uploading']) {
    const h=await pilot(t);
    await h.start();
    // A local skip after one invalid result must not trigger the two-failure pause.
    h.e.bad=cap==='burst';
    await h.run(await h.motion());
    if(h.e.bad) assert.equal((await h.view()).analysis.last.code,'analysis');
    h.e.bad=false;
    h.e.historyID='second';
    h.e[stage]=async()=>assert.equal(await h.limits({...defaultLimits,[cap]:1}),200);
    await h.run(await h.motion(eight+2*minute));
    const {analysis}=await h.view();
    assert.equal(analysis.last.code,cap);
    assert.equal(analysis.attempts,1);
    assert.equal(analysis.burstAttempts,1);
    assert.equal(analysis.mode,'auto');
    assert.equal(analysis.used,100000);
    assert.equal(h.count.paid,1);
    assert.equal(h.count.uploads,stage==='downloading'?1:2);
    assert.equal(h.count.deletes,h.count.uploads);
  }
});

test('a seven-day warning allows further checks and can be edited without resetting spend',async t=>{
  const h=await pilot(t);
  const limits={daily:20,weekWarnUSD:1,warnUSD:4,cutoffUSD:6};
  assert.equal(await h.limits(limits),200);
  await h.start();
  h.e.input=75000;
  await h.run(await h.motion());
  assert.equal((await h.view()).analysis.weekWarning,false);
  h.e.historyID='second';
  await h.run(await h.motion(eight+2*minute));
  const {analysis}=await h.view();
  assert.equal(analysis.weekUsed,1240000);
  assert.equal(analysis.weekWarning,true);
  assert.equal(analysis.warning,false);
  assert.equal(analysis.blocked,null);
  assert.equal(analysis.mode,'auto');
  h.e.historyID='third';
  await h.run(await h.motion(eight+4*minute));
  assert.equal(h.count.paid,3);
  assert.equal(await h.limits({...limits,weekWarnUSD:2}),200);
  const edited=(await h.view()).analysis;
  assert.equal(edited.weekWarning,false);
  assert.equal(edited.weekUsed,1860000);
  assert.equal(edited.weekAttempts,3);
  assert.equal(edited.mode,'auto');
});

test('a low cutoff warns and stops another submission even if its daily limit has room',async t=>{
  const h=await pilot(t);
  assert.equal(await h.limits({daily:20,weekWarnUSD:1,warnUSD:1,cutoffUSD:2}),200);
  await h.start();
  h.e.input=75000; // $0.62 per response including output
  await h.run(await h.motion());
  h.e.historyID='second';
  await h.run(await h.motion(eight+2*minute));
  const {analysis}=await h.view();
  assert.equal(analysis.weekUsed,1240000);
  assert.equal(analysis.used,1240000);
  assert.equal(analysis.warning,true);
  assert.equal(analysis.blocked,'budget');
  assert.equal(analysis.mode,'off');
  assert.equal(await h.mode('auto'),409);
  assert.equal(await h.limits({daily:20,weekWarnUSD:2,warnUSD:2,cutoffUSD:5}),200);
  const edited=(await h.view()).analysis;
  assert.equal(edited.mode,'off');
  assert.equal(edited.warning,false);
  assert.equal(edited.blocked,null);
  assert.equal(edited.used,analysis.used);
  await h.motion(eight+4*minute);
  assert.equal(h.count.paid,2);
  assert.equal(h.queue.length,2);
});

test('an unusually large diary day stops further work while preserving the final paid result',async t=>{
  const h=await pilot(t);
  assert.equal(await h.limits({...defaultLimits,burst:60,daily:60}),200);
  h.e.visits=Array.from({length:20},(_,from)=>({from,to:from+1,station:'elsewhere',activity:'PASSING_BY',
    clearIntake:false,intakeSeconds:[],headDown:[],summary:'Walking beside the sofa. '.repeat(17)}));
  await h.start();
  const page=()=>h.rows.get('DIARY#2026-12-30');
  for(let i=0;i<35 && !(page()?.length>=330000);i++) {
    h.e.historyID='long-entry-'+i;
    await h.run(await h.motion(eight+i*90000));
  }
  const {analysis,visits}=await h.view();
  assert.equal(analysis.reason,'diaryFull');
  assert.equal(analysis.mode,'off');
  assert.equal(analysis.last.complete,true);
  assert.equal(visits.length,h.count.paid*h.e.visits.length);
  assert.ok(page().length>=330000 && page().length<370000);
  const queued=h.queue.length;
  await h.start();
  await h.motion(eight+56*minute);
  assert.equal(h.queue.length,queued);
  assert.equal((await h.view()).analysis.reason,'diaryFull');
});

test('a capacity rejection cannot spend another attempt after an owner lowers the limit',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.modelResponses=[limited()];
  h.e.waiting=async()=>assert.equal(await h.limits({daily:1,weekWarnUSD:3,warnUSD:10,cutoffUSD:20}),200);
  await h.run(await h.motion());
  const {analysis}=await h.view();
  assert.equal(analysis.last.code,'daily');
  assert.equal(analysis.attempts,1);
  assert.equal(analysis.used,1000000);
  assert.equal(h.count.paid,1);
  assert.equal(h.count.deletes,1);
});

test('signed motion offers no media checks and stale clients cannot request one',async t=>{
  const h=await pilot(t);
  await h.motion();
  const calls=h.calls.length;
  const view=await h.view();
  assert.deepEqual(view.ringTest,{linked:true,lastMotion:new Date(eight).toISOString()});
  assert.equal(view.analysis.mode,'off');
  for(const path of ['ring/check-hostname','ring/check-recording']) {
    assert.equal((await h.post(path,h.cookie,{challenge:'stale'})).status,404);
    assert.equal((await h.send('/api/v1/'+path,{cookie:h.cookie})).status,404);
  }
  assert.deepEqual(await h.view(),view);
  assert.equal(h.calls.length,calls);
  assert.deepEqual(h.queue,[]);
});

test('default off, owner-only versioned controls, no browser job route or replay on starting',async t=>{
  const h=await pilot(t);
  assert.equal((await h.view()).analysis.mode,'off');
  assert.equal(await h.mode('once'),422);
  assert.equal((await h.post('analysis',h.cookie,{mode:'auto',version:'stale'})).status,409);
  assert.equal((await h.post('analysis',h.cookie,{mode:'off'},'https://evil.invalid')).status,403);
  assert.equal((await h.post('analysis',h.cookie,{analysisJob:{step:'prepare'}})).status,422);
  assert.equal((await h.post('analysis/job',h.cookie,{step:'prepare'})).status,404);
  await h.motion();
  assert.equal(h.queue.length,0);
  await h.start();
  await h.event({at:eight});
  await h.event({source:'yard'});
  await h.event({at:eight+3600000});
  assert.equal(h.queue.length,0);
  assert.equal((await h.post('household',h.cookie,{action:'share',email:'other@gmail.com'})).status,200);
  h.e.claims={email:'other@gmail.com',email_verified:true,sub:'member'};
  const member=await h.login();
  const shared=await h.diary(member);
  assert.equal(shared.analysis.mode,'auto');
  assert.equal(shared.analysis.ready,true);
  assert.equal(shared.analysis.version,undefined);
  assert.equal((await h.post('analysis',member,{mode:'off'})).status,403);
  assert.equal((await h.view()).analysis.mode,'auto');
});

test('cold-start end-to-end, one dry visit, safe settlement retry and recording deduplication',async t=>{
  const h=await pilot(t);
  await h.start();
  const id=await h.motion();
  assert.match(id,/^[a-f0-9-]{36}$/);
  await h.event({at:eight});
  assert.equal(h.queue.length,1);
  h.e.lostSave=true;
  await h.run(id);
  await h.run(id);
  const d=await h.view();
  assert.deepEqual(h.count,{history:1,get:1,uploads:1,paid:1,deletes:1,saves:2});
  assert.equal(d.analysis.mode,'auto');
  assert.equal(d.analysis.tested,undefined);
  assert.equal(d.analysis.last.count,1);
  assert.equal(d.analysis.last.eventType,undefined);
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
  await h.start();
  for(const [i,[type,summary]] of cases.entries()) {
    h.e.otherEvent={type,summary,extra:'drop-this'};
    h.e.historyID='recording-'+i;
    const at=eight+2*i*minute;
    const id=await h.motion(at);
    const settledAt=h.e.now;
    await h.run(id);
    await h.run(id);
    expected.push({type,summary,at:new Date(at).toISOString(),complete:true});
    const view=await h.view();
    assert.deepEqual(view.otherEvents,expected);
    assert.deepEqual(view.visits,[]);
    assert.equal(view.meals[0].ate,false);
    assert.deepEqual(view.analysis.last,{at:settledAt,cost:100000,count:0,complete:true,eventType:type});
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

test('mixed scenes share cat descriptions and aggregate usage but never private results or motion times',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.otherEvent={type:'HUMAN',summary:'A person crossed the kitchen.'};
  h.e.visits=[{activity:'DRINKING',from:1,to:6,station:'water',summary:'She lapped water, paused and lifted her head twice.',
    intakeSeconds:[],clearIntake:false,headDown:[],sound:'none',soundSeconds:[]}];
  await h.run(await h.motion());
  const owner=await h.view();
  assert.equal(owner.otherEvents[0].summary,h.e.otherEvent.summary);
  assert.equal(owner.analysis.last.eventType,'HUMAN');
  assert.equal(owner.analysis.last.count,1);
  assert.doesNotMatch(JSON.stringify(owner.analysis.last),/person|kitchen/);
  assert.equal(owner.visits.length,1);
  assert.equal(owner.visits[0].summary,h.e.visits[0].summary);
  assert.equal((await h.post('household',h.cookie,share)).status,200);
  h.e.claims=second;
  const cookie=await h.login();
  const member=await h.diary(cookie);
  const forged=await h.send('/api/v1/diary?day=2026-12-30&access=owner&otherEvents=true',{cookie});
  const edit=await h.post('diary',cookie,{revision:member.revision,command:{action:'schedule',schedule}});
  assert.equal(edit.status,403);
  assert.equal(forged.status,200);
  for(const view of [member,forged.body]) {
    assert.equal(view.access,'member');
    assert.equal(view.visits[0].activity,'DRINKING');
    assert.deepEqual(view.visits,owner.visits);
    for(const field of ['burstAttempts','burstUsed','attempts','todayUsed','weekAttempts','weekUsed','monthAttempts','used','limits'])
      assert.deepEqual(view.analysis[field],owner.analysis[field]);
    assert.equal(view.analysis.last,undefined);
    assert.doesNotMatch(JSON.stringify(view),/otherEvent|eventType|mixed|HUMAN|person|kitchen|lastMotion|failedChecks/);
  }
  assert.deepEqual((await h.view()).otherEvents,owner.otherEvents);
  assert.equal((await h.send('/api/v1/diary')).status,401);
});

test('unsafe private text is discarded without affecting cat evidence or retrying',async t=>{
  const h=await pilot(t);
  h.e.otherEvent={type:'OBJECT',summary:'https://private.example/secret'};
  await h.start();
  await h.run(await h.motion());
  const d=await h.view();
  assert.doesNotMatch(JSON.stringify(d),/private.example/);
  assert.equal(d.meals[0].ate,true);
  assert.equal(h.count.paid,1);
});

test('queue failure is retryable, orphan dispatch after a failed commit cannot authorize a download',async t=>{
  const h=await pilot(t);
  await h.start();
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
  ['bad',true,null,100000,1,1],['sparse',true,null,100000,1,1]
]) test('no paid retry on '+flag+' '+value,async t=>{
  const h=await pilot(t);
  await h.start();
  h.e[flag]=value;
  const id=await h.motion();
  await h.run(id);
  await h.run(id);
  const {analysis}=await h.view();
  assert.equal(analysis.mode,reason?'off':'auto');
  assert.equal(analysis.reason,reason);
  assert.equal(analysis.used,cost);
  assert.equal(h.count.paid,paid);
  assert.equal(h.count.deletes,deletes);
  assert.ok(h.count.uploads<=1);
  assert.equal(await h.mode('auto'),reason?200:409);
  assert.equal(h.count.paid,paid);
});

test('only one outstanding reservation, crash after paid fence stops all jobs and holds one dollar',async t=>{
  const h=await pilot(t);
  await h.start();
  const id=await h.motion(),a=await h.broker({step:'prepare',id});
  const queued=await h.motion(eight+2*minute);
  assert.equal(h.queue.length,2);
  assert.equal((await h.broker({step:'prepare',id:queued})).action,'wait');
  assert.equal((await h.broker({step:'prepare',id})).action,'stop');
  const pair={id,attempt:a.attempt};
  assert.equal((await h.broker({...pair,step:'upload',start:a.at,length:a.durationMs})).action,'proceed');
  assert.equal((await h.broker({...pair,step:'start',attempt:'wrong'})).action,'stop');
  assert.equal((await h.broker({...pair,step:'start'})).action,'proceed');
  assert.equal((await h.broker({...pair,step:'start'})).action,'stop');
  h.e.now+=8*minute;
  await h.run(id);
  await h.run(queued);
  const s=(await h.view()).analysis;
  assert.equal(s.reason,'uncertain');
  assert.equal(s.used,1000000);
  assert.equal(s.busy,false);
  assert.equal(s.attempts,1);
  assert.equal(h.count.get,0);
});

test('concurrent auto jobs wait behind the single durable reservation',async t=>{
  const h=await pilot(t);
  await h.start();
  await h.run(await h.motion());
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
    await h.start();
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
    await h.start();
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
  await h.start();
  h.e.noLength=true;
  h.e.readiness=[416,425,303];
  await h.run(await h.motion());
  assert.equal(h.count.paid,1);
  assert.equal(h.count.history,3);
  const requests=h.calls.filter(c=>c.url.endsWith('/download')).map(c=>c.opts.body);
  assert.equal(new Set(requests).size,1);
  assert.equal((await h.view()).analysis.last.complete,true);
});

const planOf=view=>view.meals.map(({id,name})=>({id,name,start:view.schedule[id]}));
async function savePlan(h,meals,cookie=h.cookie,changes={}) {
  const {revision,name,timeZone,schedule:{monitoring,grace}}=await h.diary(cookie);
  const result=await h.post('diary',cookie,{revision,command:{action:'preferences',name,timeZone,schedule:{meals,monitoring,grace,...changes}}});
  assert.equal(result.status,200);
  return result.body;
}

// Enable automatic monitoring before 8 AM using only simulated calls. The
// initial check is an empty scene so it cannot satisfy any meal on its own.
async function morning(t) {
  const h=await pilot(t);
  const plan=planOf(await h.view());
  plan[0].start=360;
  await savePlan(h,plan,h.cookie,{monitoring:300});
  h.e.visits=[];
  await h.start();
  await h.run(await h.motion(eight-minute));
  delete h.e.visits;
  h.e.historyID='breakfast-recording';
  return h;
}

test('moving breakfast from 6 to 8 at 8:05 reuses 8:01 eating immediately and on reload without replay',async t=>{
  const h=await morning(t);
  await h.run(await h.motion(eight+minute));
  h.e.now=eight+5*minute;
  const before=await h.view(),counts={...h.count},queue=[...h.queue];
  assert.equal(before.meals[0].ate,true);
  assert.equal(before.visits.length,1);
  assert.equal(Date.parse(before.visits[0].start),eight+minute+1000);
  const plan=planOf(before);
  plan[0].start=480;
  const edited=await savePlan(h,plan);
  for(const view of [edited,await h.view()]) {
    assert.equal(view.meals[0].ate,true);
    assert.equal(view.meals[0].basis,'headDown');
    assert.equal(view.meals[0].alert,false);
    assert.deepEqual(view.meals[0].matches,[before.visits[0].id]);
    assert.deepEqual(view.visits,before.visits);
    assert.equal(view.analysis.used,before.analysis.used);
    assert.equal(view.analysis.mode,'auto');
  }
  // A new ID can inherit evidence, but only for the times it now covers.
  const late=await savePlan(h,[{name:'Later',start:482},plan[1]],h.cookie,{monitoring:60});
  assert.equal(late.meals[0].ate,false);
  const split=await savePlan(h,[{name:'First',start:480},...planOf(late)],h.cookie,{monitoring:2});
  assert.deepEqual(split.meals.map(m=>m.ate),[true,false,false]);
  assert.deepEqual(split.visits,before.visits);
  assert.deepEqual(h.count,counts);
  assert.deepEqual(h.queue,queue);
  // Reusing saved evidence does not grant permission to fetch old motion.
  await h.event({at:eight+minute+5000});
  assert.deepEqual(h.queue,queue);
});

test('automatic monitoring already in effect supports revised deadlines, never an unwatched start',async t=>{
  const h=await morning(t);
  h.e.now=eight+10*minute;
  const meals=planOf(await h.view());
  meals[0].start=482;
  const current=await savePlan(h,meals,h.cookie,{monitoring:20,grace:15});
  assert.equal(current.meals[0].monitored,true);
  assert.equal(current.meals[0].alert,false);
  assert.equal(current.meals[0].due,false);
  const due=await savePlan(h,meals,h.cookie,{grace:5});
  assert.equal(due.meals[0].alert,true);
  assert.equal((await h.view()).meals[0].alert,true);
  const moved=await savePlan(h,[{name:'Early',start:350},meals[1]]);
  assert.equal(moved.meals[0].monitored,false);
  assert.equal(moved.meals[0].alert,false);
  const restored=await savePlan(h,[{name:'Later',start:482},meals[1]]);
  assert.equal(restored.meals[0].alert,true);
  assert.equal(h.queue.length,1);
  assert.equal(h.count.paid,1);
});

test('a missing span between edits or restarting automatic watch prevents a false missed meal',async t=>{
  const h=await morning(t);
  h.e.now=eight+6*minute;
  await savePlan(h,[{name:'Late',start:600}],h.cookie,{monitoring:30,grace:5});
  h.e.now=eight+15*minute;
  const meal=[{name:'Breakfast',start:482}];
  const partial=await savePlan(h,meal);
  assert.equal(partial.meals[0].monitored,false);
  assert.equal(partial.meals[0].alert,false);
  const covered=await savePlan(h,planOf(partial),h.cookie,{grace:4});
  assert.equal(covered.meals[0].alert,true);
  assert.equal(await h.mode('off'),200);
  assert.equal(await h.mode('auto'),200);
  assert.equal((await h.view()).meals[0].alert,false);
});

test('a plan save reads one local day even for many meals or a historical URL and never rewrites visits',async t=>{
  const h=await morning(t);
  await h.run(await h.motion(eight+minute));
  // UTC has rolled over. The household is still on the 30th.
  h.e.now=Date.parse('2026-12-31T02:00Z');
  await h.post('household',h.cookie,share);
  h.e.claims=second;
  const member=await h.login();
  const today='DIARY#2026-12-30',original=h.rows.get(today);
  assert.ok(original);
  for(const cookie of [h.cookie,member]) {
    const view=await h.diary(cookie);
    const meals=cookie===member?planOf(view):Array.from({length:96},(_,i)=>({name:'Serving '+i,start:15*i}));
    const schedule={meals,monitoring:15,grace:15};
    const command=cookie===member ? {action:'schedule',schedule} :
      {action:'preferences',name:view.name,timeZone:view.timeZone,schedule};
    h.reads.length=0;
    const r=await h.post('diary?day=2026-12-29',cookie,{revision:view.revision,command});
    if(cookie===member) {
      assert.equal(r.status,403);
      assert.deepEqual(h.reads,['staging-v1']);
      assert.equal(h.rows.get(today),original);
      continue;
    }
    assert.equal(r.status,200);
    assert.equal(r.body.day,'2026-12-30');
    assert.equal(r.body.meals.length,96);
    assert.deepEqual(r.body.meals.filter(m=>m.ate).map(m=>m.name),['Serving 32']);
    assert.deepEqual(h.reads,['staging-v1','ANALYSIS#STATE',today]);
    assert.equal(h.rows.get(today),original);
    assert.doesNotMatch(JSON.stringify(r.body),/priorCoverage|mealCoverage|watched|headDown":\[/);
  }
  h.reads.length=0;
  const older=await h.send('/api/v1/diary?day=2026-12-29',{cookie:h.cookie});
  assert.equal(older.body.day,'2026-12-29');
  assert.deepEqual(h.reads,['staging-v1','ANALYSIS#STATE','DIARY#2026-12-29']);
  assert.equal(older.body.meals.some(m=>m.ate),false);
});

test('a custom serving gates signed motion, recording bounds, the dry meal result and the shared diary',async t=>{
  const h=await pilot(t);
  await h.start();
  await h.post('household',h.cookie,share);
  h.e.claims=second;
  const member=await h.login();
  const base=planOf(await h.view());
  const edit=await savePlan(h,[...base,{name:'Snack',start:555}],h.cookie,{grace:90});
  assert.deepEqual((await h.diary(member)).meals,edit.meals);
  assert.deepEqual(edit.meals.map(m=>m.name),['Breakfast','Snack','Lunch']);
  const snack=edit.meals[1];
  assert.equal(edit.schedule[snack.id],555);
  assert.equal(Date.parse(snack.deadline),eight+165*minute);
  // Still in breakfast grace but outside its monitoring period.
  await h.motion(eight+74*minute);
  assert.deepEqual(h.queue,[]);
  const queued=await h.motion(eight+75*minute);
  assert.equal(h.queue.length,1);
  await h.run(queued);
  await h.run(queued);
  const current=await h.view();
  assert.equal(h.count.paid,1);
  assert.deepEqual(current.meals.map(m=>m.ate),[false,true,false]);
  assert.equal(current.meals[1].matches[0],current.visits[0].id);
  assert.deepEqual((await h.diary(member)).visits,current.visits);
  const removed=await savePlan(h,base);
  assert.equal(removed.meals.length,2);
  assert.deepEqual(removed.visits,current.visits);
  await h.motion(eight+80*minute);
  assert.equal(h.queue.length,1);
});

test('renaming or adding another meal preserves the current job, removing or moving it prevents a download',async t=>{
  for(const edit of ['rename','add','move','remove']) {
    const h=await pilot(t);
    await h.start();
    const job=await h.motion(eight+2*minute);
    const meals=planOf(await h.view());
    if(edit==='rename') meals[0].name='First serving';
    if(edit==='add') meals.push({name:'Dinner',start:1020});
    if(edit==='move') meals[0].start=481;
    if(edit==='remove') meals.shift();
    await savePlan(h,meals);
    await h.run(job);
    const keep=edit==='rename'||edit==='add';
    assert.equal(h.count.history,keep?1:0);
    assert.equal(h.count.paid,keep?1:0);
    const view=await h.view();
    assert.equal(view.meals[0].ate,keep);
    assert.equal(view.meals[0].name,meals[0].name);
    assert.equal(view.visits.length,keep?1:0);
  }
});

test('adding a meal mid-window never permits earlier motion or gives it a retroactive missed verdict',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.now=eight+5*minute;
  // Automatic coverage began at 8:00. A new 7:58 serving is missing its
  // first two minutes, even though the old breakfast covered 8:00–8:05.
  const view=await savePlan(h,[{name:'Brunch',start:478}],h.cookie,{grace:5});
  assert.equal(view.meals[0].monitored,false);
  assert.equal(view.meals[0].due,true);
  assert.equal(view.meals[0].alert,false);
  await h.event({at:eight+4*minute});
  assert.equal(h.queue.length,0);
  await h.run(await h.motion(eight+6*minute));
  assert.equal(h.count.paid,1);
  assert.equal((await h.view()).meals[0].ate,true);
});

test('large meal plans survive a second save without raising limits for unrelated endpoints',async t=>{
  const h=await pilot(t);
  const rows=Array.from({length:180},(_,i)=>({name:'Small serving '+(i+1),start:i*8}));
  const view=await savePlan(h,rows,h.cookie,{monitoring:8,grace:8});
  assert.equal(view.meals.length,180);
  const saved=planOf(view);
  assert.ok(JSON.stringify(saved).length>8192);
  assert.deepEqual(planOf(await savePlan(h,saved)),saved);
  assert.equal((await h.post('analysis',h.cookie,{extra:saved})).status,413);
  assert.equal((await h.post('diary',h.cookie,{extra:'x'.repeat(256*1024)})).status,413);
  assert.deepEqual(h.queue,[]);
});

test('an eligible breakfast check survives a duration edit in the queue, during Ring readiness or during analysis',async t=>{
  for(const stage of ['queued','waiting','downloading','processing']) {
    const h=await clockPilot(t);
    await h.start();
    await h.subscribe();
    await h.savePlan(480,10,10);
    await h.tickAt(0);
    h.e.noHistory=false;
    h.e.now=h.e.at=eight+20000;
    await h.event();
    const [id]=h.queue;
    const extend=()=>h.savePlan(480,10,15);
    if(stage==='queued') {
      h.e.now=eight+minute;
      await extend();
    } else if(stage==='waiting') {
      h.e.readiness=[425,425,425,303];
      h.e.waiting=async()=>{
        if(h.e.now>=eight+2*minute) await extend();
      };
    } else h.e[stage]=extend;
    h.e.now=eight+95000;
    await h.run(id);
    await h.run(id);
    await h.tickAt(12);
    const v=await h.view();
    assert.equal(v.schedule.monitoring,15,stage);
    assert.equal(v.meals[0].ate,true,stage);
    assert.deepEqual(v.analysis.failedChecks,[],stage);
    assert.equal(v.analysis.attempts,1);
    assert.equal(h.count.paid,1);
    assert.equal(h.sent.length,0);
  }
});

test('a queued recording stays inside both windows across repeated edits, with no backfill',async t=>{
  for(const initial of [1,15]) {
    const h=await clockPilot(t);
    await h.start();
    await h.subscribe();
    await h.savePlan(480,10,initial);
    await h.tickAt(0);
    h.e.noHistory=false;
    h.e.visits=[];
    h.e.now=h.e.at=eight+30000;
    h.e.length=45000;
    await h.event();
    h.e.now=eight+40000;
    await h.savePlan(480,10,1);
    h.e.now=eight+50000;
    await h.savePlan(480,10,15);
    h.e.now=eight+105000;
    await h.run(h.queue[0]);
    assert.equal(h.e.download.timestamp,eight+31000);
    assert.equal(h.e.download.duration,27000);
    assert.equal(h.count.paid,1);
    await h.tickAt(12);
    assert.equal(h.sent.length,0,'the recording continued beyond the approved minute');
    assert.equal((await h.view()).analysis.failedChecks[0].code,'incomplete');
  }
});

test('shortening the window during a download prevents uploading excluded footage, even after re-extension',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.savePlan(480,10,15);
  h.e.noHistory=false;
  const job=await h.motion(eight+40000);
  h.e.downloading=async()=>{
    await h.savePlan(480,10,1);
    await h.savePlan(480,10,15);
  };
  await h.run(job);
  assert.equal(h.count.get,1);
  assert.equal(h.count.uploads+h.count.paid,0);
  assert.equal((await h.view()).analysis.mode,'auto');
});

test('grace does not control analysis, but a camera change or excluded motion cancels outstanding work',async t=>{
  for(const edit of ['grace','camera','monitoring','revoke']) {
    const h=await pilot(t);
    await h.start();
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
  await h.start();
  await h.run(await h.motion(eight+5*60*minute));
  assert.equal(h.calls.filter(c=>c.url.includes('oauth.ring.com')).length,2);
  assert.equal(h.count.paid,1);
});

test('an overlong recording fails from metadata without any media, authorization, charge or retry',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.length=180000;
  const id=await h.motion();
  await h.run(id);
  await h.run(id);
  assert.equal(h.e.download,undefined);
  assert.equal(h.calls.some(c=>c.url.endsWith('/media/video/download')),false);
  assert.deepEqual(h.count,{history:1,get:0,uploads:0,paid:0,deletes:0,saves:0});
  const d=await h.view();
  assert.deepEqual(d.analysis.last,{at:eight,status:'failed',code:'duration',cost:0});
  assert.deepEqual(d.analysis.failedChecks,[{at:new Date(eight).toISOString(),meal:'breakfast',code:'duration'}]);
  assert.equal(d.analysis.mode,'auto');
  assert.equal(d.analysis.attempts,0);
  assert.equal(d.analysis.used,0);
  assert.deepEqual(d.visits,[]);
  assert.deepEqual(d.otherEvents,[]);
  assert.equal(d.meals[0].gap,true);
  assert.equal(d.meals[0].pending,false);
});

test('a single uninspected second fails the entire review, including valid-looking visits and private events',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.omitted=1;
  h.e.otherEvent={type:'HUMAN',summary:'A person approached the camera.'};
  const id=await h.motion();
  await h.run(id);
  await h.run(id);
  const d=await h.view();
  assert.equal(d.analysis.last.status,'failed');
  assert.equal(d.analysis.last.code,'incomplete');
  assert.equal(d.analysis.used,100000);
  assert.equal(d.analysis.attempts,1);
  assert.equal(h.count.paid,1);
  assert.equal(h.count.deletes,1);
  assert.equal(d.meals[0].ate,false);
  assert.equal(d.meals[0].gap,true);
  assert.deepEqual(d.visits,[]);
  assert.deepEqual(d.otherEvents,[]);
  assert.doesNotMatch(JSON.stringify(d),/person approached|HUMAN|file-synthetic|security_token/);
});

const dismissPath='warnings/dismiss?day=2026-12-30';
test('dismissing a household warning preserves the encrypted evidence, skips, limits and clock',async t=>{
  const secret=randomBytes(32).toString('base64'),key=vault(secret);
  const h=await clockPilot(t,{secret});
  h.e.noHistory=false;
  const member=await h.invite();
  await h.start();
  await h.subscribe();
  await h.tickAt(0);
  await h.limits({...defaultLimits,daily:1});
  h.e.omitted=1;
  await h.run(await h.motion(eight+minute));
  await h.motion(eight+3*minute);
  h.reads.length=0;
  const before=await h.view();
  // The household lease supplies the plan. Both amber cards share the
  // same analysis ledger and selected day's evidence.
  assert.deepEqual(h.reads,['staging-v1','ANALYSIS#STATE','DIARY#2026-12-30']);
  const {system,'meal:breakfast':id}=before.overview.actions;
  assert.ok(system && id && id!==system);
  assert.equal(before.analysis.blocked,'daily');
  assert.deepEqual(before.analysis.failedChecks.map(f=>f.code),['incomplete','daily']);
  const day='DIARY#2026-12-30';
  const context='telltail:analysis:v1:test.example.org:'+homeState(key,h.e.blob).household[0].id+':'+day;
  const original=key.open(h.rows.get(day),context);
  const stored=new Map(h.rows),counts={...h.count};
  for(const [user,code] of [['',401],[member.cookie,403]])
    assert.equal((await h.post(dismissPath,user,{id})).status,code);
  assert.equal((await h.post(dismissPath,h.cookie,{id},'https://untrusted.invalid')).status,403);
  assert.equal((await h.post(dismissPath,h.cookie,{id,code:'hidden'})).status,422);
  assert.equal((await h.post('warnings/dismiss?day=2026-12-29',h.cookie,{id})).status,409);
  assert.deepEqual(h.rows,stored);
  const result=await h.post(dismissPath,h.cookie,{id});
  assert.equal(result.status,200);
  assert.deepEqual(result.body.overview,{hidden:['meal:breakfast'],actions:{system}});
  assert.deepEqual(result.body.meals,before.meals);
  assert.equal(result.body.revision,before.revision);
  assert.deepEqual(result.body.analysis,before.analysis);
  // Simulate a dismissal saved by the previous release. Reading the diary
  // must preserve its visibility without rewriting the encrypted item.
  const first=key.open(h.rows.get(day),context);
  const legacy=key.seal({...first,dismissals:[{id:first.dismissals[0],kind:'checks',
    name:'Breakfast',count:1,at:new Date(eight+4*minute).toISOString()}]},context);
  h.rows.set(day,legacy);
  const shared=await h.diary(member.cookie);
  assert.deepEqual(shared.overview,{hidden:['meal:breakfast']});
  assert.deepEqual(shared.meals,before.meals);
  assert.doesNotMatch(JSON.stringify(shared),/dismissedWarnings|failedChecks|incomplete|actions/);
  assert.deepEqual((await h.view()).analysis,before.analysis);
  assert.deepEqual(h.rows.get(day),legacy);
  assert.equal((await h.post(dismissPath,h.cookie,{id:system})).status,200);
  const after=await h.view();
  assert.deepEqual(after.overview,{hidden:['daily','meal:breakfast'],actions:{}});
  assert.deepEqual(after.analysis,before.analysis);
  const {dismissals,...evidence}=key.open(h.rows.get(day),context);
  assert.deepEqual(evidence,original);
  assert.equal(dismissals.length,2);
  assert.ok(dismissals.includes(first.dismissals[0]));
  assert.ok(dismissals.every(flag=>typeof flag==='string' && flag!==id && flag!==system));
  assert.equal(h.rows.size,stored.size);
  for(const [k,v] of stored) if(k!==day) assert.deepEqual(h.rows.get(k),v);
  assert.deepEqual(h.count,counts);
  assert.equal(h.sent.length,0);
  const saved=h.rows.get(day);
  assert.equal((await h.post(dismissPath,h.cookie,{id})).status,409);
  assert.deepEqual(h.rows.get(day),saved);
  h.reads.length=0;
  assert.deepEqual((await h.view()).overview,after.overview);
  assert.deepEqual(h.reads,['staging-v1','ANALYSIS#STATE','DIARY#2026-12-30']);
  assert.equal(await h.limits(defaultLimits),200);
  await h.tickAt(62);
  const cleared=await h.view();
  assert.equal(cleared.analysis.blocked,null);
  assert.equal(cleared.meals[0].gap,true);
  assert.equal(cleared.meals[0].alert,false);
  assert.equal(h.sent.length,0);
  assert.equal(cleared.analysis.dismissedWarnings,undefined);
  assert.deepEqual(cleared.analysis.failedChecks,before.analysis.failedChecks);
});

test('only the displayed failures are dismissible and original checks survive new evidence and plan edits',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.length=180000;
  await h.run(await h.motion(eight+minute));
  const first=await h.view(),id=first.overview.actions['meal:breakfast'];
  h.e.historyID='short';
  h.e.length=33000;
  h.e.omitted=1;
  await h.run(await h.motion(eight+3*minute));
  assert.equal((await h.post(dismissPath,h.cookie,{id})).status,409);
  const second=await h.view();
  const latest=second.overview.actions['meal:breakfast'];
  assert.notEqual(id,latest);
  h.e.failed=true;
  assert.equal((await h.post(dismissPath,h.cookie,{id:latest})).status,503);
  h.e.failed=false;
  assert.equal((await h.view()).overview.actions['meal:breakfast'],latest);
  const saved=await h.post(dismissPath,h.cookie,{id:latest});
  assert.equal(saved.status,200);
  assert.deepEqual(saved.body.overview.hidden,['meal:breakfast']);
  assert.deepEqual(saved.body.analysis,second.analysis);
  assert.deepEqual(saved.body.analysis.failedChecks.map(f=>f.code),['duration','incomplete']);
  h.e.omitted=0;
  h.e.historyID='late-breakfast';
  await h.run(await h.motion(eight+6*minute));
  assert.equal((await h.view()).meals[0].ate,true);
  const edited=await savePlan(h,[{start:780,name:'Snack'}]);
  assert.equal(edited.analysis.dismissedWarnings,undefined);
  assert.deepEqual(edited.analysis.failedChecks.map(f=>f.code),['duration','incomplete']);
  const previous=await h.send('/api/v1/diary?day=2026-12-29',{cookie:h.cookie});
  assert.equal(previous.body.analysis.dismissedWarnings,undefined);
});

test('a red missed meal has no dismissal action and cannot be muted by a direct request',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.subscribe();
  await h.tickAt(0);
  h.e.now=eight+60*minute;
  const due=await h.view();
  assert.equal(due.meals[0].alert,true);
  assert.equal(due.overview,undefined);
  assert.equal((await h.post(dismissPath,h.cookie,{id:hash('meal:breakfast')})).status,409);
  assert.equal((await h.view()).meals[0].alert,true);
  await h.tickAt(62);
  assert.equal(h.sent.length,1);
  assert.equal(h.sent[0].message.meal,'Breakfast');
});

test('failures stay on the selected day through a successful non-meal, the deadline and later eating',async t=>{
  const h=await morning(t);
  const plan=planOf(await h.view());
  plan[0].start=480;
  await savePlan(h,plan);
  h.e.length=180000;
  await h.run(await h.motion(eight+minute));
  h.e.length=33000;
  h.e.historyID='short';
  h.e.omitted=1;
  await h.run(await h.motion(eight+3*minute));
  h.e.visits=[];
  h.e.omitted=0;
  h.e.historyID='no-food';
  await h.run(await h.motion(eight+5*minute));
  const later=await h.view();
  assert.equal(later.analysis.mode,'auto');
  assert.equal(later.analysis.last.complete,true);
  assert.deepEqual(later.analysis.failedChecks.map(f=>f.code),['duration','incomplete']);
  assert.equal(later.meals[0].ate,false);
  assert.equal(later.meals[0].gap,true);
  const earlier=await h.send('/api/v1/diary?day=2026-12-29',{cookie:h.cookie});
  assert.deepEqual(earlier.body.analysis.failedChecks,[]);
  assert.equal((await h.post('household',h.cookie,share)).status,200);
  h.e.claims=second;
  const member=await h.diary(await h.login());
  assert.equal(member.meals[0].gap,true);
  assert.equal(member.meals[0].checkFailed,true);
  assert.equal(member.analysis.attempts,later.analysis.attempts);
  assert.doesNotMatch(JSON.stringify(member),/failedChecks|incomplete|duration|lastMotion|"last"/);
  h.e.now=eight+60*minute;
  const due=await h.view();
  assert.equal(due.meals[0].alert,false);
  assert.equal(due.meals[0].gap,true);
  delete h.e.visits;
  h.e.historyID='confirmed-breakfast';
  await h.run(await h.motion(eight+65*minute));
  const ate=await h.view();
  assert.equal(ate.meals[0].ate,true);
  assert.equal(ate.meals[0].alert,false);
  assert.deepEqual(ate.analysis.failedChecks,later.analysis.failedChecks);
  assert.equal(h.count.paid,4);
});

test('replacing a meal leaves an unmatched failure in history even when its old coverage overlaps',async t=>{
  const h=await morning(t);
  const plan=planOf(await h.view());
  plan[0].start=480;
  await savePlan(h,plan);
  h.e.length=180000;
  await h.run(await h.motion(eight+minute));
  const before=await h.view();
  assert.equal(before.meals[0].checkFailed,true);
  const counts={...h.count};
  h.e.now=eight+15*minute;
  const edited=await savePlan(h,[{name:'Snack',start:490},planOf(before)[1]],h.cookie,{monitoring:60});
  assert.equal(edited.analysis.failedChecks[0].code,'duration');
  assert.equal(edited.analysis.failedChecks[0].meal,undefined);
  assert.equal(edited.meals[0].gap,true);
  assert.equal(edited.meals[0].checkFailed,false);
  assert.equal(edited.meals[0].alert,false);
  assert.deepEqual((await h.view()).meals,edited.meals);
  assert.deepEqual(h.count,counts);
});

test('a rejected OpenAI request reports an API failure while preserving the unknown charge hold',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.reject=503;
  await h.run(await h.motion());
  const d=await h.view();
  assert.equal(d.analysis.reason,'uncertain');
  assert.equal(d.analysis.last.status,'failed');
  assert.equal(d.analysis.last.code,'api');
  assert.equal(d.analysis.last.cost,null);
  assert.equal(d.analysis.used,1000000);
  assert.equal(d.meals[0].pending,false);
  assert.equal(d.meals[0].gap,true);
  assert.equal(h.count.paid,1);
});

test('raising 15 to 25 clears the block for both views without replaying a skip or declaring a missed meal',async t=>{
  const h=await pilot(t);
  assert.equal(await h.limits({...defaultLimits,burst:25}),200);
  h.e.visits=[];
  await h.start();
  for(let i=0;i<15;i++) {
    h.e.historyID='check-'+i;
    await h.run(await h.motion(eight+2*i*minute));
  }
  const prior=await h.view();
  assert.equal(prior.analysis.blocked,'daily');
  assert.equal(prior.analysis.last.complete,true);
  const counts={...h.count};
  await h.motion(eight+30*minute);
  const view=await h.view();
  assert.equal(view.analysis.last.status,'failed');
  assert.equal(view.analysis.last.code,'daily');
  assert.equal(view.analysis.last.cost,0);
  assert.equal(view.analysis.attempts,15);
  assert.equal(view.analysis.used,prior.analysis.used);
  assert.equal(view.meals[0].gap,true);
  assert.equal(view.meals[0].checkFailed,false);
  assert.equal(view.meals[0].alert,false);
  assert.equal(await h.limits({...view.analysis.limits,daily:25}),200);
  h.e.now=eight+60*minute;
  const after=await h.view();
  assert.equal(after.analysis.blocked,null);
  assert.equal(after.analysis.mode,'auto');
  assert.equal(after.analysis.attempts,15);
  assert.equal(after.analysis.limits.daily,25);
  assert.deepEqual(after.analysis.failedChecks,view.analysis.failedChecks);
  assert.equal(after.analysis.failedChecks[0].code,'daily');
  assert.equal(after.meals[0].due,true);
  assert.equal(after.meals[0].gap,true);
  assert.equal(after.meals[0].checkFailed,false);
  assert.equal(after.meals[0].alert,false);
  assert.equal((await h.post('household',h.cookie,share)).status,200);
  h.e.claims=second;
  const member=await h.diary(await h.login());
  assert.deepEqual(member.meals,after.meals);
  assert.equal(member.analysis.limits.daily,25);
  assert.equal(member.analysis.attempts,15);
  assert.equal(member.analysis.blocked,null);
  assert.doesNotMatch(JSON.stringify(member),/failedChecks|"code"|"last"/);
  assert.equal(h.queue.length,15);
  assert.deepEqual(h.count,counts);
});

test('two consecutive invalid results pause spending until the owner explicitly resumes',async t=>{
  const h=await pilot(t);
  await h.start();
  await h.run(await h.motion());
  h.e.bad=true;
  for(let i=1;i<=3;i++) {
    h.e.historyID='recording'+i;
    await h.run(await h.motion(eight+2*i*minute));
  }
  const d=await h.view();
  assert.equal(h.count.paid,3);
  assert.equal(d.analysis.used,300000);
  assert.equal(d.analysis.mode,'off');
  assert.equal(d.analysis.paused,true);
  assert.equal(d.analysis.reason,'interrupted');
  assert.equal(await h.mode('auto'),200);
  assert.equal((await h.view()).analysis.reason,null);
  assert.equal(h.count.paid,3);
});

const signInTimeout={failure:'exchange-timeout',code:'authTimeout',delayMs:5000};
const limited=(headers={})=>Response.json({error:{type:'rate_limit_error',code:'rate_limit_exceeded',
  message:'never-persist-this'}},{status:429,headers});
const overloaded=()=>Response.json({error:{type:'service_unavailable_error',code:'server_is_overloaded'}},{status:503});

test('a sign-in failure pauses two waiting checks immediately without fabricating timeouts or replacing the cause',async t=>{
  const h=await morning(t);
  const at=eight+75*minute+40000;
  const id=await h.motion(at);
  for(const offset of [32000,56000]) assert.equal((await h.event({at:at+offset})).status,200);
  assert.equal(h.queue.length,4); // Includes the successful earlier check.
  const before=await h.view(), payments=h.count.paid;
  h.e.identities=[signInTimeout,signInTimeout];
  const attempts=h.e.signIns;
  await h.run(id);
  const paused=await h.view();
  assert.equal(h.e.signIns-attempts,2);
  assert.equal(paused.analysis.mode,'off');
  assert.equal(paused.analysis.paused,true);
  assert.equal(paused.analysis.reason,'authTimeout');
  assert.deepEqual(paused.analysis.last,{at,status:'failed',code:'authTimeout',cost:0});
  assert.deepEqual(paused.analysis.failedChecks.map(x=>x.code),['authTimeout','paused','paused']);
  assert.equal(paused.analysis.used,before.analysis.used);
  assert.equal(paused.analysis.attempts,before.analysis.attempts);
  assert.equal(h.count.get,payments);
  assert.equal(h.count.uploads,payments);
  assert.equal(h.count.paid,payments);
  await h.start();
  const counts={...h.count};
  for(const queued of h.queue.slice(1)) await h.run(queued);
  h.e.now+=15*minute;
  const later=await h.view();
  assert.equal(later.analysis.reason,null);
  assert.equal(later.analysis.mode,'auto');
  assert.deepEqual(later.analysis.failedChecks,paused.analysis.failedChecks);
  assert.deepEqual(h.count,counts);
  assert.equal(later.meals[0].alert,false);
});

test('a transient sign-in failure can recover with a single retry before any media or model request',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.identities=[signInTimeout];
  const waits=[];
  h.e.waiting=ms=>waits.push(ms);
  await h.run(await h.motion());
  const view=await h.view();
  assert.deepEqual(waits,[5000]);
  assert.equal(h.e.signIns,2);
  assert.deepEqual(h.count,{history:1,get:1,uploads:1,paid:1,deletes:1,saves:1});
  assert.equal(view.analysis.mode,'auto');
  assert.equal(view.analysis.attempts,1);
  assert.equal(view.analysis.used,100000);
  assert.deepEqual(view.analysis.failedChecks,[]);
});

test('a temporary model rejection reuses one file, debits two attempts and saves one result across redelivery',async t=>{
  for(const [response,delay] of [[limited({'Retry-After':'7'}),7000],[overloaded(),5000]]) {
    const h=await pilot(t);
    await h.start();
    const waits=[];
    h.e.waiting=ms=>waits.push(ms);
    h.e.modelResponses=[response];
    const id=await h.motion();
    await h.run(id);
    await h.run(id);
    const d=await h.view();
    assert.deepEqual(waits,[delay]);
    assert.equal(h.e.signIns,1);
    assert.deepEqual(h.count,{history:1,get:1,uploads:1,paid:2,deletes:1,saves:1});
    assert.equal(d.analysis.attempts,2);
    assert.equal(d.analysis.used,1100000);
    assert.equal(d.analysis.burstAttempts,2);
    assert.equal(d.analysis.burstUsed,1100000);
    assert.equal(d.analysis.last.retryHold,true);
    assert.equal(d.analysis.last.cost,d.analysis.used);
    assert.equal(d.analysis.mode,'auto');
    assert.equal(d.visits.length,1);
    assert.deepEqual(d.analysis.failedChecks,[]);
    assert.doesNotMatch(JSON.stringify(d),/never-persist-this|wif-test|file-synthetic/);
  }
});

test('the broker permits one matching retry and rejects stale, malformed or unsafe requests',async t=>{
  const h=await pilot(t);
  await h.start();
  const id=await h.motion();
  const ticket=await h.broker({id,step:'prepare'});
  const pair={id,attempt:ticket.attempt};
  const retry=overrides=>h.broker({...pair,step:'retry',phase:'model',code:'rateLimit',...overrides});
  assert.equal((await retry({})).action,'stop');
  await h.broker({...pair,step:'upload',start:ticket.at,length:ticket.durationMs});
  await h.broker({...pair,step:'start'});
  for(const invalid of [{phase:['model']},{phase:'upload'},{code:'authTimeout'},{code:'api'},
    {code:'quota'},{code:'modelTimeout'},{attempt:'wrong'}])
    assert.equal((await retry(invalid)).action,'stop');
  assert.equal((await h.view()).analysis.attempts,1);
  assert.equal((await retry({})).action,'proceed');
  assert.equal((await retry({})).action,'stop');
  assert.equal((await retry({code:'overloaded'})).action,'stop');
  const {analysis}=await h.view();
  assert.equal(analysis.attempts,2);
  assert.equal(analysis.used,2000000);
});

test('worker uses separate upload and model timers and an explicit upload denial makes no paid request',async t=>{
  const h=await pilot(t);
  await h.start();
  const deadlines=[];
  const original=AbortSignal.timeout;
  t.mock.method(AbortSignal,'timeout',ms=>{
    deadlines.push(ms);
    return original(ms);
  });
  await h.run(await h.motion());
  assert.ok(deadlines.includes(45000));
  assert.ok(deadlines.includes(120000));
  assert.ok(!deadlines.includes(90000));
  h.e.historyID='denied';
  h.e.fileResponses=[new Response(null,{status:403})];
  await h.run(await h.motion(eight+2*minute));
  const {analysis}=await h.view();
  assert.equal(analysis.reason,'credentials');
  assert.equal(analysis.last.cost,0);
  assert.equal(analysis.attempts,1);
  assert.equal(h.count.uploads,2);
  assert.equal(h.count.paid,1);
  assert.equal(h.count.deletes,1);
});

test('the retry is shared across authentication, upload and model submission',async t=>{
  for(const stage of ['auth','upload','model']) {
    const h=await pilot(t);
    await h.start();
    if(stage==='auth') h.e.identities=[signInTimeout];
    if(stage==='upload') h.e.fileResponses=[limited()];
    h.e.modelResponses=[overloaded(),limited(),limited()];
    const waits=[];
    h.e.waiting=ms=>waits.push(ms);
    await h.run(await h.motion());
    const {analysis:a}=await h.view();
    assert.deepEqual(waits,[5000],JSON.stringify({stage,counts:h.count,last:a.last}));
    assert.equal(h.e.signIns,stage==='auth'?2:1);
    assert.equal(h.count.get,1);
    assert.equal(h.count.uploads,stage==='upload'?2:1);
    assert.equal(h.count.paid,stage==='model'?2:1);
    assert.equal(a.attempts,h.count.paid);
    assert.equal(a.used,h.count.paid*1000000);
    assert.equal(h.count.deletes,1);
    assert.equal(a.mode,'off');
    assert.equal(a.last.code,stage==='model'?'rateLimit':'overloaded');
    assert.equal(a.last.cost,null);
  }
});

test('quota, veto, unknown rejection, time and token limits prevent another paid request',async t=>{
  for(const [response,changes] of [
    [Response.json({error:{code:'project_spend_limit_exceeded'}},{status:429}),{}],
    [Response.json({error:{code:'insufficient_quota'}},{status:429}),{}],
    [limited({'x-should-retry':'false'}),{}],
    [limited({'retry-after':'500'}),{}],
    [limited({'retry-after':'70'}),{lifetime:240000}],
    [limited({'retry-after':'120'}),{remaining:275000}],
    [Response.json({error:{code:'unknown'}},{status:503}),{}],
    [Response.json({error:{code:'server_is_overloaded'},usage:{input_tokens:5}},{status:503}),{}]
  ]) {
    const h=await pilot(t);
    await h.start();
    const waits=[];
    Object.assign(h.e,changes,{modelResponses:[response],waiting:ms=>waits.push(ms)});
    await h.run(await h.motion());
    assert.deepEqual(waits,[]);
    assert.equal(h.count.uploads,1);
    assert.equal(h.count.paid,1);
    assert.equal(h.count.deletes,1);
    assert.equal((await h.view()).analysis.mode,'off');
  }
});

test('a pause during backoff or a lost retry approval cannot send a second analysis',async t=>{
  for(const lost of [false,true]) {
    const h=await pilot(t);
    await h.start();
    h.e.modelResponses=[limited()];
    h.e.lostRetry=lost;
    if(!lost) h.e.waiting=async()=>assert.equal(await h.mode('off'),200);
    const id=await h.motion();
    await h.run(id);
    await h.run(id);
    const d=await h.view();
    assert.equal(h.count.paid,1);
    assert.equal(h.count.uploads,1);
    assert.equal(h.count.deletes,1);
    assert.equal(d.analysis.mode,'off');
    assert.equal(d.analysis.attempts,lost?2:1);
    assert.equal(d.visits.length,0);
  }
});

test('the fifteenth model submission cannot start a sixteenth on a capacity rejection',async t=>{
  const h=await pilot(t);
  assert.equal(await h.limits({...defaultLimits,burst:25}),200);
  await h.start();
  for(let i=0;i<15;i++) {
    h.e.historyID='model-'+i;
    if(i===14) h.e.modelResponses=[overloaded()];
    await h.run(await h.motion(eight+i*2*minute));
  }
  const {analysis}=await h.view();
  assert.equal(analysis.blocked,'daily');
  assert.equal(analysis.attempts,15);
  assert.equal(analysis.last.code,'daily');
  assert.equal(h.count.paid,15);
  assert.equal(await h.mode('auto'),409);
});

test('a retry cannot use a thirteenth attempt inside four hours even when the daily cap allows it',async t=>{
  const h=await pilot(t);
  await h.start();
  for(let i=0;i<12;i++) {
    h.e.historyID='burst-'+i;
    if(i===11) h.e.modelResponses=[overloaded()];
    await h.run(await h.motion(eight+i*2*minute));
  }
  const {analysis}=await h.view();
  assert.equal(h.count.paid,12);
  assert.equal(h.count.deletes,12);
  assert.equal(analysis.burstAttempts,12);
  assert.equal(analysis.burstUsed,2100000);
  assert.equal(analysis.blocked,'burst');
  assert.equal(analysis.last.code,'burst');
  assert.equal(analysis.reason,'overloaded');
  assert.equal(analysis.mode,'off'); // An independent provider rejection still requires review.
});

test('a timed-out model request retains the hold, has a specific reason, and is never repeated',async t=>{
  const h=await pilot(t);
  await h.start();
  h.e.processing=()=>{throw new DOMException('secret details','TimeoutError')};
  const id=await h.motion();
  await h.run(id);
  await h.run(id);
  const {analysis}=await h.view();
  assert.equal(analysis.last.code,'modelTimeout');
  assert.equal(analysis.reason,'uncertain');
  assert.equal(analysis.used,1000000);
  assert.equal(h.count.paid,1);
  assert.equal(h.count.deletes,1);
  assert.doesNotMatch(JSON.stringify(analysis),/secret details/);
});

test('phone preferences share one endpoint and disabling one topic keeps the other enrolled',async t=>{
  const h=await clockPilot(t);
  await h.start();
  let phone=await h.enroll('cameraConnection');
  const other=await h.subscribe(h.cookie,h.endpoint('laptop'));
  assert.deepEqual(await h.status(phone),{enabled:true,registered:true,missedMeals:false,
    cameraConnection:true,deviceCount:2,householdAlerts:true});
  assert.equal((await h.status(other)).cameraConnection,false);
  const rows=(await h.post('notifications',phone,{action:'devices'})).body.devices;
  assert.deepEqual(rows.map(d=>[d.current,d.missedMeals,d.cameraConnection]),[[true,false,true],[false,true,false]]);
  const synced=await h.post('notifications',phone,{action:'sync',subscription:h.subscription});
  assert.equal(synced.body.cameraConnection,true);
  assert.equal(synced.body.missedMeals,false);
  assert.equal((await h.post('notifications',phone,{action:'test'})).body.outcome,'accepted');
  phone=await h.enroll('missedMeals',phone);
  assert.equal((await h.post('notifications',phone,{action:'test'})).status,429);
  assert.equal((await h.status(phone)).deviceCount,2);
  assert.equal((await h.status(phone)).cameraConnection,true);
  for(const command of [{action:'disable'},{action:'disable',topic:'unknown'},
    {action:'disable',topic:['missedMeals']},{action:'test',topic:'cameraConnection'}]) {
    const res=await h.post('notifications',phone,command);
    assert.equal(res.status,command.topic?422:409);
  }
  const disable=topic=>h.post('notifications',phone,{action:'disable',topic});
  const disabled=await disable('missedMeals');
  assert.equal(disabled.headers['Set-Cookie'],undefined);
  assert.equal(disabled.body.registered,true);
  assert.equal(disabled.body.missedMeals,false);
  assert.equal(disabled.body.cameraConnection,true);
  await h.tickAt(0);
  await h.tickAt(62);
  assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.subscription.endpoint,h.endpoint('laptop').endpoint]);
  phone=await h.enroll('missedMeals',phone);
  assert.equal((await disable('cameraConnection')).body.missedMeals,true);
  assert.equal((await h.status(phone)).cameraConnection,false);
  const last=await disable('missedMeals');
  assert.equal(last.body.registered,false);
  assert.match(last.headers['Set-Cookie'],/Max-Age=0/);
  assert.equal((await h.status(other)).deviceCount,1);
});

test('adding camera alerts preserves a missed-meal opt-in date and adding meals never backdates consent',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const phone=await h.subscribe(),laptop=await h.enroll('cameraConnection',h.cookie,h.endpoint('laptop'));
  await h.tickAt(0);
  h.e.now+=5*minute;
  await h.enroll('cameraConnection',phone);
  await h.enroll('missedMeals',laptop,h.endpoint('laptop'));
  await h.tickAt(62);
  assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.subscription.endpoint]);
});

test('a signed camera outage persists immediately without subscribers, including delayed or absent clock ticks',async t=>{
  for(const delivery of ['none','paused','late']) {
    const h=await clockPilot(t);
    await h.start();
    const member=await h.invite();
    if(delivery!=='none') {
      const phone=await h.enroll('cameraConnection',await h.subscribe());
      if(delivery==='paused') await h.opt(phone,'household',false);
    }
    h.e.now=eight+5*minute;
    for(let i=0;i<2;i++) await h.event({type:'device_offline'});
    h.e.now+=minute;
    const owner=await h.view();
    assert.equal(owner.analysis.cameraIssue,'cameraOffline');
    assert.equal(owner.meals[0].gap,true);
    assert.equal(owner.meals[0].cameraGap,true);
    assert.equal(owner.analysis.failedChecks.length,1);
    assert.equal(owner.overview?.actions?.['meal:breakfast'],undefined);
    const shared=await h.diary(member.cookie);
    assert.equal(shared.analysis.cameraIssue,'cameraOffline');
    assert.equal(shared.analysis.failedChecks,undefined);
    assert.equal(shared.meals[0].cameraGap,true);
    assert.equal((await h.post(dismissPath,h.cookie,{id:'a'.repeat(43)})).status,409);
    if(delivery==='late') await h.tickAt(80);
    else h.e.now=eight+80*minute;
    const after=await h.view();
    assert.equal(after.meals[0].alert,false,delivery);
    assert.equal(after.meals[0].gap,true,delivery);
    assert.equal(h.sent.length+h.count.get+h.count.paid+h.queue.length,0);
  }
});

test('five-minute confirmation, repeated outage, verified recovery and a second incident deliver one pair each',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const owner=await h.enroll('cameraConnection',await h.subscribe());
  const member=await h.invite();
  await h.subscribe(member.cookie,h.endpoint('meals'));
  await h.enroll('cameraConnection',member.cookie,h.endpoint('camera'));
  await h.tickAt(0);
  h.e.now=eight+4*minute;
  for(const event of [{source:'yard'},{owner:'different'},{at:eight-2*minute},{at:eight+9*minute}])
    await h.event({type:'device_offline',...event});
  assert.equal((await h.view()).analysis.cameraIssue,undefined);
  assert.equal(h.hint(),eight+62*minute);
  h.e.online=false;
  await h.event({type:'device_offline'});
  assert.equal(h.hint(),eight+9*minute);
  await h.tickAt(8);
  assert.equal(h.sent.length,0);
  await h.tickAt(9);
  const types=()=>h.sent.map(s=>s.message.type);
  assert.deepEqual(types(),['cameraOffline','cameraOffline']);
  assert.deepEqual(h.sent.map(s=>s.device.endpoint),[h.subscription.endpoint,h.endpoint('camera').endpoint]);
  for(const {message} of h.sent) {
    assert.deepEqual(Object.keys(message).sort(),['tag','type']);
    assert.match(message.tag,/^[\w-]{32}$/);
  }
  await h.event({type:'device_offline'});
  await h.tickAt(24);
  assert.equal(h.sent.length,2);
  // An online event is a hint. A negative status check keeps the banner up.
  await h.event({type:'device_online'});
  await h.tickAt(25);
  assert.equal((await h.view()).analysis.cameraIssue,'cameraOffline');
  assert.equal(h.sent.length,2);
  h.e.online=true;
  await h.event({type:'device_online'});
  await h.tickAt(26);
  assert.equal((await h.view()).analysis.cameraIssue,undefined);
  assert.deepEqual(types(),['cameraOffline','cameraOffline','cameraRestored','cameraRestored']);
  assert.notEqual(h.sent[0].message.tag,h.sent[2].message.tag);
  await h.event({type:'device_offline',at:eight+4*minute});
  assert.equal((await h.view()).analysis.cameraIssue,undefined);
  assert.equal((await h.post('notifications',owner,{action:'disable',topic:'cameraConnection'})).body.missedMeals,true);
  h.e.now=eight+27*minute;
  h.e.online=false;
  await h.event({type:'device_offline'});
  await h.tickAt(32);
  h.e.online=true;
  await h.tickAt(47);
  await h.tickAt(62);
  assert.deepEqual(types().slice(4),['cameraOffline','cameraRestored']);
  assert.ok(h.sent.slice(4).every(s=>s.device.endpoint===h.endpoint('camera').endpoint));
  assert.notEqual(h.sent[4].message.tag,h.sent[0].message.tag);
  assert.equal((await h.view()).meals[0].alert,false);
  assert.equal(h.count.get+h.count.paid+h.queue.length,0);
});

test('a brief interruption between meals needs no push or recording and a healthy meal can still alert',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.enroll('cameraConnection',await h.subscribe());
  await h.tickAt(0);
  await h.tickAt(62);
  h.e.now=eight+90*minute;
  await h.event({type:'device_offline'});
  assert.equal((await h.view()).analysis.cameraIssue,'cameraOffline');
  h.e.now+=minute;
  await h.event({type:'device_online'});
  await h.tickAt(92);
  await h.tickAt(95);
  const v=await h.view();
  assert.equal(v.analysis.cameraIssue,undefined);
  assert.equal(v.meals[0].alert,true);
  assert.equal(v.analysis.failedChecks.length,0);
  assert.deepEqual(h.sent.map(s=>s.message.meal),['Breakfast']);
  assert.equal(h.count.get+h.count.paid+h.queue.length,0);
});

test('persistent status or history failures report unavailable and require a successful retry of the failed check',async t=>{
  for(const fault of ['status','history']) {
    const h=await clockPilot(t);
    await h.start();
    await h.enroll('cameraConnection',await h.subscribe());
    const original=h.e.recording;
    h.e.recording=async (url,options)=>{
      if(url.includes('/'+fault)) throw Error('Private provider error');
      return original(url,options);
    };
    await h.tickAt(0);
    const start=fault==='history'?62:0;
    if(start) await h.tickAt(start);
    await h.tickAt(start+1);
    assert.equal(h.sent.length,0);
    assert.equal((await h.view()).analysis.cameraIssue,'cameraUnavailable');
    await h.tickAt(start+5);
    assert.deepEqual(h.sent.map(s=>s.message.type),['cameraUnavailable']);
    assert.doesNotMatch(JSON.stringify(await h.view()),/Private provider error/);
    h.e.recording=original;
    await h.tickAt(start+20);
    if(!start) await h.tickAt(62);
    assert.deepEqual(h.sent.map(s=>s.message.type),['cameraUnavailable','cameraRestored']);
    const v=await h.view();
    assert.equal(v.analysis.cameraIssue,undefined);
    assert.equal(v.meals[0].gap,true);
    assert.equal(v.meals[0].alert,false);
  }
});

test('a missing or late coverage check and a full diary never permit a false missed meal',async t=>{
  for(const reason of ['late','noOpen','count','bytes']) {
    const secret=randomBytes(32).toString('base64'),box=vault(secret);
    const h=await clockPilot(t,{secret});
    await h.start();
    await h.subscribe();
    const home=homeState(box,h.e.blob).household[0].id,key='DIARY#2026-12-30';
    const ctx='telltail:analysis:v1:test.example.org:'+home+':'+key;
    if(reason==='count' || reason==='bytes') {
      const gaps=Array.from({length:reason==='count'?100:1},(_,i)=>({
        id:String(i),start:new Date(eight-300000+i*1000).toISOString(),
        end:new Date(eight-1000).toISOString(),code:'expired'}));
      const page={visits:[],gaps,...(reason==='bytes'?{otherEvents:[{summary:'x'.repeat(331000)}]}:{})};
      h.rows.set(key,box.seal(page,ctx));
      h.e.online=false;
      await h.tickAt(0);
      await h.tickAt(62);
      assert.deepEqual(box.open(h.rows.get(key),ctx).gaps,gaps);
    } else {
      if(reason!=='noOpen') await h.tickAt(0);
      await h.tickAt(82);
      await h.tickAt(83);
    }
    const meal=(await h.view()).meals[0];
    assert.equal(meal.alert,false,reason);
    assert.equal(meal.gap,true,reason);
    assert.equal(h.sent.length,0,reason);
    assert.equal(h.hint()>h.e.now,true);
  }
});

test('access denied during recording preparation turns red and only a verified metadata recovery clears it',async t=>{
  for(const resource of ['history','configurations']) {
    const h=await clockPilot(t);
    await h.start();
    await h.enroll('cameraConnection');
    await h.tickAt(0);
    h.e.noHistory=false;
    const original=h.e.recording;
    h.e.recording=(url,opts)=>url.includes('/'+resource)?new Response(null,{status:403}):original(url,opts);
    const id=await h.motion(eight+2*minute);
    await h.run(id);
    const open=await h.view();
    assert.equal(open.analysis.mode,'off');
    assert.equal(open.analysis.cameraIssue,'cameraUnavailable');
    assert.equal(open.meals[0].cameraGap,true);
    assert.equal(open.overview?.actions?.system,undefined);
    assert.equal(open.overview?.actions?.['meal:breakfast'],undefined);
    assert.equal(h.sent.length,0);
    await h.tickAt(9);
    assert.deepEqual(h.sent.map(s=>s.message.type),['cameraUnavailable']);
    await h.tickAt(24);
    assert.equal((await h.view()).analysis.cameraIssue,'cameraUnavailable');
    h.e.recording=original;
    await h.tickAt(39);
    const after=await h.view();
    assert.equal(after.analysis.cameraIssue,undefined);
    assert.equal(after.analysis.mode,'off');
    assert.deepEqual(h.sent.map(s=>s.message.type),['cameraUnavailable','cameraRestored']);
    assert.equal(h.count.get+h.count.uploads+h.count.paid,0);
    assert.equal(h.hint(),0);
  }
});

test('removing the selected device or revoking Ring access confirms locally and never polls a revoked grant',async t=>{
  for(const revoke of ['device_removed','app_integration_removed']) {
    const h=await clockPilot(t);
    await h.start();
    await h.enroll('cameraConnection');
    await h.tickAt(0);
    const calls=h.calls.length;
    await h.event({type:revoke,source:revoke==='device_removed'?'food':account});
    await h.tickAt(4);
    assert.equal(h.sent.length,0);
    await h.tickAt(5);
    await h.tickAt(20);
    const v=await h.view();
    assert.equal(v.selectedCamera,null);
    assert.equal(v.analysis.cameraIssue,'cameraUnavailable');
    assert.equal(v.analysis.mode,'off');
    assert.equal(v.overview?.actions?.system,undefined);
    assert.equal(h.hint(),0);
    assert.equal(h.calls.length,calls);
    assert.deepEqual(h.sent.map(s=>s.message.type),['cameraUnavailable']);
    if(revoke==='device_removed') {
      assert.equal((await h.post('ring/refresh',h.cookie)).status,200);
      await h.choose(h.cookie);
      assert.equal(h.hint(),0);
      await h.start();
      await h.tickAt(21);
      assert.equal((await h.view()).analysis.cameraIssue,undefined);
      assert.deepEqual(h.sent.map(s=>s.message.type),['cameraUnavailable','cameraRestored']);
    }
  }
});

test('a lost claim or a racing clock cannot send two outage or recovery messages',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.enroll('cameraConnection');
  h.e.online=false;
  await h.tickAt(0);
  h.e.now=eight+5*minute;
  h.e.duringStatus=async()=>{h.e.failed=true};
  assert.equal((await h.tick()).statusCode,503);
  assert.equal(h.sent.length,0);
  h.e.failed=false;
  for(const [at,online] of [[6,false],[21,true]]) {
    h.e.online=online;
    h.e.duringStatus=async()=>{
      delete h.e.duringStatus;
      await h.tickAt(at);
    };
    await h.tickAt(at);
  }
  assert.deepEqual(h.sent.map(s=>s.message.type),['cameraOffline','cameraRestored']);
});

test('household pause, device opt-out and removed members stop both pushes but preserve coverage',async t=>{
  for(const action of ['household','device','member','watch']) {
    const h=await clockPilot(t);
    await h.start();
    const guest=await h.invite();
    const device=await h.enroll('cameraConnection',guest.cookie);
    h.e.online=false;
    await h.tickAt(0);
    h.e.duringStatus=async()=>{
      delete h.e.duringStatus;
      if(action==='household') await h.opt(h.cookie,'household',false);
      if(action==='device') await h.post('notifications',device,{action:'disable',topic:'cameraConnection'});
      if(action==='member') await h.post('household',h.cookie,{action:'remove',id:guest.id});
      if(action==='watch') await h.mode('off');
    };
    await h.tickAt(5);
    assert.equal(h.sent.length,0,action);
    const during=await h.view();
    assert.equal(during.analysis.cameraIssue,'cameraOffline',action);
    assert.equal(during.meals[0].gap,true,action);
    if(action==='watch') assert.equal(h.hint(),0);
    else {
      if(action==='household') await h.opt(h.cookie,'household',true);
      h.e.online=true;
      await h.tickAt(20);
      assert.equal(h.sent.length,0,action);
      assert.equal((await h.view()).analysis.cameraIssue,undefined);
    }
  }
});

test('positive eating evidence survives a camera outage without allowing a missed-meal push',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.enroll('cameraConnection',await h.subscribe());
  await h.tickAt(0);
  h.e.noHistory=false;
  await h.run(await h.motion(eight+minute));
  h.e.online=false;
  await h.event({type:'device_offline'});
  await h.tickAt(8);
  await h.tickAt(62);
  const v=await h.view();
  assert.equal(v.meals[0].ate,true);
  assert.equal(v.meals[0].gap,true);
  assert.equal(v.meals[0].alert,false);
  assert.equal(v.analysis.cameraIssue,'cameraOffline');
  assert.deepEqual(h.sent.map(s=>s.message.type),['cameraOffline']);
  assert.equal(h.count.paid,1);
});

test('an offline status at verification survives a pending non-meal review and recovery',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.enroll('cameraConnection',await h.subscribe());
  await h.tickAt(0);
  h.e.noHistory=false;
  h.e.visits=[];
  const id=await h.motion(eight+59*minute);
  h.e.processing=async()=>{
    h.e.online=false;
    await h.tickAt(62);
    assert.equal((await h.view()).meals[0].gap,true);
  };
  await h.run(id);
  h.e.online=true;
  await h.tickAt(67);
  const view=await h.view();
  assert.equal(view.analysis.cameraIssue,undefined);
  assert.equal(view.meals[0].gap,true);
  assert.equal(view.meals[0].alert,false);
  assert.equal(h.sent.length,0);
});

test('an exhausted Ring service outage prompts a status check while normal recording waits do not',async t=>{
  for(const status of [425,503]) {
    const h=await clockPilot(t);
    await h.start();
    await h.enroll('cameraConnection');
    await h.tickAt(0);
    h.e.noHistory=false;
    h.e.ringStatus=status;
    await h.run(await h.motion(eight+minute));
    const v=await h.view();
    assert.equal(v.analysis.cameraIssue,status===503?'cameraUnavailable':undefined);
    h.e.online=false;
    await h.tickAt(11);
    assert.deepEqual(h.sent.map(s=>s.message.type),status===503?['cameraOffline']:[]);
    assert.equal(h.count.paid+h.count.get,0);
  }
});

test('new devices do not inherit a recovery and disabling camera alerts keeps missed meals active',async t=>{
  const h=await clockPilot(t);
  await h.start();
  const phone=await h.enroll('cameraConnection',await h.subscribe());
  h.e.online=false;
  await h.tickAt(0);
  await h.tickAt(5);
  assert.deepEqual(h.sent.map(s=>s.message.type),['cameraOffline']);
  await h.enroll('cameraConnection',h.cookie,h.endpoint('later'));
  await h.post('notifications',phone,{action:'disable',topic:'cameraConnection'});
  h.e.online=true;
  await h.tickAt(20);
  await h.tickAt(62);
  await h.tickAt(300);
  await h.tickAt(362);
  assert.deepEqual(h.sent.map(s=>s.message.type??s.message.meal),['cameraOffline','Lunch']);
  assert.ok(h.sent.every(s=>s.device.endpoint===h.subscription.endpoint));
});

test('connection events and probes respect a manual pause and ignore a voluntary camera change',async t=>{
  const h=await clockPilot(t);
  await h.start();
  await h.enroll('cameraConnection');
  await h.tickAt(0);
  const before=h.calls.length;
  await h.mode('off');
  await h.event({type:'device_offline'});
  await h.tickAt(6);
  assert.equal(h.hint(),0);
  assert.equal((await h.view()).analysis.cameraIssue,undefined);
  await h.start();
  await h.choose(h.cookie,'yard');
  await h.event({type:'device_offline'});
  await h.tickAt(14);
  assert.equal(h.sent.length,0);
  assert.equal(h.calls.length,before);
  assert.equal((await h.view()).analysis.cameraIssue,undefined);
});
