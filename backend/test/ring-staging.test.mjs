import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,generateKeyPairSync,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {createApp} from '../server.mjs';
import {stagingHandler} from '../../aws/staging.mjs';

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
    throw Error('Unexpected network destination');
  };
  const cfg={secret:randomBytes(32).toString('base64'),clientID:'test',clientSecret:'test',
    googleRequest,ringConfig:{...config,request},...override};
  const app=createApp({db,origin,...cfg,clock:()=>env.now});
  t.after(()=>{app.emit('close');db.close()});
  async function send(url,{cookie='',raw,type=json,headers={}}={}) {
    if(aws) {
      const store={
        async claim(){if(env.busy) throw Error('Busy'); return {data:env.blob}},
        async finish(lock,bytes){if(env.failed) throw Error('Failure'); if(bytes) env.blob=bytes}
      };
      // Simulate a fresh Lambda and SQLite connection for every HTTP request.
      const run=stagingHandler({origin,store,clock:()=>env.now,configuration:async()=>cfg});
      const [rawPath,rawQueryString='']=url.split('?');
      const r=await run({version:'2.0',rawPath,rawQueryString,cookies:cookie.split('; '),
        headers:{host:'test.example.org','content-type':type,...headers},
        requestContext:{domainName:'test.example.org',http:{method:raw===undefined?'GET':'POST'}},
        isBase64Encoded:true,body:raw===undefined?'':Buffer.from(raw).toString('base64')});
      return {status:r.statusCode,headers:{Location:r.headers.location,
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
  async function login() {
    const start=await send('/auth/google');
    const params=new URL(start.headers.Location).searchParams;
    nonce=params.get('nonce');
    assert.equal(params.get('scope'),'openid email');
    const result=await send('/auth/callback?code=one&state='+params.get('state'),
      {cookie:start.headers['Set-Cookie'].split(';')[0]});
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
  return {env,calls,db,send,login,exchange,redirect,post,session,diary,link,choose,event};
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
