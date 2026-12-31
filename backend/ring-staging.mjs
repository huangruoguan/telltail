import {createHmac,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {hash,requireThat} from './auth.mjs';
import {sharedDevices,sharedCameras,verifiedNotification,motionFrom} from './ring.mjs';
import {activeWindows,bindLegacyRecords} from './monitoring.mjs';

// Single-household, single-process staging. No media or model dependencies.
// Only exchange an authorization code with Ring, never with a URL in a request.
const tokenURL='https://oauth.ring.com/oauth/token';
const base='https://api.amazonvision.com/v1';
const integrations=base+'/accounts/me/app-integrations';
const ttl=600000;
const receiptTTL=86400000;
const opaque=()=>randomBytes(32).toString('base64url');
const string=x=>typeof x==='string' && x.length>0;
const header=(hardwareID)=>({'User-Agent':'Telltail/0.1',Hardware_Id:hardwareID});
const validEmail=s=>string(s) && /^[^\s@]+@[^\s@]+$/.test(s);
function once(params,name) {
  const values=params.getAll(name);
  requireThat(values.length===1 && string(values[0]));
  return values[0];
}

// Keep the pilot's login namespace and validate it before opening any storage.
export function ringRealm({clientID,clientSecret,hmacKey,ownerEmail}) {
  if(![clientID,clientSecret,hmacKey].every(string) || !validEmail(ownerEmail))
    throw new Error('Ring staging requires Ring credentials and the allowed Google email.');
  return hash(JSON.stringify(['ring-staging',clientID,ownerEmail.toLowerCase()]));
}
export function ringStaging({store,clock,config,continuation}) {
  const {clientID,clientSecret,hmacKey,ownerEmail,request=fetch}=config;
  const {pending=new Map(),redirects=new Map(),exchanges=new Map(),used=new Map()}=continuation??{};
  let linking, refreshing;
  const {getGrant:current,saveGrant:save,transaction}=store;
  function prune() {
    for(const map of [pending,redirects,exchanges,used])
      for(const [id,item] of map) if(item.expires<=clock()) map.delete(id);
  }
  function expireReceipts() {
    const record=current();
    if(!record) return;
    const receipts=record.receipts.filter(r=>r.at>clock()-receiptTTL);
    const offline=record.offline?.filter(r=>r.at>clock()-receiptTTL);
    if(receipts.length!==record.receipts.length || offline?.length!==record.offline?.length)
      save({...record,receipts,offline});
  }
  expireReceipts();
  const timer=setInterval(()=>{
    prune();
    try {expireReceipts()} catch {console.error('Ring receipt cleanup failed. Will retry.')}
  },30000).unref();
  async function json(url,options) {
    const r=await request(url,{...options,redirect:'error',cache:'no-store',signal:AbortSignal.timeout(7000)});
    requireThat(r.ok,502,'Ring could not complete the connection. Start again in Ring.');
    return r.json();
  }
  async function exchange(hardwareID,grant) {
    const body=new URLSearchParams({client_id:clientID,client_secret:clientSecret,...grant});
    const t=await json(tokenURL,{method:'POST',body,headers:{...header(hardwareID),
      'Content-Type':'application/x-www-form-urlencoded'}});
    requireThat(string(t?.access_token) && string(t.refresh_token) &&
      Number.isSafeInteger(t.expires_in) && t.expires_in>0,502);
    return {token:t.access_token,refresh:t.refresh_token,expiresAt:clock()+t.expires_in*1000,hardwareID};
  }
  function api(creds,url,method='GET',body) {
    return json(url,{method,headers:{...header(creds.hardwareID),'Content-Type':'application/json',
      Authorization:'Bearer '+creds.token},body:JSON.stringify(body)});
  }
  async function receive(code) {
    const creds=await exchange(randomUUID(),{grant_type:'authorization_code',code});
    const {data}=await api(creds,base+'/users/me');
    requireThat(data?.type==='users' && string(data.id) && validEmail(data.attributes?.email),502);
    // Keep only the latest unclaimed grant for a given Ring account.
    pending.set(data.id,{creds,email:data.attributes.email,expires:clock()+ttl,grant:opaque()});
  }
  async function token(form) {
    prune();
    requireThat(once(form,'client_id')===clientID,403);
    const code=once(form,'code'), id=hash(code);
    if(exchanges.has(id)) return exchanges.get(id).work;
    requireThat(exchanges.size<20 && pending.size<10,429);
    const work=receive(code);
    exchanges.set(id,{expires:clock()+ttl,work});
    try {await work; delete exchanges.get(id).work} catch(e) {exchanges.delete(id);throw e}
  }
  function redirect(query) {
    prune();
    const time=once(query,'time'), nonce=once(query,'nonce'), age=clock()-Number(time);
    requireThat(/^\d{13}$/.test(time) && age>=0 && age<ttl && /^[\w-]{43}$/.test(nonce),400);
    requireThat(redirects.size<20,429);
    const cookie=opaque();
    redirects.set(hash(cookie),{time,nonce,challenge:opaque(),expires:Number(time)+ttl,
      grants:[...pending.values()].map(entry=>entry.grant)});
    return cookie;
  }
  function match(cookie) {
    prune();
    const flow=cookie && redirects.get(hash(cookie));
    if(!flow || used.has(flow.nonce)) return;
    for(const [account,entry] of pending) {
      const expected=createHmac('sha256',hmacKey).update(flow.time+':'+account).digest('base64url');
      if(timingSafeEqual(Buffer.from(expected),Buffer.from(flow.nonce)) && flow.grants.includes(entry.grant))
        return {flow,account,entry};
    }
  }
  function preview(cookie) {
    const found=match(cookie);
    if(found) return {ringEmail:found.entry.email,googleEmail:ownerEmail,challenge:found.flow.challenge};
  }
  async function confirm(cookie,challenge,authenticated) {
    const found=match(cookie);
    requireThat(found && challenge===found.flow.challenge,400,'This connection expired. Start again in Ring.');
    const {entry,account,flow}=found;
    const old=current();
    requireThat(!linking && !refreshing && (!old || old.account===account),
      409,'A different connection is active. Remove it in Ring first.');
    const {creds}=entry;
    used.set(flow.nonce,{expires:flow.expires});
    redirects.delete(hash(cookie));
    pending.delete(account);
    linking={account,revoked:false};
    const check=()=>requireThat(!linking.revoked && authenticated(),403,'Connection cancelled.');
    try {
      check();
      const first=await api(creds,integrations,'POST',{nonce:flow.nonce});
      requireThat(first?.data?.attributes?.status==='awaiting',502);
      check();
      const last=await api(creds,integrations,'PATCH',{status:'completed'});
      requireThat(last?.data?.attributes?.status==='completed',502);
      check();
      // Ring has now activated this account. Retain its encrypted grant even
      // if discovery needs a retry. A new link always starts with no selection.
      transaction(()=>{
        const {diary,revision}=store.read();
        bindLegacyRecords(diary);
        diary.link={account,cameras:[],selected:null};
        diary.trackingSince=null;
        diary.watchers=[];
        store.save(diary,revision);
        save({account,creds,linkedAt:clock(),receipts:[]});
      });
      let retryDiscovery=false;
      try {
        const devices=await sharedDevices(creds,request);
        check();
        setCameras(account,devices);
      } catch {
        check();
        retryDiscovery=true;
      }
      return {ringEmail:entry.email,googleEmail:ownerEmail,retryDiscovery};
    } finally {linking=undefined}
  }
  function cancel(cookie) {
    const found=match(cookie);
    if(found) {
      used.set(found.flow.nonce,{expires:found.flow.expires});
      pending.delete(found.account);
    }
    if(cookie) redirects.delete(hash(cookie));
  }
  function disconnect() {
    transaction(()=>{
      const {diary,revision}=store.read();
      bindLegacyRecords(diary);
      delete diary.link;
      diary.trackingSince=null;
      diary.watchers=[];
      store.save(diary,revision);
      store.removeGrant();
    });
  }
  function setCameras(account,resources) {
    const cameras=sharedCameras(resources);
    const {diary,revision}=store.read();
    requireThat(diary.link?.account===account,403);
    diary.link.cameras=cameras;
    if(!cameras.some(c=>c.id===diary.link.selected)) {
      diary.link.selected=null;
      diary.trackingSince=null;
    }
    store.save(diary,revision);
  }
  async function refresh(tokenOnly=false) {
    const before=current();
    requireThat(before,403);
    requireThat(!linking && !refreshing,409);
    refreshing=true;
    const update=fn=>{
      const latest=current();
      requireThat(latest?.account===before.account && latest.linkedAt===before.linkedAt,403);
      fn(latest);
    };
    try {
      let creds=before.creds;
      async function rotate() {
        creds=await exchange(creds.hardwareID,{grant_type:'refresh_token',refresh_token:creds.refresh});
        update(data=>save({...data,creds}));
      }
      const expiring=creds.expiresAt<=clock()+60000;
      if(expiring) await rotate();
      if(tokenOnly) return;
      let resources;
      try {resources=await sharedDevices(creds,request)}
      catch(e) {
        requireThat(e.status===401 && !expiring,502,'Could not refresh cameras. Reconnect in Ring.');
        await rotate();
        resources=await sharedDevices(creds,request).catch(()=>{requireThat(false,502,'Reconnect in Ring.')});
      }
      update(()=>setCameras(before.account,resources));
    } finally {refreshing=false}
  }

  function webhook(raw,signature) {
    requireThat(typeof signature==='string' && signature.startsWith('sha256='),401);
    const event=verifiedNotification(raw,signature,hmacKey);
    const {meta:{account_id:account},data:{type,attributes}}=event;
    const at=attributes?.timestamp;
    const record=current();
    if(type==='app_integration_removed' && attributes?.source===account) {
      pending.delete(account);
      if(linking?.account===account) linking.revoked=true;
      if(record?.account===account && (!Number.isSafeInteger(at) || at>=record.linkedAt)) disconnect();
      return;
    }
    if(!record || account!==record.account) return;
    const {diary,revision}=store.read();
    if(diary.link?.account!==account) return;
    if(type==='device_offline') {
      const device=diary.link.selected;
      if(device && attributes?.source===device && Number.isSafeInteger(at) && at>=record.linkedAt &&
        at>clock()-receiptTTL && at<=clock()+30000 && store.loadHome().hasNotifications &&
        activeWindows(diary,device,at).length) {
        const source=hash(device);
        const offline=record.offline??[];
        if(!offline.some(item=>item.at===at && item.source===source))
          save({...record,offline:[...offline.slice(-99),{source,at}]});
      }
      return;
    }
    if(type==='device_removed') {
      // Pause immediately. The owner can rediscover and reselect a device
      // still authorized under another scope. A webhook can never grant access.
      if(!diary.link.cameras.some(c=>c.id===attributes?.source)) return;
      diary.link.cameras=diary.link.cameras.filter(c=>c.id!==attributes.source);
      if(diary.link.selected===attributes.source) {
        diary.link.selected=null;
        diary.trackingSince=null;
      }
      store.save(diary,revision);
      return;
    }
    const motion=motionFrom(diary.link,event);
    if(!motion || at>clock()+30000 || at<=clock()-receiptTTL ||
      !activeWindows(diary,motion.deviceID,at).length) return;
    const id=hash(JSON.stringify([account,motion.deviceID,motion.eventID]));
    const requestID=hash(motion.requestID);
    const receipts=record.receipts.filter(r=>r.at>clock()-receiptTTL);
    const duplicate=receipts.find(r=>r.id===id || r.requestID===requestID);
    if(duplicate) return {id:duplicate.id,duplicate:true};
    requireThat(receipts.length<600,503,'Staging receipt capacity reached.');
    receipts.push({at,id,requestID,source:hash(motion.deviceID)});
    save({...record,receipts});
    return {id};
  }
  function status(diary) {
    const record=current();
    const linked=Boolean(record) && record.account===diary.link?.account;
    const since=Math.max(Date.parse(diary.trackingSince),clock()-receiptTTL);
    const last=linked && diary.link.selected && record.receipts
      .filter(r=>r.source===hash(diary.link.selected) && r.at>=since)
      .reduce((latest,r)=>Math.max(latest,r.at),0);
    return {linked,lastMotion:last?new Date(last).toISOString():null};
  }
  return {token,redirect,preview,confirm,cancel,webhook,status,refresh,close:()=>clearInterval(timer)};
}
