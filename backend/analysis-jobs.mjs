// Called only under the household write lease. Every state transition, the
// household snapshot and any diary edits commit together before returning.
import {randomUUID} from 'node:crypto';
import {hash,requireThat} from './auth.mjs';
import {observations,otherEvent} from './analysis.mjs';
import {balance,billingDay,estimate,reserve,reserveAttempt} from './budget.mjs';
import {activeMeal,mealPlan,windows} from './monitoring.mjs';
import {resolveRecording} from './recording.mjs';
import {downloadTarget,timingToleranceMs} from './ring-download.mjs';
import {checkDay,localDay} from './time.mjs';

const minute=60000,dayMs=86400000;
const ledgerKey='ANALYSIS#STATE';
const stamp=t=>new Date(t).toISOString();
const stop={action:'stop'};
const wait={action:'wait'};
const deviceBase='https://api.amazonvision.com/v1/devices/';

// A mixed scene can leak background details even in a model's cat summary.
// Give members only the verified cat activity for those visits.
const catOnly={
  EATING_DRY:'She ate at the dry food dispenser.',DRINKING:'She drank from the water bowl.',
  INVESTIGATING:'She checked the feeding area.',SNIFFING:'She sniffed around the feeding area.',
  LICKING_EMPTY_BOWL:'She licked an empty bowl.',WAITING_FOR_FOOD:'She waited near the bowls.',
  PASSING_BY:'She walked past the feeding area.',OTHER:'She visited the feeding area.'
};

function camera(diary,grant) {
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
  if(response.status!==200) return false;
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
  if([416,425,503].includes(response.status)) return;
  if(response.status!==303) throw Error();
  return downloadTarget(response.headers.get('location'));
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
  let state;
  const save=()=>write(ledgerKey,state);
  const getDay=async day=>{
    checkDay(day);
    return await read('DIARY#'+day)??{visits:[],gaps:[]};
  };
  // Reuse the existing encrypted claim. Only fixed codes, never provider
  // messages, identifiers, file URLs or scene descriptions, reach the UI.
  function recordFailure(page,job,code,cost=0) {
    const claim=page.gaps.find(g=>g.id===job.id);
    if(!claim) return;
    delete claim.pendingUntil;
    claim.code=code;
    write('DIARY#'+job.day,page);
    state.last={at:Date.parse(claim.start),status:'failed',code,cost};
  }
  const pause=reason=>{
    if(reason) delete state.verified;
    delete state.watched;
    state.mode='off';
    state.reason=reason;
    state.version=randomUUID();
    state.pending=[];
  };
  async function load(diary=home.read().diary) {
    if(state) return;
    state=await read(ledgerKey)??{mode:'off',version:'initial',pending:[],charges:[],seen:[]};
    const expired=state.mode==='once' && state.pending.find(j=>j.expires<=clock());
    if(expired) {
      recordFailure(await getDay(expired.day),expired,'expired');
      pause('interrupted');
      save();
    }
    if(state.active && state.active.until<=clock()) {
      // A crashed sender may have paid. Keep its reservation and tombstone.
      const job=state.active;
      recordFailure(await getDay(job.day),job,'expired',null);
      pause(state.active.stage==='started'?'uncertain':'interrupted');
      delete state.active;
      save();
    }
    if(state.mode!=='off' && state.camera!==camera(diary,home.getGrant())) {
      pause('camera');
      save();
    }
  }
  function status(diary) {
    const available=camera(diary,home.getGrant());
    const {mode,version,reason,last,active,verified}=state;
    return {mode,version,reason,last,busy:Boolean(active),ready:Boolean(available),
      tested:Boolean(available && available===verified),...balance(state.charges,clock())};
  }
  async function control(command) {
    const {diary,revision}=home.read();
    await load(diary);
    const {mode,version,revision:expected}=command??{};
    requireThat(['off','once','auto'].includes(mode),422);
    if(mode==='off') pause(state.reason);
    else {
      const s=status(diary);
      requireThat(s.ready && !s.busy && !s.blocked && s.mode==='off' && s.version===version &&
        revision===expected && (mode==='once' || (s.tested && !s.reason)),
      409,'Refresh and review the camera, schedule and analysis limits.');
      Object.assign(state,{mode,version:randomUUID(),since:clock(),reason:null,pending:[],
        camera:camera(diary,home.getGrant()),failures:0});
    }
    save();
    return {ok:true};
  }
  async function display(diary,day,owner,previous) {
    await load(diary);
    const page=await getDay(day);
    const automatic=state.mode==='auto' && !balance(state.charges,clock()).blocked;
    const since=()=>stamp(Math.max(Date.parse(diary.trackingSince),state.since));
    if(previous && state.mode!=='off') {
      // Keep coverage and queued work for unchanged meals. A shared timing
      // change affects every window. Names and grace never authorize footage.
      const before=new Map(mealPlan(previous.schedule).map(m=>[m.id,m.start]));
      const plan=mealPlan(diary.schedule);
      const kept=new Set(plan.filter(m=>before.get(m.id)===m.start).map(m=>m.id));
      const changed=kept.size!==plan.length || kept.size!==before.size;
      const reset=previous.timeZone!==diary.timeZone || previous.schedule.monitoring!==diary.schedule.monitoring ||
        (!diary.schedule.meals && changed);
      if(changed || reset) {
        if(automatic && previous.timeZone===diary.timeZone)
          state.watched=elapsedCoverage(diary,previous,day,since(),state.watched);
        else delete state.watched;
        if(reset) state.since=previous.at;
        state.pending=state.pending.filter(job=>{
          if(!reset && kept.has(job.meal)) return true;
          if(job.day===day) recordFailure(page,job,'schedule');
          return false;
        });
        save();
      }
    }
    const visits=owner?page.visits:page.visits.map(v=>v.mixed?{...v,summary:catOnly[v.activity]}:v);
    const analysis=owner?status(diary):undefined;
    if(owner) {
      const now=clock();
      const failed=page.gaps.filter(g=>!(g.pendingUntil>now)).sort((a,b)=>Date.parse(a.start)-Date.parse(b.start));
      const meals=failed.length?windows(diary,day).filter(w=>w.mealName):[];
      // Match the current plan by time and source, even after a rename or
      // reordering. An unassigned failure still belongs to its original day.
      analysis.failedChecks=failed.map(g=>{
        const at=Date.parse(g.start);
        const meal=meals.find(w=>w.source===g.source && w.opens<=at && at<w.monitoringEnds) ??
          meals.find(w=>w.source===g.source && g.watchers?.includes(w.id) &&
            Date.parse(g.end)>w.opens && at<w.monitoringEnds);
        return {at:g.start,meal:meal?.id,code:g.code??(g.pendingUntil?'expired':'unknown')};
      });
    }
    return {page:{visits,gaps:page.gaps},analysis,
      otherEvents:owner?page.otherEvents??[]:undefined,monitoring:state.mode,
      priorCoverage:automatic && state.watched?.day===day ? state.watched.ranges : [],
      since:automatic?since():null};
  }
  async function admit(received) {
    await load();
    if(!received || state.mode==='off') return;
    const {diary}=home.read(),grant=home.getGrant();
    const receipt=grant.receipts.find(r=>r.id===received.id);
    const scope=coverage(diary,receipt);
    if(!scope || receipt.at<state.since) return;
    let job=state.pending.find(j=>j.receipt===receipt.id);
    if(received.duplicate && (!job || job.sent)) return;
    if(!job && state.mode==='once' && (state.pending.length || state.active)) return;
    if(!job) {
      const page=await getDay(scope.day);
      state.pending=state.pending.filter(j=>j.expires>clock());
      const blocked=balance(state.charges,clock()).blocked;
      const skipped=blocked || (clock()-receipt.at>2*minute?'expired':state.pending.length>=30?'busy':null);
      job={...scope,id:randomUUID(),receipt:receipt.id,motionAt:receipt.at,expires:receipt.at+5*minute,polls:0};
      const gap={id:job.id,start:stamp(receipt.at),end:stamp(scope.end),watchers:[scope.meal],source:scope.source};
      if(!skipped) gap.pendingUntil=job.expires+7*minute;
      if(page.gaps.length>=100) {
        pause('interrupted');
        save();
        return;
      }
      page.gaps.push(gap);
      if(skipped) {
        recordFailure(page,job,skipped);
        if(state.mode==='once') pause();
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
    return scope && scope.meal===job.meal && scope.day===job.day && scope.source===job.source &&
      scope.opens===job.opens && scope.end===job.end;
  }

  function discard(job) {
    state.pending=state.pending.filter(j=>j.id!==job.id);
    save();
    return stop;
  }
  async function fail(job,code,reason) {
    recordFailure(await getDay(job.day),job,code);
    // A single overlong recording doesn't disable subsequent automatic checks.
    if(reason || state.mode==='once') pause(reason);
    return discard(job);
  }
  async function prepare(id) {
    const job=state.pending.find(j=>j.id===id);
    if(!job?.sent) return stop;
    if(!authorized(job)) return fail(job,'cancelled');
    if(job.expires<=clock()) return fail(job,'expired');
    if(state.active) return state.active.id===id?stop:wait;
    const blocked=balance(state.charges,clock()).blocked;
    if(blocked) return fail(job,blocked);
    if(++job.polls>7) return fail(job,'unavailable');
    save();
    let info,target;
    try {
      if(home.getGrant().creds.expiresAt<=clock()+60000) {
        if(job.refreshed) return fail(job,'camera','camera');
        job.refreshed=true;
        await ring.refresh();
        return wait;
      }
      info=await resolveRecording({store:home,receiptId:job.receipt,request,clock,analysisSince:state.since});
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
      if(!await privacyOK(info,request)) return fail(job,'privacy','privacy');
      target=await capability(info,request);
      if(!target) return wait;
      if(!authorized(job)) return fail(job,'cancelled');
      if(job.expires<=clock()) return fail(job,'expired');
      if(!reserveAttempt(state,clock())) return fail(job,balance(state.charges,clock()).blocked||'busy');
      state.seen.push({key,until:clock()+7*dayMs});
    } catch {return fail(job,'camera','camera')}
    const {at,limit,bounds}=info;
    const attempt=randomUUID();
    state.active={...job,attempt,at,durationMs:limit-at,bounds,stage:'reserved',until:clock()+7*minute};
    discard(job);
    // The target exists only in this synchronous, IAM-authenticated reply.
    return {action:'download',target,attempt,at,durationMs:limit-at,bounds};
  }
  async function finish(job,message) {
    const paid=job.stage==='started';
    const cost=paid?estimate(message.usage):0;
    if(cost!==null && paid) state.charges.at(-1).cost=cost;
    if(!paid) state.charges.pop();
    let reason=message.cleanupFailed?'cleanup':
      message.failure==='credentials'?'credentials':message.failure==='quota'?'quota':
      cost===null?'uncertain':cost>reserve?'overspend':null;
    const page=await getDay(job.day);
    // The failure seen by the owner and the safety reason for pausing can
    // differ. An API error with unknown usage still retains its reservation.
    const failure=message.failure==='api' && !message.cleanupFailed?'api':reason || job.failure;
    const {code,rows,event}=failure?{code:failure}:
      !authorized(job)?{code:'cancelled'}:
      !paid?{code:job.stage==='reserved'?'download':'upload'}:
      review(job,message.output);
    delete state.active;
    if(code) {
      recordFailure(page,job,code,cost);
      state.failures=(state.failures??0)+1;
      if(state.mode==='once' || state.failures>=2) reason??='interrupted';
    } else {
      page.gaps=page.gaps.filter(g=>g.id!==job.id);
      // Same encrypted daily record and one-use settlement as the visits.
      // Never feed a private event into the cat diary or meal evaluator.
      if(event) {
        (page.otherEvents??=[]).push({at:stamp(job.motionAt??job.start),complete:true,...event});
        for(const row of rows) row.mixed=true;
      }
      page.visits.push(...rows);
      write('DIARY#'+job.day,page);
      state.last={at:clock(),cost,count:rows.length,complete:true,
        ...(event?{eventType:event.type}:{})};
      state.failures=0;
      state.verified=state.camera;
    }
    if(reason || state.mode==='once' || balance(state.charges,clock()).blocked==='budget') pause(reason);
    save();
    return stop;
  }

  async function broker(message) {
    await load();
    const {step,id,attempt,start,length}=message;
    if(step==='prepare') return prepare(id);
    if(step==='unavailable') {
      const pending=state.pending.find(j=>j.id===id);
      return pending?fail(pending,'unavailable',state.mode==='once'?'interrupted':null):stop;
    }
    const job=state.active;
    if(!job || id!==job.id || attempt!==job.attempt) return stop;
    if(step==='finish') return finish(job,message);
    if(!authorized(job) || job.failure) return stop;
    if(step==='upload' && job.stage==='reserved') {
      if(!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length<=0 || length>150000 ||
        Math.abs(start-job.at)>timingToleranceMs || Math.abs(length-job.durationMs)>timingToleranceMs ||
        start<job.bounds.opens || start+length>job.bounds.monitoringEnds) return stop;
      Object.assign(job,{start,length,stage:'uploading'});
    } else if(step==='start' && job.stage==='uploading') {
      // This transition may succeed exactly once. A lost acknowledgement
      // sacrifices this visit, never opening a second paid request.
      const now=clock();
      const blocked=balance(state.charges.slice(0,-1),now).blocked;
      if(blocked) {
        job.failure=blocked;
        save();
        return stop;
      }
      Object.assign(state.charges.at(-1),{at:now,day:billingDay(now)});
      job.stage='started';
    } else return stop;
    save();
    return {action:'proceed'};
  }
  return {admit,control,display,broker};
}
