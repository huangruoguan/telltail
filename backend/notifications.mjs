import {randomBytes} from 'node:crypto';
import {hash,requireThat} from './auth.mjs';
import {camera} from './analysis-jobs.mjs';
import {monitoredDiary,snapshot} from './diary.mjs';
import {alertDevices,clockKey,mealClock,notificationKey,pruneChecks,settleMs,skipPastDeadlines} from './meal-clock.mjs';
import {coverageFailure,probeRing} from './ring-coverage.mjs';
import {subscription} from './web-push.mjs';

const minute=60000;
// Only the browser's identification cookie expires. Delivery never needs it.
export const deviceCookieAge=180*86400;
const devicesPerPerson=5;
// Keep registrations that were live at the switch to permanent opt-ins, even
// if this home's first notification read happens much later. Never revive an
// already expired legacy row. New registrations have no "until" field.
const permanentSince=Date.UTC(2027,0,1);
const managementId=device=>hash('manage-device:'+device.id);
const deviceType=agent=>{
  if(/iPhone|iPod/.test(agent)) return 'iPhone';
  if(/iPad|Macintosh.*Mobile/.test(agent)) return 'iPad';
  if(/Android/.test(agent)) return 'Android';
  if(/Macintosh/.test(agent)) return 'Mac';
  if(/Windows/.test(agent)) return 'Windows PC';
  if(/CrOS/.test(agent)) return 'Chromebook';
  if(/Linux/.test(agent)) return 'Linux';
  return 'Browser';
};

// All methods run under the existing household lease. Private state and the
// numeric wake-up hint commit together with plan edits and camera changes.
export function mealNotifications({home,ring,clock,read,write,jobs,push,request,queueTest}) {
  let prefs;
  async function load(create=true) {
    prefs??=await read(notificationKey);
    if(!prefs && !create) return;
    prefs??={devices:[],checks:{}};
    prefs.householdAlerts??=true;
    const {owner,members}=home.loadHome();
    // Each grant has its own ID, including a fresh ID after re-inviting.
    const allowed=new Set(members.filter(m=>m.subject).map(m=>m.id));
    if(owner) allowed.add(owner);
    prefs.devices=prefs.devices.filter(d=>{
      if(d.until!==undefined) {
        if(!Number.isSafeInteger(d.until) || d.until<=permanentSince) return false;
        d.addedAt=d.until-180*86400000;
        delete d.until;
      }
      // Before personal preferences, only the owner could enroll a device.
      if(d.recipient===undefined && owner) d.recipient=owner;
      // Existing registrations only opted into missed meals.
      d.missedMeals??=true;
      d.cameraConnection??=false;
      // Older accounts could pause every device without removing them.
      // Never revive those endpoints when one device opts in again.
      return allowed.has(d.recipient) &&
        (prefs.missedMeals===undefined || prefs.missedMeals?.[d.recipient]===true);
    });
    delete prefs.missedMeals;
    return prefs;
  }
  async function current() {
    const {diary}=home.read(),grant=home.getGrant();
    const watch=await jobs.watch();
    const valid=watch.cameraIssue?.detached || (watch.camera && watch.camera===camera(diary,grant));
    return {diary,grant,watch:valid?watch:undefined};
  }
  async function save(edited=false) {
    const {diary,watch}=await current();
    pruneChecks(prefs,diary,clock());
    if(edited) skipPastDeadlines(prefs,diary,clock());
    const {nextCheckAt}=mealClock(diary,watch,prefs,clock());
    if(nextCheckAt!==prefs.nextCheckAt) write(clockKey,nextCheckAt);
    prefs.nextCheckAt=nextCheckAt;
    write(notificationKey,prefs);
  }
  async function reschedule(edited=false) {
    const watch=await jobs.watch();
    if(watch.mode!=='auto' && !watch.cameraIssue && !await load(false)) return;
    await load();
    await save(edited);
  }
  async function unshare() {
    // Purge the old grant even when the entire household is paused.
    if(await load(false)) await save();
  }
  async function remove(ids) {
    await load();
    const before=prefs.devices.length;
    prefs.devices=prefs.devices.filter(d=>!ids.includes(d.id));
    if(before!==prefs.devices.length) await save();
  }
  async function revoke(cookie,session) {
    if(!cookie || !await load(false)) return;
    const device=prefs.devices.find(d=>d.id===hash(cookie));
    if(device && (!session || device.recipient===session.recipient)) await remove([device.id]);
  }
  async function switchAccount(cookie,session) {
    if(!cookie) return false;
    await load();
    const device=prefs.devices.find(d=>d.id===hash(cookie));
    if(device && device.recipient===session?.recipient) return false;
    if(device) await remove([device.id]);
    return true;
  }
  async function settings(session,cookie,command,agent='') {
    const {role,recipient:person}=session;
    requireThat(person,403);
    await load();
    const owns=d=>d.recipient===person;
    const device=cookie && prefs.devices.find(d=>d.id===hash(cookie));
    const status=id=>{
      const mine=prefs.devices.filter(owns);
      const current=mine.find(d=>d.id===id);
      return {enabled:Boolean(current),registered:Boolean(current),deviceCount:mine.length,
        missedMeals:Boolean(current?.missedMeals),cameraConnection:Boolean(current?.cameraConnection),
        ...(role==='owner'?{householdAlerts:prefs.householdAlerts}:{paused:!prefs.householdAlerts})};
    };
    if(command===undefined) return {body:status(device?.id)};
    const {action}=command??{};
    requireThat(!device || owns(device),403);
    // A cached client cannot change account-wide consent or opt in by mistake.
    requireThat(action!=='personal',422,'Refresh Telltail to change alerts on this device.');
    if(action==='sync') {
      requireThat(Object.keys(command).length===2,422);
      const sub=subscription(command.subscription);
      // The browser can lose a cookie while its push subscription still works.
      // An endpoint alone isn't proof. Never enroll, transfer, or retarget here.
      const match=prefs.devices.find(d=>d.endpoint===sub.endpoint &&
        d.keys.p256dh===sub.keys.p256dh && d.keys.auth===sub.keys.auth);
      // A shared browser may have lost its cookie before switching accounts.
      // Retire its local subscription without granting access to the old owner.
      if(match && !owns(match)) return {body:{...status(),disconnect:true}};
      if(!match || (device && match!==device)) {
        return {body:{...status(device?.id),...(device?{needsSetup:true}:{})}};
      }
      const label=deviceType(agent);
      const token=device?cookie:randomBytes(32).toString('base64url');
      if(!device || match.label!==label) {
        match.id=hash(token);
        match.label=label;
        write(notificationKey,prefs);
      }
      return {body:status(match.id),cookie:token};
    }
    if(action==='devices' || action==='remove') {
      requireThat(Object.keys(command).length===(action==='devices'?1:2),422);
      let removedCurrent=false;
      if(action==='remove') {
        requireThat(typeof command.id==='string',422);
        const target=prefs.devices.find(d=>owns(d) && managementId(d)===command.id);
        requireThat(target,409,'Your device list changed. Review it and try again.');
        removedCurrent=target===device;
        await remove([target.id]);
      }
      // Only expose this person's display information and opaque removal IDs.
      const devices=prefs.devices.filter(owns).map(d=>({
        id:managementId(d),current:d===device,label:d.label??'Browser',addedAt:d.addedAt??d.since,
        missedMeals:d.missedMeals,cameraConnection:d.cameraConnection
      })).sort((a,b)=>Number(b.current)-Number(a.current) || b.addedAt-a.addedAt);
      return {body:{devices,limit:devicesPerPerson,removedCurrent},...(removedCurrent?{cookie:''}:{})};
    }
    if(action==='household') {
      requireThat(role==='owner',403);
      requireThat(Object.keys(command).length===2 && typeof command.enabled==='boolean',422);
      if(command.enabled!==prefs.householdAlerts) {
        prefs.householdAlerts=command.enabled;
        // Resuming mid-window never announces a meal missed during a pause.
        if(command.enabled) for(const d of prefs.devices) d.since=clock();
        await save();
      }
      return {body:status(device?.id)};
    }
    // Older clients only know about missed meals and unsubscribe the entire
    // browser on disable. Require an upgrade before they can drop both alerts.
    const typed=Object.hasOwn(command??{},'topic');
    const topic=typed?command.topic:'missedMeals';
    requireThat(!typed || (['enable','disable'].includes(action) &&
      ['missedMeals','cameraConnection'].includes(topic)),422);
    requireThat(command && Object.keys(command).length===(action==='enable'?3:1)+Number(typed),422);
    if(action==='test') {
      // The signed-in person's device cookie is the only address selector.
      // Reserve before delivery so double taps and lost replies can't fan out.
      requireThat(device && prefs.keys,410,'Turn on an alert on this device first.');
      const now=clock();
      requireThat(!device.lastTest || now-device.lastTest>=10000,429,'Wait 10 seconds between tests.');
      device.lastTest=now;
      write(notificationKey,prefs);
      queueTest({device,keys:prefs.keys,message:{type:'test',tag:randomBytes(24).toString('base64url')}});
      return {body:{queued:true}};
    }
    if(action==='disable') {
      if(device) {
        requireThat(typed || !device.cameraConnection,409,'Refresh Telltail to change alerts on this device.');
        device[topic]=false;
        if(topic==='cameraConnection') delete device.cameraAlert;
        if(device.missedMeals || device.cameraConnection) {
          await save();
          return {body:status(device.id)};
        }
      }
      await revoke(cookie,session);
      return {body:status(),cookie:''};
    }
    if(action==='prepare') {
      if(!prefs.keys) {
        prefs.keys=push.keys();
        write(notificationKey,prefs);
      }
      return {body:{publicKey:prefs.keys.publicKey}};
    }
    requireThat(action==='enable' && prefs.keys && prefs.keys.publicKey===command.publicKey,422);
    const sub=subscription(command.subscription);
    const previous=prefs.devices.find(d=>d.endpoint===sub.endpoint);
    requireThat(!previous || owns(previous),409,
      'This device needs to reconnect. Sign out and try again.');
    requireThat(!previous || !device || previous===device,409,'Refresh Telltail and reconnect this device.');
    const remaining=prefs.devices.filter(d=>d!==device && d!==previous);
    requireThat(remaining.filter(owns).length<devicesPerPerson,409,
      'You have '+devicesPerPerson+' devices connected. Remove one in Manage devices, then try again.');
    const token=randomBytes(32).toString('base64url');
    const prior=device??previous;
    const since=prior?.missedMeals?prior.since:clock();
    const id=hash(token);
    const updated={missedMeals:false,cameraConnection:false,...prior,...sub,
      id,recipient:person,since,label:deviceType(agent),addedAt:prior?.addedAt??clock(),[topic]:true};
    prefs.devices=[...remaining,updated];
    await save();
    return {body:status(id),cookie:token};
  }

  async function due() {
    await load();
    const context=await current();
    return {...context,tasks:mealClock(context.diary,context.watch,prefs,clock()).due};
  }
  async function prepare() {
    const {diary,grant,watch,tasks}=await due();
    if(!tasks.length) {await save();return}
    const tokens=tasks.map(t=>t.token);
    const checks=tasks.filter(t=>t.step==='verify');
    if(watch.cameraIssue?.detached || tasks.every(t=>t.step==='deliver' || t.step==='expired')) return {tokens};
    try {
      if(grant.creds.expiresAt<=clock()+minute) await ring.refresh(true);
      const {token,hardwareID,expiresAt}=home.getGrant().creds;
      if(expiresAt<=clock()) return {tokens};
      return {tokens,probe:{device:diary.link.selected,token,hardwareID,configuration:watch.cameraIssue?.configuration,
        from:checks.length?Math.min(...checks.map(t=>t.w.opens)):watch.cameraIssue?.history?clock():undefined},request};
    } catch {return {tokens}}
  }

  function cameraDeliveries(change) {
    if(!change) return [];
    const {id,type}=change,restored=type==='cameraRestored';
    const deliveries=[];
    const message={type,tag:hash(home.id+'/camera/'+id+'/'+type).slice(0,32)};
    // Claim once per incident per installation, in the same commit as the
    // status. New subscribers never receive an unpaired recovery message.
    for(const device of alertDevices(prefs,'cameraConnection')) {
      if(restored) {
        if(device.cameraAlert!==id) continue;
        delete device.cameraAlert;
      } else {
        if(device.cameraAlert===id) continue;
        device.cameraAlert=id;
      }
      deliveries.push({device,message,keys:prefs.keys});
    }
    return deliveries;
  }
  async function settle(tokens,result) {
    // Release the lease during Ring reads. Re-evaluate against the latest
    // grant, receipts, consent, serving time, evidence and spending limits.
    const {diary,grant,watch,tasks}=await due();
    const current=tasks.filter(t=>tokens.includes(t.token));
    const sampled=current.some(t=>['camera','open','verify'].includes(t.step));
    const deliveries=sampled?cameraDeliveries(await jobs.sampleCamera(result)):[];
    const views=new Map();
    for(const task of current) {
      const {day,key,w,record,cutoff,step}=task;
      if(step==='camera') continue;
      const now=clock();
      if(step==='expired') {
        prefs.checks[key]={opens:w.opens,camera:watch.camera,done:w.deadline,end:cutoff};
        await jobs.recordGap(task,'coverageUnknown');
        continue;
      }
      if(step==='open') {
        const late=now>w.opens+settleMs;
        if(result.online===undefined && !late && now<w.opens+minute) continue;
        const online=late?null:result.online??null;
        prefs.checks[key]={...record,deadline:w.deadline,cutoff,online};
        if(!online) await jobs.recordGap(task,result.online===false?'cameraOffline':
          result.online===undefined?'cameraUnavailable':'coverageUnknown');
        continue;
      }
      // A pending review may later prove eating. It cannot undo an offline
      // status observed at the coverage check, even if the next probe succeeds.
      if(step==='verify' && (!result.online || result.unavailable)) {
        await jobs.recordGap(task,result.online===false?'cameraOffline':'cameraUnavailable');
        prefs.checks[key]={opens:w.opens,camera:watch.camera,done:w.deadline,end:cutoff};
        continue;
      }
      if(!views.has(day)) {
        const view=await jobs.display(diary,day,false);
        const d=monitoredDiary(diary,day,view);
        views.set(day,snapshot(d,0,day,now,false).meals);
      }
      const meal=views.get(day).find(m=>m.id===w.id);
      prefs.checks[key]={opens:w.opens,camera:watch.camera,done:w.deadline,end:cutoff};
      if(!meal?.monitored || meal.ate || meal.gap) continue;
      if(meal.pending) {
        // The next minute sees the worker's settled result. No re-enqueue.
        prefs.checks[key]={...record,retryFor:cutoff,retryAt:now+minute};
        continue;
      }
      const code=coverageFailure(task,result,grant,watch);
      if(code) {
        if(code==='coverageUnknown' && record.online && !record.rechecked) {
          prefs.checks[key]={...record,rechecked:true,retryFor:cutoff,retryAt:now+minute};
        } else await jobs.recordGap(task,code);
        continue;
      }
      if(now<w.deadline) {
        prefs.checks[key]={...record,verified:cutoff};
        continue;
      }
      if(!meal.alert) continue;
      const recipients=alertDevices(prefs,'missedMeals').filter(device=>device.since<=w.opens);
      if(!recipients.length) continue;
      // Claim before any network transmission. Even an ambiguous timeout
      // must not cause a duplicate notification or an analysis retry.
      prefs.checks[key]={sent:true};
      const tag=hash(home.id+'/'+key).slice(0,32);
      const message={tag,day,meal:['Breakfast','Lunch','Supper','Snack'].includes(w.mealName)?w.mealName:'Meal'};
      for(const device of recipients) deliveries.push({device,message,keys:prefs.keys});
    }
    await save();
    return deliveries;
  }
  return {settings,revoke,switchAccount,unshare,remove,prepare,settle,reschedule};
}

// Only a private invocation can reach this path. Nothing from the lease,
// the push service, or Ring is ever returned to the caller.
export async function runMealClock(transaction,push,origin,report=()=>{}) {
  const task=await transaction(n=>n.prepare());
  if(!task) return;
  if(!task.tokens) throw Error();
  const result=task.probe?await probeRing(task.probe,task.request):{};
  const deliveries=await transaction(n=>n.settle(task.tokens,result));
  if(!Array.isArray(deliveries)) throw Error();
  await deliverNotifications(transaction,push,origin,report,deliveries);
}

// Scheduled alerts and explicit tests use the same Web Push transport.
// A 2xx confirms acceptance by the push service, never a device receipt.
export async function deliverNotifications(transaction,push,origin,report,deliveries) {
  const expired=[];
  const outcomes=await Promise.all(deliveries.map(async ({device,message,keys})=>{
    try {
      const status=await push.send(origin,keys,device,message);
      if(status>=200 && status<300) return 'accepted';
      if(status===404 || status===410) {
        expired.push(device.id);
        return 'expired';
      }
      if(status===401 || status===403) {
        report('push-authorization');
        return 'authorization';
      }
      report('push-rejected');
      return 'rejected';
    } catch {
      report('push-unconfirmed');
      return 'unconfirmed';
    }
  }));
  if(expired.length && (await transaction(n=>n.remove(expired)))?.statusCode===503)
    report('push-cleanup');
  return outcomes;
}
