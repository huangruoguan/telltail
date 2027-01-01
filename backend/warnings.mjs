import {hash,requireThat} from './auth.mjs';
import {billingDay} from './budget.mjs';

// Of the encrypted item's 370 KB allowance, keep 330 KB for evidence, 16 KB
// for dismissals and room to finish the active job and settle queued checks.
const dismissalBytes=16000;

// Older days stored descriptions and timestamps with these IDs. Ignore that
// metadata on read so the next ordinary write keeps only the visibility flags.
export function diaryPage(page) {
  if(!page) return {visits:[],gaps:[]};
  if(!page.dismissals?.some(item=>typeof item!=='string')) return page;
  const ids=page.dismissals.map(item=>typeof item==='string'?item:item.id);
  return {...page,dismissals:[...new Set(ids)].sort()};
}

export function diaryFull({dismissals,...evidence}) {
  return Buffer.byteLength(JSON.stringify(evidence))>=330000;
}

export const isSkipped=f=>['burst','daily','budget','paused'].includes(f.code);

export const isCameraGap=g=>g.code==='cameraOffline' || g.code==='cameraUnavailable' || g.cameraGap===true;

// A full diary must still remember that coverage was incomplete. Bound the
// fallback to one interval. Multiple overflows conservatively widen it.
export function addGap(page,gap) {
  const existing=page.overflow?.id===gap.id?page.overflow:page.gaps.find(g=>g.id===gap.id);
  if(existing) {
    // Retries and out-of-order webhooks can describe the same meal.
    if(gap.start>=existing.start && gap.end<=existing.end) return false;
    if(gap.start<existing.start) existing.start=gap.start;
    if(gap.end>existing.end) existing.end=gap.end;
    return true;
  }
  if(page.gaps.length<100 && !diaryFull(page)) page.gaps.push(gap);
  else {
    const prior=page.overflow;
    page.overflow=prior?{id:'overflow',code:prior.code===gap.code?gap.code:'coverageUnknown',
      ...(isCameraGap(prior) || isCameraGap(gap)?{cameraGap:true}:{}),
      start:prior.start<gap.start?prior.start:gap.start,end:prior.end>gap.end?prior.end:gap.end}:gap;
  }
  return true;
}

// Only amber notices have identities here. Red alerts always follow the
// original evidence, including when old dismissals are still stored.
export function overviewWarnings(view,{page,checks,ledger,now,save},dismiss) {
  const owner=view.access==='owner',today=view.day===view.today;
  const dismissed=new Set(page.dismissals);
  const cards=new Map(),hidden=[];
  function issue(card,key,identity) {
    const id=hash(JSON.stringify([view.day,key,identity]));
    if(dismissed.has(id)) {hidden.push(key);return}
    if(!cards.has(card)) cards.set(card,[]);
    cards.get(card).push({key,id});
  }
  if(view.skippedMeals?.length) issue('system','clock',view.skippedMeals.map(m=>m.id));
  if(today && owner) {
    const {reason,blocked,limits,weekWarning,warning}=view.analysis;
    if(reason && !(reason==='camera' && view.analysis.cameraIssue)) issue('system','pause',[reason,ledger.since]);
    if(blocked) {
      const limit=blocked==='budget'?limits.cutoffUSD:limits[blocked];
      const period=blocked==='daily'?billingDay(now):ledger.charges.at(-1)?.at;
      issue('system',blocked,[limit,period]);
    }
    if(blocked!=='budget') {
      if(weekWarning) issue('system','week',limits.weekWarnUSD);
      if(warning) issue('system','month',limits.warnUSD);
    }
    if(!view.selectedCamera && !reason && !view.analysis.cameraIssue) issue('system','camera',view.revision);
  }
  for(const meal of view.meals) {
    if(meal.ate || meal.cameraGap || !meal.checkFailed || (!owner && !meal.gap)) continue;
    const failures=checks.filter(f=>f.meal===meal.id && !isSkipped(f));
    if(!failures.length && !meal.gap) continue;
    const key='meal:'+meal.id;
    issue(key,key,[meal.opens,failures.map(f=>[f.id??f.at,f.code])]);
  }
  const actions={};
  // The combined system card can contain several warnings. Only acknowledge
  // the exact group displayed, never an extra warning that just arrived.
  let matched;
  for(const [card,rows] of cards) {
    const id=hash(JSON.stringify(rows.map(row=>row.id)));
    if(id===dismiss) matched=rows;
    else if(owner) actions[card]=id;
  }
  if(dismiss!==undefined) {
    requireThat(owner,403);
    requireThat(matched,409,'This warning changed. Review the latest Overview.');
    for(const row of matched) dismissed.add(row.id);
    const dismissals=[...dismissed].sort();
    requireThat(Buffer.byteLength(JSON.stringify(dismissals))<=dismissalBytes,409,
      'No space for more dismissals on this day. The warning is still visible.');
    save({...page,dismissals});
    hidden.push(...matched.map(row=>row.key));
  }
  if(hidden.length || Object.keys(actions).length)
    view.overview={hidden,...(owner?{actions}:{})};
}
