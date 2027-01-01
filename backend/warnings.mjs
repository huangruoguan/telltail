import {hash,requireThat} from './auth.mjs';
import {billingDay} from './budget.mjs';
import {iso} from './time.mjs';

// Of the encrypted item's 370 KB allowance, keep 330 KB for evidence, 16 KB
// for dismissals and room to finish the active job and settle queued checks.
const dismissalBytes=16000;
export function diaryFull({dismissals,...evidence}) {
  return Buffer.byteLength(JSON.stringify(evidence))>=330000;
}

export const isSkipped=f=>['burst','daily','budget','paused'].includes(f.code);

// Only amber notices have identities here. A red missed meal is always
// evaluated independently from the original evidence.
export function overviewWarnings(view,{page,checks,ledger,now,save},dismiss) {
  const owner=view.access==='owner',today=view.day===view.today;
  let history=page.dismissals??[];
  const dismissed=new Set(history.map(row=>row.id));
  const cards=new Map(),hidden=[];
  function issue(card,key,details,identity) {
    const id=hash(JSON.stringify([view.day,key,identity]));
    if(dismissed.has(id)) {hidden.push(key);return}
    if(!cards.has(card)) cards.set(card,[]);
    cards.get(card).push({key,id,...details});
  }
  if(view.skippedMeals?.length) {
    const names=view.skippedMeals.map(m=>m.name);
    issue('system','clock',{kind:'clock',names},view.skippedMeals.map(m=>m.id));
  }
  if(today && owner) {
    const {reason,blocked,limits,weekWarning,warning}=view.analysis;
    if(reason) issue('system','pause',{kind:'pause',reason},[reason,ledger.since]);
    if(blocked) {
      const limit=blocked==='budget'?limits.cutoffUSD:limits[blocked];
      const period=blocked==='daily'?billingDay(now):ledger.charges.at(-1)?.at;
      issue('system',blocked,{kind:blocked,limit},[limit,period]);
    }
    if(blocked!=='budget') {
      if(weekWarning) issue('system','week',{kind:'week',limit:limits.weekWarnUSD},limits.weekWarnUSD);
      if(warning) issue('system','month',{kind:'month',limit:limits.warnUSD},limits.warnUSD);
    }
    if(!view.selectedCamera && !reason) issue('system','camera',{kind:'camera'},view.revision);
  }
  for(const meal of view.meals) {
    if(meal.ate || !meal.checkFailed || (!owner && !meal.gap)) continue;
    const failures=checks.filter(f=>f.meal===meal.id && !isSkipped(f));
    if(!failures.length && !meal.gap) continue;
    const key='meal:'+meal.id;
    issue(key,key,{kind:'checks',name:meal.name,count:failures.length || 1},
      [meal.opens,failures.map(f=>[f.id??f.at,f.code])]);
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
    history=[...history,...matched.map(({key,...row})=>({...row,at:iso(now)}))];
    requireThat(Buffer.byteLength(JSON.stringify(history))<=dismissalBytes,409,
      'No space for more dismissals on this day. The warning is still visible.');
    save({...page,dismissals:history});
    hidden.push(...matched.map(row=>row.key));
  }
  if(owner && history.length)
    view.analysis.dismissedWarnings=history.map(({id,...item})=>item);
  if(hidden.length || Object.keys(actions).length)
    view.overview={hidden,...(owner?{actions}:{})};
}
