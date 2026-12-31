import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {createApp,isPublicAsset} from '../backend/server.mjs';
import {vault} from '../backend/auth.mjs';
import {verifiedNotification} from '../backend/ring.mjs';
import {recordingDiagnostic} from '../backend/recording-check.mjs';
import {analysisJobs} from '../backend/analysis-jobs.mjs';

// One household, metadata only. Rehydrate the existing synchronous repositories
// per invocation, including short-lived login continuations. No Lambda disk.
const maps=['google','pending','redirects','exchanges','used'];
const tables={
  sessions:['digest','owner','idle','expiry'],
  diaries:['owner','revision','body'],
  household:['id','body'],
  ring_staging:['realm','owner','body']
};
const dynamic=new Set(['POST /api/v1/analysis','GET /auth/google','GET /auth/callback','GET /ring/link','POST /auth/logout',
  'POST /ring/token','POST /ring/webhook','GET /api/v1/session','POST /api/v1/ring/confirm',
  'GET /api/v1/household','POST /api/v1/household','POST /api/v1/ring/check-recording','POST /api/v1/ring/check-hostname',
  'POST /api/v1/ring/cancel','POST /api/v1/ring/refresh','GET /api/v1/diary','POST /api/v1/diary']);
const error=statusCode=>({statusCode,headers:{'cache-control':'no-store','content-type':'application/json'},
  body:'{"error":"Staging request unavailable."}'});

// A legacy Lambda must fail closed if it encounters a household snapshot.
// Otherwise it can discard the new table and create an empty second diary.
const format=Buffer.from('TT-HOME1');
function unpack(crypto,data,host) {
  if(!data) return;
  const bytes=Buffer.from(data);
  if(bytes.subarray(0,format.length).equals(format)) {
    const state=crypto.open(bytes.subarray(format.length),'telltail:home:v1:'+host);
    if(state.household?.length!==1) throw Error('Invalid household state');
    return state;
  }
  return crypto.open(bytes,'telltail:pilot:v1:'+host);
}

function restore(db,data) {
  for(const [table,columns] of Object.entries(tables)) {
    const insert=db.prepare('INSERT INTO '+table+' ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
    for(const row of data?.[table]??[])
      insert.run(...columns.map(c=>c==='body'?Buffer.from(row.body,'base64'):row[c]));
  }
}
function snapshot(db,flows,now) {
  const state={};
  db.prepare('DELETE FROM sessions WHERE idle<=? OR expiry<=?').run(now,now);
  for(const [table,columns] of Object.entries(tables)) {
    state[table]=db.prepare('SELECT '+columns.join(',')+' FROM '+table).all();
    for(const row of state[table]) if(row.body) row.body=Buffer.from(row.body).toString('base64');
  }
  for(const k of maps) state[k]=[...flows[k]].filter(([,v])=>v.expires>now);
  return state;
}
async function dispatch(app,method,url,headers,raw) {
  const req=Object.assign(Readable.from(raw.length?[raw]:[]),{method,url,headers});
  const out={headers:{},body:'',isBase64Encoded:false};
  const res={
    setHeader(k,v) {
      const name=k.toLowerCase();
      if(name==='set-cookie') out.cookies=[].concat(v);
      else out.headers[name]=v;
    },
    writeHead(status,extra={}) {
      out.statusCode=status;
      for(const [k,v] of Object.entries(extra)) this.setHeader(k,v);
    },
    end(value) {
      out.isBase64Encoded=Buffer.isBuffer(value);
      out.body=out.isBase64Encoded?value.toString('base64'):value??'';
    }
  };
  await app.listeners('request')[0](req,res);
  return out;
}

export function stagingHandler({origin,configuration,store,enqueue,clock=Date.now}) {
  const host=new URL(origin).host;
  return async function handle(event) {
    let app,db,lock;
    try {
      const {rawPath:path,rawQueryString:query='',headers:incoming={},requestContext:rc}=event;
      // Only a direct InvokeFunction can supply this top-level envelope.
      // Never route a browser body, query string or header to the broker.
      const internal=enqueue && event.analysisJob && Object.keys(event).length===1;
      const method=rc?.http?.method;
      if(!internal && (event.version!=='2.0' || rc?.domainName!==host || incoming.host!==host)) return error(403);
      // Public release metadata uses no secrets, sessions, storage or camera calls.
      if(method==='GET' && path==='/version.json') {
        const at=process.env.RELEASED_AT;
        return {statusCode:200,headers:{'cache-control':'no-store','content-type':'application/json'},
          body:JSON.stringify({revision:'__TELLTAIL_BUILD__',releasedAt:/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(at)?at:null})};
      }
      const asset=method==='GET' && isPublicAsset(path);
      if(!internal && !asset && !dynamic.has(method+' '+path)) return error(404);
      if(query.length>4096 || (event.body?.length??0)>90000) return error(413);
      const raw=Buffer.from(event.body??'',event.isBase64Encoded?'base64':'utf8');
      if(raw.length>(path==='/ring/webhook'?65536:8192)) return error(413);
      if(path==='/ring/webhook' && !/^sha256=[a-f0-9]{64}$/i.test(incoming['x-signature']??'')) return error(401);
      const headers={...incoming,cookie:(event.cookies??[]).join('; ')};
      const url=path+(query?'?'+query:'');
      const cfg=await configuration();
      if(!cfg) return error(503);
      db=new DatabaseSync(':memory:');
      if(asset) {
        app=createApp({db,origin,clientID:cfg.clientID,clientSecret:cfg.clientSecret,secret:cfg.secret});
        return await dispatch(app,method,url,headers,raw);
      }
      if(path==='/ring/webhook') {
        try {verifiedNotification(raw,incoming['x-signature'],cfg.ringConfig.hmacKey)}
        catch(e) {return error(e.status??400)}
      }
      const crypto=vault(cfg.secret);
      // Acknowledge only after committing under the same lease. An overlapping
      // delivery gets a retryable response instead of losing a concurrent write.
      lock=await store.claim();
      const prior=unpack(crypto,lock.data,host);
      const continuation=Object.fromEntries(maps.map(k=>[k,new Map((prior?.[k]??[]).filter(([,v])=>v.expires>clock()))]));
      continuation.restore=()=>restore(db,prior);
      const changes=new Map();
      let jobs,context;
      const analysis=enqueue && ((home,ring)=>{
        context=key=>'telltail:analysis:v1:'+host+':'+home.id+':'+key;
        jobs=analysisJobs({home,ring,clock,enqueue,request:cfg.ringConfig.request,
          async read(key) {
            if(changes.has(key)) return changes.get(key);
            const bytes=await store.read(key);
            if(bytes) return crypto.open(bytes,context(key));
          },
          write(key,value){changes.set(key,value)}
        });
        return jobs;
      });
      let committing=false;
      const commit=async()=>{
        committing=true;
        const next=snapshot(db,continuation,clock());
        const sealed=Buffer.concat([format,crypto.seal(next,'telltail:home:v1:'+host)]);
        if(sealed.length>370000) throw Error('Household capacity reached.');
        const updates=[...changes].map(([key,value])=>{
          const bytes=crypto.seal(value,context(key));
          if(bytes.length>370000) throw Error();
          return [key,bytes];
        });
        await store.finish(lock,sealed,updates);
        lock=undefined;
      };
      // The one-time check commits its marker and releases the lease before
      // requesting any media. Nothing after that point can enter the snapshot.
      const diagnostic=home=>recordingDiagnostic({store:home,clock,request:cfg.ringConfig.request??fetch,commit});
      app=createApp({...cfg,db,origin,clock,continuation,diagnostic,analysis});
      const result=internal?await jobs.broker(event.analysisJob):await dispatch(app,method,url,headers,raw);
      // A storage error during admission must roll back the receipt too.
      // An explicit enqueue 503 preserves its pending job for Ring's retry.
      if(path==='/ring/webhook' && result.statusCode===500) return error(503);
      if(lock && committing) return error(503); // A failed reservation must never be retried here.
      if(lock) await commit();
      return result;
    } catch {
      // Never serialize upstream failures, raw headers, request URLs, credentials
      // or database values into responses or CloudWatch.
      return error(503);
    } finally {
      if(lock) await store.finish(lock).catch(()=>{});
      app?.emit('close');
      db?.close();
    }
  };
}
