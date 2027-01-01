import {randomBytes} from 'node:crypto';
import {hash,requireThat} from './auth.mjs';
import {camera} from './analysis-jobs.mjs';
import {monitoredDiary,snapshot} from './diary.mjs';
import {alertDevices,clockKey,mealClock,notificationKey,pruneChecks,settleMs,skipPastDeadlines} from './meal-clock.mjs';
import {coverageFailure,probeRing} from './ring-coverage.mjs';
import {subscription} from './web-push.mjs';
import {diaryFull} from './warnings.mjs';

const minute=60000;
const stamp=at=>new Date(at).toISOString();
export const deviceLifetime=180*86400;

// All methods run under the existing household lease. Private state and the
// numeric wake-up hint commit together with plan edits and camera changes.
export function mealNotifications({home,ring,clock,read,write,jobs,push,request,queueTest}) {
  let prefs;
  function recipient(role) {
    const info=home.loadHome();
    if(role==='owner') return info.owner;
    // The invitation ID changes even if the same email is invited again.
    if(role==='member' && info.member?.subject) return info.member.id;
  }
  async function load(create=true) {
    prefs??=await read(notificationKey);
    if(!prefs && !create) return;
    prefs??={devices:[],checks:{}};
    prefs.householdAlerts??=true;
    prefs.missedMeals??={};
    const owner=recipient('owner'),member=recipient('member');
    const allowed=new Set([owner,member].filter(Boolean));
    prefs.devices=prefs.devices.filter(d=>{
      if(!(d.until>clock())) return false;
      // Before personal preferences, only the owner could enroll a device.
      if(d.recipient===undefined && owner) {
        d.recipient=owner;
        prefs.missedMeals[owner]??=true;
      }
      return allowed.has(d.recipient);
    });
    for(const id of Object.keys(prefs.missedMeals))
      if(!allowed.has(id)) delete prefs.missedMeals[id];
    return prefs;
  }
  async function current() {
    const {diary}=home.read(),grant=home.getGrant();
    const watch=await read('ANALYSIS#STATE');
    const valid=watch?.camera && watch.camera===camera(diary,grant);
    return {diary,grant,watch:valid?watch:undefined};
  }
  async function save(edited=false) {
    const info=home.loadHome(),active=alertDevices(prefs).length>0;
    if(active!==Boolean(info.hasNotifications)) home.updateHome({...info,hasNotifications:active});
    let nextCheckAt=0;
    if(active) {
      const {diary,watch}=await current();
      pruneChecks(prefs,diary,clock());
      if(edited) skipPastDeadlines(prefs,diary,clock());
      nextCheckAt=mealClock(diary,watch,prefs,clock()).nextCheckAt;
    } else {
      pruneChecks(prefs,home.read().diary,clock());
      for(const [key,row] of Object.entries(prefs.checks))
        if(!row.sent) delete prefs.checks[key];
    }
    if(nextCheckAt!==prefs.nextCheckAt) write(clockKey,nextCheckAt);
    prefs.nextCheckAt=nextCheckAt;
    write(notificationKey,prefs);
  }
  async function reschedule(edited=false) {
    if(!home.loadHome().hasNotifications) return;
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
  async function revoke(cookie,role) {
    if(!cookie || !await load(false)) return;
    const device=prefs.devices.find(d=>d.id===hash(cookie));
    if(device && (!role || device.recipient===recipient(role))) await remove([device.id]);
  }
  async function switchAccount(cookie,role) {
    if(!cookie) return false;
    await load();
    const device=prefs.devices.find(d=>d.id===hash(cookie));
    if(device && device.recipient===recipient(role)) return false;
    if(device) await remove([device.id]);
    return true;
  }
  async function settings(role,cookie,command) {
    const person=recipient(role);
    requireThat(person,403);
    await load();
    const owns=d=>d.recipient===person;
    const device=cookie && prefs.devices.find(d=>d.id===hash(cookie));
    const status=id=>{
      const mine=prefs.devices.filter(owns);
      const registered=mine.some(d=>d.id===id);
      const missedMeals=prefs.missedMeals[person]===true;
      return {enabled:registered && missedMeals,missedMeals,registered,deviceCount:mine.length,
        ...(role==='owner'?{householdAlerts:prefs.householdAlerts}:{paused:!prefs.householdAlerts})};
    };
    if(command===undefined) return {body:status(device?.id)};
    const {action}=command??{};
    requireThat(!device || owns(device),403);
    if(action==='household' || action==='personal') {
      const household=action==='household';
      requireThat(!household || role==='owner',403);
      requireThat(Object.keys(command).length===2 && typeof command.enabled==='boolean',422);
      const wasOn=household?prefs.householdAlerts:prefs.missedMeals[person]===true;
      if(command.enabled!==wasOn) {
        if(household) prefs.householdAlerts=command.enabled;
        else prefs.missedMeals[person]=command.enabled;
        // Resuming mid-window never announces a meal missed during a pause.
        if(command.enabled)
          for(const d of prefs.devices) if(household || owns(d)) d.since=clock();
        await save();
      }
      return {body:status(device?.id)};
    }
    requireThat(command && Object.keys(command).length===(action==='enable'?3:1),422);
    if(action==='test') {
      // The signed-in person's device cookie is the only address selector.
      // Reserve before delivery so double taps and lost replies can't fan out.
      requireThat(device && prefs.keys && prefs.missedMeals[person]===true,410,'Turn on Missed meals on this device first.');
      const now=clock();
      requireThat(!device.lastTest || now-device.lastTest>=10000,429,'Wait 10 seconds between tests.');
      device.lastTest=now;
      write(notificationKey,prefs);
      queueTest({device,keys:prefs.keys,message:{type:'test',tag:randomBytes(24).toString('base64url')}});
      return {body:{queued:true}};
    }
    if(action==='disable') {
      await revoke(cookie,role);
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
    // A stale enrollment screen must not undo a pause on another device.
    requireThat(prefs.missedMeals[person]===true || !prefs.devices.some(owns),409,
      'Your notification settings changed. Reopen Notifications and try again.');
    const remaining=prefs.devices.filter(d=>d!==device && d.endpoint!==sub.endpoint);
    requireThat(remaining.length<5,409,'Disconnect another device first.');
    const token=randomBytes(32).toString('base64url');
    const since=device?.endpoint===sub.endpoint?device.since:clock();
    const id=hash(token);
    prefs.devices=[...remaining,{...sub,id,recipient:person,since,lastTest:previous?.lastTest,until:clock()+deviceLifetime*1000}];
    prefs.missedMeals[person]=true;
    await save();
    return {body:status(id),cookie:token};
  }

  async function due() {
    await load();
    const context=await current();
    return {...context,tasks:mealClock(context.diary,context.watch,prefs,clock()).due};
  }
  async function prepare() {
    const {diary,grant,tasks}=await due();
    if(!tasks.length) {await save();return}
    const tokens=tasks.map(t=>t.token);
    const checks=tasks.filter(t=>t.step==='verify');
    if(tasks.every(t=>t.step==='deliver')) return {tokens};
    try {
      if(grant.creds.expiresAt<=clock()+minute) await ring.refresh(true);
      const {token,hardwareID,expiresAt}=home.getGrant().creds;
      if(expiresAt<=clock()) return {tokens};
      return {tokens,probe:{device:diary.link.selected,token,hardwareID,
        from:checks.length?Math.min(...checks.map(t=>t.w.opens)):undefined},request};
    } catch {return {tokens}}
  }

  async function gap(task,code) {
    const {w,cutoff,day}=task;
    const key='DIARY#'+day;
    const page=await read(key)??{visits:[],gaps:[]};
    if(page.gaps.length>=100 || diaryFull(page)) return;
    page.gaps.push({id:hash(task.token),source:w.source,watchers:[w.id],code,
      start:stamp(w.opens),end:stamp(cutoff)});
    write(key,page);
  }
  async function settle(tokens,result) {
    // Release the lease during Ring reads. Re-evaluate against the latest
    // grant, receipts, consent, serving time, evidence and spending limits.
    const {diary,grant,watch,tasks}=await due();
    const deliveries=[];
    const views=new Map();
    for(const task of tasks) {
      if(!tokens.includes(task.token)) continue;
      const {day,key,w,record,cutoff,step}=task;
      const now=clock();
      if(step==='open') {
        const late=now>w.opens+settleMs;
        if(result.online===undefined && !late && now<w.opens+minute) continue;
        prefs.checks[key]={...record,deadline:w.deadline,cutoff,online:late?null:result.online??null};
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
        } else await gap(task,code);
        continue;
      }
      if(now<w.deadline) {
        prefs.checks[key]={...record,verified:cutoff};
        continue;
      }
      if(!meal.alert) continue;
      // Claim before any network transmission. Even an ambiguous timeout
      // must not cause a duplicate notification or an analysis retry.
      prefs.checks[key]={sent:true};
      const tag=hash(home.id+'/'+key).slice(0,32);
      const message={tag,day,meal:['Breakfast','Lunch','Supper','Snack'].includes(w.mealName)?w.mealName:'Meal'};
      for(const device of alertDevices(prefs))
        if(device.since<=w.opens) deliveries.push({device,message,keys:prefs.keys});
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
