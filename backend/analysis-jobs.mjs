// Called only under the household write lease. Every state transition, the
// household snapshot and any diary edits commit together before returning.
import {randomUUID} from 'node:crypto';
import {hash,requireThat} from './auth.mjs';
import {observations,otherEvent} from './analysis.mjs';
import {balance,billingDay,defaultLimits,estimate,reserve,reserveAttempt,validateLimits} from './budget.mjs';
import {cameraConnection} from './camera-connection.mjs';
import {activeMeal,mealForCheck,mealPlan,windows} from './monitoring.mjs';
import {resolveRecording} from './recording.mjs';
import {downloadTarget,timingToleranceMs} from './ring-download.mjs';
import {checkDay,localDay} from './time.mjs';
import {addGap,diaryFull,diaryPage,overviewWarnings} from './warnings.mjs';

const minute=60000,dayMs=86400000;
const ledgerKey='ANALYSIS#STATE';
const stamp=t=>new Date(t).toISOString();
const stop={action:'stop'};
const wait={action:'wait'};
const retryStages={auth:'reserved',upload:'uploading',model:'started'};
const temporaryRejections=['rateLimit','overloaded'];
const authFailures=['authTimeout','authUnavailable'];
const pauseFailures=['credentials','quota',...authFailures,...temporaryRejections];
const deviceBase='https://api.amazonvision.com/v1/devices/';

export function camera(diary,grant) {
  const link=diary.link;
  const targets=link?.cameras.filter(c=>c.name==='Tuanz Cam');
  if(!grant || grant.account!==link?.account || targets?.length!==1 || targets[0].id!==link.selected) return;
  return hash(JSON.stringify([grant.account,grant.linkedAt,link.selected,diary.trackingSince]));
}

function coverage(diary,receipt) {
  const device=diary.link?.selected;
  if(!device || receipt?.source!==hash(device)) return;
  const w=activeMeal(diary,device,receipt.at);
  if(w) return {source:w.source,meal:w.id,opens:w.opens,end:w.monitoringEnds,
    day:localDay(receipt.at,diary.timeZone)};
}

function sameServing(job,scope) {
  return scope && scope.meal===job.meal && scope.day===job.day &&
    scope.source===job.source && scope.opens===job.opens;
}

// Keep just the elapsed monitoring intervals from today's earlier plans in
// the active session. These can support an absence check, never a download.
function elapsedCoverage(diary,previous,day,since,earlier) {
  const prior={...diary,schedule:previous.schedule,trackingSince:since,watchers:[]};
  const ranges=earlier?.day===day ? [...earlier.ranges] : [];
  for(const w of windows(prior,day)) {
    const from=Math.max(w.opens,w.since),to=Math.min(previous.at,w.monitoringEnds);
    if(w.enabled && from<to) ranges.push([from,to]);
  }
  const merged=[];
  for(const [from,to] of ranges.sort((a,b)=>a[0]-b[0])) {
    const last=merged.at(-1);
    if(last && last[1]>=from) last[1]=Math.max(last[1],to);
    else merged.push([from,to]);
  }
  return {day,ranges:merged};
}

async function privacyOK({deviceID,token,hardwareID},request) {
  const response=await request(deviceBase+encodeURIComponent(deviceID)+'/configurations',{
    method:'GET',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(4500),
    headers:{Authorization:'Bearer '+token,Hardware_Id:hardwareID,'User-Agent':'Telltail/0.1'}});
  requireThat(response.status===200,502);
  const {data}=await response.json();
  const zones=data?.attributes?.image_enhancements?.privacy_zones;
  return data?.type==='device-configurations' && data.attributes?.e2e_encryption?.enabled!==true &&
    Array.isArray(zones) && zones.length===0;
}

async function capability(info,request) {
  const {deviceID,token,hardwareID,at,limit}=info;
  const response=await request(deviceBase+encodeURIComponent(deviceID)+'/media/video/download',{
    method:'POST',redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(5500),
    headers:{Authorization:'Bearer '+token,Hardware_Id:hardwareID,'User-Agent':'Telltail/0.1','Content-Type':'application/json'},
    body:JSON.stringify({timestamp:at,duration:limit-at,audio_options:{audio_enabled:true}})});
  await response.body?.cancel();
  if([416,425,503].includes(response.status)) return {unavailable:response.status===503};
  if(response.status!==303) throw Error();
  return {target:downloadTarget(response.headers.get('location'))};
}

function review(job,output) {
  // Also reject a capped recording left in flight by the previous version.
  if(job.truncated) return {code:'duration'};
  if(!output) return {code:'analysis'};
  try {
    const {inspected,visits,audioRanges}=output;
    const frames=new Set(inspected);
    for(let i=0;i*1000<job.length;i++) if(!frames.has(i)) return {code:'incomplete'};
    const rows=observations({visits,inspected:frames,audioRanges},job.start,job.length,
      n=>hash(job.id+'/'+n)).map(v=>({...v,source:job.source,watchers:[job.meal]}));
    if(Buffer.byteLength(JSON.stringify(rows))>15000) return {code:'analysis'};
    const event=Object.hasOwn(output,'otherEvent') && otherEvent(output.otherEvent,rows.length>0);
    return {rows,event};
  } catch {return {code:'analysis'}}
}

export function analysisJobs({home,ring,clock,read,write,enqueue,request=fetch}) {
  let state,connection,clockChanged=false;
  const save=()=>write(ledgerKey,state);
  const allowance=()=>balance(state.charges,clock(),state.limits);
  const getDay=async day=>{
    checkDay(day);
    return diaryPage(await read('DIARY#'+day));
  };
  async function cameraGap(at,code) {
    const {diary}=home.read();
    const day=localDay(at,diary.timeZone);
    const earlier=state.watched?.day===day && state.watched.ranges.some(([from,to])=>from<=at && at<to);
    const w=activeMeal(diary,diary.link?.selected,at);
    if(state.mode==='auto' && (at>=state.since || earlier) && w && at<w.deadline)
      await recordGap({day,w,cutoff:at+1},code,at);
  }
  async function recordGap({day,w,cutoff},code,from=w.opens) {
    const page=await getDay(day);
    const id=hash(JSON.stringify([w.source,w.opens,code]));
    const gap={id,source:w.source,watchers:[w.id],code,start:stamp(from),end:stamp(cutoff)};
    if(addGap(page,gap)) write('DIARY#'+day,page);
  }
  async function sampleCamera(result) {
    await load();
    const change=connection.sample(result);
    if(change && change.type!=='cameraRestored') await cameraGap(clock(),change.type);
    return change;
  }
  // Reuse the existing encrypted claim. Only fixed codes, never provider
  // messages, identifiers, file URLs or scene descriptions, reach the UI.
  function closeCheck(page,job,code) {
    const claim=page.gaps.find(g=>g.id===job.id);
    if(!claim || claim.code) return;
    delete claim.pendingUntil;
    claim.code=code;
    write('DIARY#'+job.day,page);
    return claim;
  }
  function recordFailure(page,job,code,cost=0) {
    const claim=closeCheck(page,job,code);
    if(claim) state.last={at:Date.parse(claim.start),status:'failed',code,cost,
      ...(job.retry==='model'?{retryHold:true}:{})};
  }
  async function pause(reason) {
    // Close queued checks in the same transaction as the pause. They never
    // ran and must neither turn into timeouts nor replace the actual result.
    for(const [day,jobs] of Map.groupBy(state.pending,j=>j.day)) {
      const page=await getDay(day);
      for(const job of jobs) closeCheck(page,job,job.expires<=clock()?'expired':'paused');
    }
    delete state.watched;
    if(state.cameraIssue && reason!=='camera') state.cameraIssue.checkAt=null;
    state.mode='off';
    state.reason=reason;
    state.version=randomUUID();
    state.pending=[];
  }
  async function load(diary=home.read().diary) {
    if(state) return;
    state=await read(ledgerKey)??{mode:'off',version:'initial',pending:[],charges:[],seen:[]};
    connection=cameraConnection(state,clock,()=>{clockChanged=true;save()});
    // Never promote an old, single-recording authorization to automatic.
    delete state.verified;
    if(!['off','auto'].includes(state.mode)) {
      await pause();
      save();
    }
    if(state.active && state.active.until<=clock()) {
      // A crashed sender may have paid. Keep its reservation and tombstone.
      const job=state.active;
      recordFailure(await getDay(job.day),job,'expired',null);
      await pause(state.active.stage==='started'?'uncertain':'interrupted');
      delete state.active;
      save();
    }
    if((state.mode==='auto' || (state.cameraIssue?.checkAt && !state.cameraIssue.detached)) &&
      state.camera!==camera(diary,home.getGrant())) {
      // A provider revocation has already changed the stored selection. A
      // voluntary camera edit is still being previewed before the save.
      if(!diary.link?.selected && !home.read().diary.link?.selected)
        connection.problem('cameraUnavailable',{detached:true});
      else delete state.cameraIssue;
      await pause('camera');
      save();
    }
    if(state.mode==='auto' && !state.coverageClock) {
      // Start coverage checks for homes upgraded with no push subscribers.
      state.coverageClock=true;
      clockChanged=true;
      save();
    }
  }
  async function refreshed(ok) {
    await load();
    if(state.mode!=='auto') return;
    if(!ok) {
      connection.problem('cameraUnavailable');
      await cameraGap(clock(),'cameraUnavailable');
    } else connection.recheck();
  }
  async function watch() {
    await load();
    return state;
  }
  function status(diary,owner,usage=allowance()) {
    const available=camera(diary,home.getGrant());
    const {mode,version,reason,last,active}=state;
    // Settings are shared. Keep edit tokens and individual recording details
    // (including the last private event category) out of member responses.
    const {burst=defaultLimits.burst,daily,weekWarnUSD,warnUSD,cutoffUSD}=state.limits??defaultLimits;
    const {burstNextAt,...totals}=usage;
    const shared={mode,busy:Boolean(active),ready:Boolean(available),
      ...(state.cameraIssue?{cameraIssue:state.cameraIssue.code}:{}),
      paused:Boolean(mode==='off' && available && available===state.camera),
      limits:{burst,daily,weekWarnUSD,warnUSD,cutoffUSD},...totals};
    // Exact release times reveal individual requests. A reservation can
    // also move or clear before submission, so wait for it to settle.
    if(owner && burstNextAt && !active) shared.burstNextAt=burstNextAt;
    return owner?{...shared,version,reason,last}:{...shared,needsReview:Boolean(reason)};
  }
  async function control(command) {
    const {diary,revision}=home.read();
    await load(diary);
    const {action,mode,version,revision:expected}=command??{};
    if(action==='limits') {
      requireThat(!Object.hasOwn(command,'mode') && Object.keys(command).length===4,422);
      requireThat(version===state.version && revision===expected,409,'Refresh to review the latest AI settings.');
      state.limits=validateLimits(command.limits,state.limits);
      state.version=randomUUID();
      save();
      return {ok:true};
    }
    requireThat(action===undefined && command?.limits===undefined && ['off','auto'].includes(mode),422);
    if(mode==='off') {
      if(state.cameraIssue) state.cameraIssue.checkAt=null;
      await pause(state.reason);
    } else {
      const s=status(diary,true);
      requireThat(s.ready && !s.busy && !s.blocked && s.mode==='off' && s.version===version &&
        revision===expected,
      409,'Refresh and review the camera, schedule and analysis limits.');
      if(state.camera!==camera(diary,home.getGrant())) delete state.cameraObservedAt;
      if(state.cameraIssue) {
        delete state.cameraIssue.detached;
        connection.recheck();
      }
      Object.assign(state,{mode,version:randomUUID(),since:clock(),reason:null,pending:[],coverageClock:true,
        camera:camera(diary,home.getGrant()),failures:0});
    }
    save();
    return {ok:true};
  }
  async function display(diary,day,owner,previous) {
    await load(diary);
    const page=await getDay(day);
    const usage=allowance();
    const automatic=state.mode==='auto' && !usage.blocked;
    const since=()=>stamp(Math.max(Date.parse(diary.trackingSince),state.since));
    if(previous && state.mode!=='off') {
      // Names and grace never authorize footage. A duration change applies to
      // every meal, but the original receipt can still be in the same serving.
      const before=new Map(mealPlan(previous.schedule).map(m=>[m.id,m.start]));
      const plan=mealPlan(diary.schedule);
      const kept=new Set(plan.filter(m=>before.get(m.id)===m.start).map(m=>m.id));
      const changed=kept.size!==plan.length || kept.size!==before.size;
      const reset=previous.timeZone!==diary.timeZone || (!diary.schedule.meals && changed);
      const resized=previous.schedule.monitoring!==diary.schedule.monitoring;
      if(changed || reset || resized) {
        if(automatic && previous.timeZone===diary.timeZone)
          state.watched=elapsedCoverage(diary,previous,day,since(),state.watched);
        else delete state.watched;
        const grant=resized && home.getGrant();
        const keep=job=>{
          if(reset || !kept.has(job.meal)) return false;
          if(!resized) return true;
          const scope=coverage(diary,grant?.receipts.find(r=>r.id===job.receipt));
          if(!sameServing(job,scope)) return false;
          // Never widen a queued recording or change an already requested
          // range. Older pending retries may have only the range digest.
          if(job.range && (job.bounds?.monitoringEnds??job.end)>scope.end) return false;
          job.analysisSince??=state.since;
          job.end=Math.min(job.end,scope.end);
          return true;
        };
        state.pending=state.pending.filter(job=>{
          if(keep(job)) return true;
          if(job.day===day) recordFailure(page,job,'schedule');
          return false;
        });
        if(state.active && !keep(state.active)) state.active.failure??='cancelled';
        if(reset || resized) state.since=previous.at;
        save();
      }
    }
    // Both roles share the same cat descriptions, including older mixed visits.
    // snapshot() projects only the public visit fields. Other events stay separate.
    const analysis=status(diary,owner,usage);
    const now=clock();
    const gaps=page.overflow?[...page.gaps,page.overflow]:page.gaps;
    const failed=gaps.filter(g=>!(g.pendingUntil>now)).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
    const meals=failed.length?windows(diary,day).filter(w=>w.mealName):[];
    const checks=failed.map(g=>{
      const meal=mealForCheck(meals,g);
      // Previous releases also left pending claims behind on cancellation.
      // An elapsed display timer alone cannot establish a timeout.
      return {id:g.id,at:g.start,meal:meal?.id,code:g.code??(g.pendingUntil?'unfinished':'unknown')};
    });
    if(owner) analysis.failedChecks=checks.map(({id,...check})=>check);
    return {page:{visits:page.visits,gaps},analysis,
      overview:(view,dismiss)=>overviewWarnings(view,{page,checks,ledger:state,now,
        save:next=>write('DIARY#'+day,next)},dismiss),
      otherEvents:owner?page.otherEvents??[]:undefined,monitoring:state.mode,
      priorCoverage:automatic && state.watched?.day===day ? state.watched.ranges : [],
      since:automatic?since():null};
  }
  async function admit(received) {
    await load();
    if(!received || state.mode==='off') return;
    const {diary}=home.read(),grant=home.getGrant();
    if(received.online!==undefined) {
      const {at,online}=received;
      // A delayed outage still invalidates that meal, even if a more recent
      // edit or successful check superseded the old camera signal.
      if(!online) await cameraGap(at,'cameraOffline');
      if(at>=state.since) connection.signal(received);
      return;
    }
    const receipt=grant.receipts.find(r=>r.id===received.id);
    const scope=coverage(diary,receipt);
    if(!scope) return;
    let job=state.pending.find(j=>j.receipt===receipt.id);
    if(receipt.at<(job?.analysisSince??state.since)) return;
    if(received.duplicate && (!job || job.sent)) return;
    if(!job) {
      const page=await getDay(scope.day);
      state.pending=state.pending.filter(j=>j.expires>clock());
      const blocked=allowance().blocked;
      const skipped=blocked || (clock()-receipt.at>2*minute?'expired':state.pending.length>=30?'busy':null);
      job={...scope,id:randomUUID(),receipt:receipt.id,motionAt:receipt.at,expires:receipt.at+5*minute,polls:0};
      const gap={id:job.id,start:stamp(receipt.at),end:stamp(scope.end),watchers:[scope.meal],source:scope.source};
      if(!skipped) gap.pendingUntil=job.expires+7*minute;
      const full=diaryFull(page);
      if(full || page.gaps.length>=100) {
        delete gap.pendingUntil;
        addGap(page,{...gap,code:'coverageUnknown'});
        write('DIARY#'+scope.day,page);
        await pause(full?'diaryFull':'interrupted');
        save();
        return;
      }
      page.gaps.push(gap);
      if(skipped) {
        recordFailure(page,job,skipped);
        save();
        return;
      }
      write('DIARY#'+scope.day,page);
      state.pending.push(job);
    }
    // Delay delivery until after the lease commit. Orphan messages can never
    // resolve. A failed enqueue leaves an interrupted visit and a retryable receipt.
    try {
      await enqueue(job.id);
      job.sent=true;
    } catch {
      save();
      requireThat(false,503,'Unable to schedule analysis.');
    }
    save();
  }
  function authorized(job) {
    if(state.mode==='off') return false;
    const grant=home.getGrant(),{diary}=home.read();
    if(!grant || state.camera!==camera(diary,grant)) return false;
    const scope=coverage(diary,grant.receipts.find(r=>r.id===job.receipt));
    return sameServing(job,scope) && job.end<=scope.end;
  }

  function discard(job) {
    state.pending=state.pending.filter(j=>j.id!==job.id);
    save();
    return stop;
  }
  async function fail(job,code,reason) {
    // Only escalate a Ring 503 if bounded recording readiness retries ran
    // out. A normal "not ready" response says nothing about connectivity.
    if(code==='unavailable' && job.unavailable && authorized(job)) {
      code='cameraUnavailable';
      connection.problem(code,{history:job.unavailable==='history'});
    }
    recordFailure(await getDay(job.day),job,code);
    // A single overlong recording doesn't disable subsequent automatic checks.
    if(reason) await pause(reason);
    return discard(job);
  }
  async function prepare(id) {
    const job=state.pending.find(j=>j.id===id);
    if(!job?.sent) return stop;
    if(!authorized(job)) return fail(job,'cancelled');
    if(job.expires<=clock()) return fail(job,'expired');
    if(state.active) return state.active.id===id?stop:wait;
    const blocked=allowance().blocked;
    if(blocked) return fail(job,blocked);
    if(++job.polls>7) return fail(job,'unavailable');
    save();
    let info,target;
    // Only access failures trigger a connection check. Ambiguous recordings,
    // privacy choices, model errors and normal media readiness waits do not.
    let access='status';
    try {
      if(home.getGrant().creds.expiresAt<=clock()+60000) {
        if(job.refreshed) return fail(job,'camera','camera');
        job.refreshed=true;
        await ring.refresh();
        return wait;
      }
      access='history';
      info=await resolveRecording({store:home,receiptId:job.receipt,request,clock,
        analysisSince:job.analysisSince??state.since,analysisUntil:job.end});
      job.unavailable=info.unavailable?'history':undefined;
      if(info.wait) return wait;
      if(info.failure) return fail(job,info.failure);
      const key=hash(JSON.stringify([job.source,info.id]));
      state.seen=state.seen.filter(s=>s.until>clock());
      if(state.seen.some(s=>s.key===key)) {
        // Two notifications for the same recording. Preserve the original
        // pending or failed gap, remove only the redundant one.
        const page=await getDay(job.day);
        page.gaps=page.gaps.filter(g=>g.id!==id);
        write('DIARY#'+job.day,page);
        return discard(job);
      }
      // A readiness retry must request the exact same recording and range.
      const range=hash(JSON.stringify([key,info.at,info.limit]));
      if(job.range && job.range!==range) return fail(job,'camera','camera');
      job.range=range;
      job.bounds=info.bounds;
      access='configuration';
      if(!await privacyOK(info,request)) return fail(job,'privacy','privacy');
      access='status';
      const media=await capability(info,request);
      if(media.unavailable) job.unavailable='media';
      target=media.target;
      if(!target) return wait;
      if(!authorized(job)) return fail(job,'cancelled');
      if(job.expires<=clock()) return fail(job,'expired');
      if(!reserveAttempt(state,clock())) return fail(job,allowance().blocked||'busy');
      state.seen.push({key,until:clock()+7*dayMs,bounds:info.bounds});
    } catch(error) {
      if(error.status===422) return fail(job,job.unavailable?'unavailable':'camera','camera');
      connection.problem('cameraUnavailable',{history:access==='history',configuration:access==='configuration'});
      return fail(job,'cameraUnavailable','camera');
    }
    const {at,limit,bounds}=info;
    const attempt=randomUUID();
    state.active={...job,attempt,at,durationMs:limit-at,bounds,stage:'reserved',until:clock()+7*minute};
    discard(job);
    // The target exists only in this synchronous, IAM-authenticated reply.
    return {action:'download',target,attempt,at,durationMs:limit-at,bounds};
  }
  async function finish(job,message) {
    const paid=job.stage==='started';
    const latest=paid?estimate(message.usage):0;
    if(latest!==null && paid) state.charges.at(-1).cost=latest;
    if(!paid) state.charges.pop();
    const retryHold=job.retry==='model';
    const cost=latest===null?null:latest+(retryHold?reserve:0);
    let reason=message.cleanupFailed?'cleanup':
      pauseFailures.includes(message.failure)?message.failure:
      latest===null?'uncertain':latest>reserve?'overspend':null;
    const page=await getDay(job.day);
    // The failure seen by the owner and the safety reason for pausing can
    // differ. An API error with unknown usage still retains its reservation.
    const failure=message.cleanupFailed?'cleanup':job.failure ||
      (['api','modelTimeout'].includes(message.failure)?message.failure:reason);
    const {code,rows,event}=failure?{code:failure}:
      !authorized(job)?{code:'cancelled'}:
      !paid?{code:job.stage==='reserved'?'download':'upload'}:
      review(job,message.output);
    delete state.active;
    if(code) {
      recordFailure(page,job,code,cost);
      // A local limit edit can stop an in-flight reservation before upload
      // or submission. That skip is not a second technical failure.
      if(!job.failure || reason) {
        state.failures=(state.failures??0)+1;
        if(state.failures>=2) reason??='interrupted';
      }
    } else {
      page.gaps=page.gaps.filter(g=>g.id!==job.id);
      // Same encrypted daily record and one-use settlement as the visits.
      // Never feed a private event into the cat diary or meal evaluator.
      if(event) {
        (page.otherEvents??=[]).push({at:stamp(job.motionAt??job.start),complete:true,...event});
      }
      page.visits.push(...rows);
      write('DIARY#'+job.day,page);
      // Stop already queued work as soon as the last result fills this day.
      if(diaryFull(page)) reason='diaryFull';
      state.last={at:clock(),cost,count:rows.length,complete:true,...(retryHold?{retryHold:true}:{}),
        ...(event?{eventType:event.type}:{})};
      state.failures=0;
    }
    if(reason || allowance().blocked==='budget') await pause(reason);
    save();
    return stop;
  }

  async function broker(message) {
    await load();
    const {step,id,attempt,start,length}=message;
    if(step==='prepare') return prepare(id);
    if(step==='unavailable') {
      const pending=state.pending.find(j=>j.id===id);
      return pending?fail(pending,'unavailable'):stop;
    }
    const job=state.active;
    if(!job || id!==job.id || attempt!==job.attempt) return stop;
    if(step==='finish') return finish(job,message);
    if(!authorized(job) || job.failure) return stop;
    if(step==='retry') {
      // One durable permission across all phases of this recording. Recheck
      // consent and budget after the wait. A lost approval is never replayed.
      const {phase,code}=message;
      const now=clock();
      if(job.retry || typeof phase!=='string' || !Object.hasOwn(retryStages,phase) || retryStages[phase]!==job.stage ||
        !(temporaryRejections.includes(code) || (phase==='auth' && authFailures.includes(code))) ||
        job.expires<=now) return stop;
      if(!withinLimits(job,now,phase==='model')) return stop;
      if(phase==='model') {
        if(!reserveAttempt(state,now,job)) return stop;
      } else job.retry=phase;
    } else if(step==='upload' && job.stage==='reserved') {
      if(!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length<=0 || length>150000 ||
        Math.abs(start-job.at)>timingToleranceMs || Math.abs(length-job.durationMs)>timingToleranceMs ||
        start<job.bounds.opens || start+length>job.bounds.monitoringEnds) return stop;
      if(!withinLimits(job)) return stop;
      Object.assign(job,{start,length,stage:'uploading'});
    } else if(step==='start' && job.stage==='uploading') {
      // A lost acknowledgement never permits resending this transition.
      const now=clock();
      if(!withinLimits(job,now)) return stop;
      Object.assign(state.charges.at(-1),{at:now,day:billingDay(now)});
      job.stage='started';
    } else return stop;
    save();
    return {action:'proceed'};
  }
  // A request can use its own reservation. A second model submission
  // needs room for another dollar and another attempt.
  function withinLimits(job,now=clock(),newAttempt=false) {
    const charges=newAttempt?state.charges:state.charges.slice(0,-1);
    const {blocked}=balance(charges,now,state.limits);
    if(!blocked) return true;
    job.failure=blocked;
    save();
    return false;
  }
  return {admit,control,display,broker,watch,refreshed,recordGap,sampleCamera,get clockChanged(){return clockChanged}};
}
