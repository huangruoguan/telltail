import {DatabaseSync} from 'node:sqlite';
import {Readable} from 'node:stream';
import {createApp,diaryWriteBytes,isPublicAsset,responseHeaders,signedOutReply} from '../backend/server.mjs';
import {hash,vault} from '../backend/auth.mjs';
import {householdAccess,householdStore} from '../backend/household.mjs';
import {ringRealm} from '../backend/ring-staging.mjs';
import {verifiedNotification} from '../backend/ring.mjs';
import {analysisJobs} from '../backend/analysis-jobs.mjs';
import {clockKey,notificationKey} from '../backend/meal-clock.mjs';
import {deliverNotifications,mealNotifications,runMealClock} from '../backend/notifications.mjs';

// Rehydrate one household's encrypted state and synchronous repositories
// only when needed, including short-lived login continuations. No Lambda disk.
const maps=['google','pending','redirects','exchanges','used'];
const tables={
  sessions:['digest','owner','idle','expiry'],
  diaries:['owner','revision','body'],
  household:['id','body'],
  ring_staging:['realm','owner','body']
};
const dynamic=new Set(['POST /api/v1/analysis','GET /auth/google','GET /auth/callback','GET /ring/link','POST /auth/logout',
  'GET /api/v1/notifications','POST /api/v1/notifications',
  'GET /api/v1/theme.m4a',
  'POST /api/v1/warnings/dismiss',
  'POST /ring/token','POST /ring/webhook','GET /api/v1/session','POST /api/v1/ring/confirm',
  'GET /api/v1/household','POST /api/v1/household',
  'POST /api/v1/ring/cancel','POST /api/v1/ring/refresh','GET /api/v1/diary','POST /api/v1/diary']);
const error=statusCode=>({statusCode,headers:{'cache-control':'no-store','content-type':'application/json'},
  body:'{"error":"Staging request unavailable."}'});
const browserHeaders=Object.fromEntries(Object.entries(responseHeaders(true)).map(([k,v])=>[k.toLowerCase(),v]));
const recordContext=(host,id,key)=>'telltail:analysis:v1:'+host+':'+id+':'+key;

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
// Reuse the ordinary session and membership checks on a disposable copy.
// Neither an idle-time refresh nor a legacy upgrade can escape this lookup.
async function needsBrowserLease({sid,flow,device},store,host,config,clock) {
  const data=await store.read('staging-v1');
  if(!data) return false;
  const crypto=vault(config.secret);
  const state=unpack(crypto,data,host);
  if(flow) {
    const digest=hash(flow);
    return state.google?.some(([id,item])=>id===digest && item.expires>clock());
  }
  const db=new DatabaseSync(':memory:');
  try {
    const home=householdStore({db,crypto,realm:ringRealm(config.ringConfig),restore:()=>restore(db,state)});
    const access=householdAccess({store:home,crypto,ownerEmail:config.ringConfig.ownerEmail,clock});
    if(access.session(sid)) return true;
    if(!device) return false;
    const prefs=await store.read(notificationKey);
    if(!prefs) return false;
    const id=hash(device);
    return crypto.open(prefs,recordContext(host,home.id,notificationKey)).devices.some(d=>d.id===id);
  } finally {db.close()}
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

export function stagingHandler({origin,configuration,store,enqueue,clock=Date.now,push,report=()=>{}}) {
  const host=new URL(origin).host;
  const notificationTask=task=>transaction({},task);
  return async function handle(event) {
    // API Gateway never passes the request body as a top-level envelope.
    // A disabled or idle timer costs only one strongly consistent tiny read.
    if(event?.mealClock==='v1' && Object.keys(event).length===1 && enqueue && push) {
      try {
        const bytes=await store.read(clockKey);
        const at=bytes && Number(Buffer.from(bytes).toString('ascii'));
        if(Number.isSafeInteger(at) && at>0 && at<=clock())
          await runMealClock(notificationTask,push,origin,report);
        return {statusCode:204};
      } catch {report('clock-unavailable');return error(503)}
    }
    return transaction(event);
  };
  async function transaction(event,task) {
    let app,db,lock;
    try {
      const {rawPath:path,rawQueryString:query='',headers:incoming={},requestContext:rc}=event;
      // Only a direct InvokeFunction can supply this top-level envelope.
      // Never route a browser body, query string or header to the broker.
      const internal=task || (enqueue && event.analysisJob && Object.keys(event).length===1);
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
      const diaryWrite=method==='POST' && path==='/api/v1/diary';
      const limit=diaryWrite?diaryWriteBytes:path==='/ring/webhook'?65536:8192;
      if(query.length>4096 || (event.body?.length??0)>(diaryWrite?Math.ceil(limit/3)*4:90000)) return error(413);
      const raw=Buffer.from(event.body??'',event.isBase64Encoded?'base64':'utf8');
      if(raw.length>limit) return error(413);
      if(path==='/ring/webhook' && !/^sha256=[a-f0-9]{64}$/i.test(incoming['x-signature']??'')) return error(401);
      const headers={...incoming,cookie:(event.cookies??[]).join('; ')};
      const url=path+(query?'?'+query:'');
      let cfg;
      if(!internal && !asset) {
        const reply=await signedOutReply({method,path,headers,origin},async credentials=>{
          cfg=await configuration();
          if(!cfg) throw Error('Configuration unavailable');
          return needsBrowserLease(credentials,store,host,cfg,clock);
        });
        if(reply) return {
          statusCode:reply.status,
          headers:{...browserHeaders,...(reply.location?{location:reply.location}:{'content-type':'application/json; charset=utf-8'})},
          ...(reply.cookies?{cookies:reply.cookies}:{}),body:reply.location?'':JSON.stringify(reply.body)
        };
      }
      cfg??=await configuration();
      if(!cfg) return error(503);
      db=new DatabaseSync(':memory:');
      if(asset) {
        app=createApp({db,origin,clientID:cfg.clientID,clientSecret:cfg.clientSecret,secret:cfg.secret});
        return await dispatch(app,method,url,headers,raw);
      }
      let changesCamera=false;
      if(path==='/ring/webhook') {
        try {
          const event=verifiedNotification(raw,incoming['x-signature'],cfg.ringConfig.hmacKey);
          changesCamera=['app_integration_removed','device_removed'].includes(event.data.type);
        }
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
      let jobs,context,notifications,testDelivery;
      const analysis=enqueue && ((home,ring)=>{
        context=key=>recordContext(host,home.id,key);
        const options={home,ring,clock,enqueue,request:cfg.ringConfig.request,
          async read(key) {
            if(changes.has(key)) return changes.get(key);
            const bytes=await store.read(key);
            if(bytes) return crypto.open(bytes,context(key));
          },
          write(key,value){changes.set(key,value)}
        };
        jobs=analysisJobs(options);
        if(push) notifications=mealNotifications({...options,jobs,push,queueTest:item=>{testDelivery=item}});
        return {...jobs,notifications};
      });
      app=createApp({...cfg,db,origin,clock,continuation,analysis});
      const result=task?await task(notifications):internal?await jobs.broker(event.analysisJob):
        await dispatch(app,method,url,headers,raw);
      // A storage error during admission must roll back the receipt too.
      // An explicit enqueue 503 preserves its pending job for Ring's retry.
      if(path==='/ring/webhook' && result.statusCode===500) return error(503);
      // Camera signals, edits and safety pauses can all change the next check.
      const schedulingEdit=result?.statusCode===200 && method==='POST' && (changesCamera ||
        ['/api/v1/diary','/api/v1/analysis','/api/v1/ring/confirm','/api/v1/ring/refresh'].includes(path));
      if(!task && notifications && (schedulingEdit || jobs.clockChanged || changes.get('ANALYSIS#STATE')?.mode==='off'))
        await notifications.reschedule(diaryWrite && schedulingEdit);
      const next=snapshot(db,continuation,clock());
      const sealed=Buffer.concat([format,crypto.seal(next,'telltail:home:v1:'+host)]);
      if(sealed.length>370000) throw Error('Household capacity reached.');
      const updates=[...changes].map(([key,value])=>{
        // The idle hint contains only epoch milliseconds. Enrollment, keys
        // and delivery records stay inside the authenticated household vault.
        const bytes=key===clockKey?Buffer.from(String(value)):crypto.seal(value,context(key));
        if(bytes.length>370000) throw Error();
        return [key,bytes];
      });
      await store.finish(lock,sealed,updates);
      lock=undefined;
      // Never send on a failed commit or hold the household lease during I/O.
      if(testDelivery && result.statusCode===200) {
        const [outcome]=await deliverNotifications(notificationTask,push,origin,report,[testDelivery]);
        result.body=JSON.stringify({outcome});
      }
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
  }
}
