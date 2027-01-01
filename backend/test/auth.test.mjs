import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {createApp} from '../server.mjs';
import {verifyIdentity,hash,sessions} from '../auth.mjs';

test('login lasts seven idle days or thirty total days, whichever comes first',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const day=86400000,start=Date.UTC(2027,0,1);
  for(const realm of ['owner','member']) {
    const logins=sessions(db,realm);
    const idle=logins.create('a',start),active=logins.create('b',start);
    assert.equal(logins.get(idle,start+7*day),undefined);
    for(const n of [1,7,13,19,25]) assert.equal(logins.get(active,start+n*day),'b');
    assert.equal(logins.get(active,start+30*day-1),'b');
    assert.equal(logins.get(active,start+30*day),undefined);
  }
});

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwk={...publicKey.export({format:'jwk'}),alg:'RS256',kid:'local',use:'sig'};
const origin='https://diary.example', clientID='test-client';
const now=Math.floor(Date.now()/1000);
function issue(claims={}) {
  const b=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
  const body=b({alg:'RS256',kid:'local'})+'.'+b({iss:'https://accounts.google.com',aud:clientID,sub:'test',
    exp:now+3600,iat:now,nonce:'nonce',...claims});
  return body+'.'+sign('RSA-SHA256',Buffer.from(body),privateKey).toString('base64url');
}
test('requires valid signed Google identity, expiry, issuer, audience and nonce',()=>{
  const validate=token=>verifyIdentity(token,[jwk],clientID,'nonce');
  assert.deepEqual(validate(issue({email:'ignored@example.org'})),{sub:'test'});
  for(const claims of [{exp:now-1},{iat:now+900},{iss:'another'},{azp:'other'},{aud:'bad'},{nonce:'bad'},{sub:''}])
    assert.throws(()=>validate(issue(claims)),{status:401});
  assert.throws(()=>validate(issue().replace(/\..+$/,'.e30.invalid')),{status:401});
});

// Run the same Node handler in memory. Substitute only Google's two HTTPS endpoints.
test('login through logout with two identities, one-use callbacks and owner-only reads',async()=>{
  const db=new DatabaseSync(':memory:');
  const challenges=new Map();
  const googleRequest=async(url,opts)=>{
    if (url.endsWith('/certs')) return Response.json({keys:[jwk]});
    assert.equal(url,'https://oauth2.googleapis.com/token');
    const sub=opts.body.get('code');
    const p=challenges.get(sub);
    assert.equal(p.get('code_challenge'),hash(opts.body.get('code_verifier')));
    return Response.json({id_token:issue({sub,nonce:p.get('nonce')})});
  };
  const app=createApp({origin,clientID,clientSecret:'test',googleRequest,db,secret:randomBytes(32).toString('base64')});
  const send=async(url,cookie='',body=null,from=origin)=>{
    const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
    Object.assign(req,{method:body?'POST':'GET',url,headers:{host:'diary.example',origin:from,cookie,
      'content-type':'application/json','x-telltail':'1'}});
    const headers={};
    const res={setHeader(k,v){headers[k]=v},writeHead(s,h){this.status=s;Object.assign(headers,h)},
      end(data){this.body=data&&JSON.parse(data)},headers};
    await app.listeners('request')[0](req,res);
    return res;
  };
  const login=async sub=>{
    const begin=await send('/auth/google');
    const p=new URL(begin.headers.Location).searchParams;
    assert.equal(p.get('scope'),'openid');
    challenges.set(sub,p);
    const stateCookie=begin.headers['Set-Cookie'].split(';')[0];
    const callback='/auth/callback?code='+sub+'&state='+p.get('state');
    assert.equal((await send(callback)).headers.Location,'/?signin=failed');
    const result=await send(callback,stateCookie);
    assert.equal(result.headers.Location,'/');
    assert.equal((await send(callback,stateCookie)).headers.Location,'/?signin=failed');
    const cookie=result.headers['Set-Cookie'][1];
    assert.match(cookie,/^__Host-telltail=.*Max-Age=2592000; HttpOnly; SameSite=Lax; Secure/);
    return cookie.split(';')[0];
  };
  const a=await login('first'),b=await login('second');
  const path='/api/v1/diary';
  assert.equal((await send(path)).status,401);
  assert.equal((await send('/auth/example','',{})).status,401);
  for(const action of ['log','review','remove','serve','replay','recover','add','edit','delete']) {
    const request={revision:0,command:{action,scenario:'complete'}};
    assert.equal((await send(path,a,request)).status,403);
  }
  assert.equal((await send('/Local/report.json',a)).status,404);
  const profile=(await send(path,a)).body;
  const mutation={revision:0,command:{action:'preferences',timeZone:profile.timeZone,schedule:profile.schedule,
    name:'First cat',visits:[{activity:'EATING_DRY'}]}};
  assert.equal((await send(path,a,mutation,'https://different.example')).status,403);
  const saved=await send(path,a,mutation);
  assert.equal(saved.body.name,'First cat');
  assert.equal(saved.body.visits.length,0);
  assert.equal((await send(path+'?owner=first',b)).body.name,'My cat');
  assert.equal((await send(path,a)).body.name,'First cat');
  assert.equal((await send('/api/v1/videos',a)).status,404);
  assert.equal((await send('/api/v1/diary/visits',a,{})).status,404);
  assert.equal((await send(path,a)).headers['Cache-Control'],'private, no-store');
  assert.equal((await send('/auth/logout',a,{})).status,200);
  assert.equal((await send(path,a)).status,401);
  assert.equal((await send(path,b)).status,200);
  db.close();
});
