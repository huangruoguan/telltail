import {createHmac,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {createApp} from '../backend/server.mjs';

// Offline smoke test. Exercise the signature guard with an unlinked synthetic
// account, an ephemeral database and no reachable provider HTTP clients.
const unavailable=()=>{throw new Error('Network access disabled.')};
const db=new DatabaseSync(':memory:');
const {RING_CLIENT_ID:clientID,RING_CLIENT_SECRET:clientSecret,RING_HMAC_KEY:hmacKey}=process.env;
for(const name of ['RING_CLIENT_ID','RING_CLIENT_SECRET','RING_HMAC_KEY']) delete process.env[name];
let app;
try {
  app=createApp({db,origin:'https://staging.invalid',secret:randomBytes(32).toString('base64'),
    clientID:'offline',clientSecret:'offline',googleRequest:unavailable,
    ringConfig:{ownerEmail:'test@example.invalid',clientID,clientSecret,hmacKey,request:unavailable}});
  const raw=Buffer.from(JSON.stringify({meta:{account_id:'offline',request_id:'sample'},
    data:{type:'motion_detected',id:'sample',attributes:{source:'offline',timestamp:Date.now()}}}));
  const signature='sha256='+createHmac('sha256',hmacKey).update(raw).digest('hex');
  async function receive(data) {
    const req=Object.assign(Readable.from([data]),{method:'POST',url:'/ring/webhook',
      headers:{host:'staging.invalid','x-signature':signature,'content-type':'application/json'}});
    let status;
    await app.listeners('request')[0](req,{setHeader(){},writeHead(code){status=code},end(){}});
    return status;
  }
  if(await receive(raw)!==200 || await receive(Buffer.concat([raw,Buffer.from(' ')]))!==401)
    throw new Error('Unexpected webhook result.');
  console.log('Offline only: staging loaded. Signed test event accepted and changed payload rejected.');
} catch {
  console.error('Offline staging check failed. Check the Ring configuration.');
  process.exitCode=1;
} finally {
  app?.emit('close');
  db.close();
}
