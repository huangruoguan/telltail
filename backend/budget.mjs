import {localDay} from './time.mjs';
import {requireThat} from './auth.mjs';

// Ledger amounts are integer millionths of a dollar. Only the daily cap
// resets at Pacific midnight. The other windows use elapsed time.
export const reserve=1_000_000, warning=50*reserve, ceiling=80*reserve, dailyLimit=15;
export const defaultLimits=Object.freeze({burst:12,daily:dailyLimit,weekWarnUSD:12,warnUSD:warning/reserve,cutoffUSD:ceiling/reserve});
const burstMs=4*3600000, dayMs=86400000, weekMs=7*dayMs, budgetMs=30*dayMs;
export const billingDay=t=>localDay(t,'America/Los_Angeles');
const count=n=>Number.isSafeInteger(n) && n>=0 && n<=10_000_000;

// Whole dollars in the owner editor. Keep the existing $80 upper bound
// independent of browser validation. Attempts and ledger entries never reset
// when a limit changes.
export function validateLimits(value,previous=defaultLimits) {
  // An older editor sends four fields. Keep the household's burst cap on
  // those saves, including when the ledger predates the four-hour window.
  const limits={burst:previous.burst??defaultLimits.burst,...value};
  const {burst,daily,weekWarnUSD,warnUSD,cutoffUSD}=limits;
  requireThat(Object.keys(limits).length===5 &&
    [burst,daily,weekWarnUSD,warnUSD,cutoffUSD].every(Number.isSafeInteger),422,'Enter whole numbers for all limits.');
  requireThat(burst>=1 && burst<=60,422,'Choose 1 to 60 attempts per four hours.');
  requireThat(daily>=1 && daily<=60,422,'Choose 1 to 60 attempts per day.');
  requireThat(cutoffUSD<=ceiling/reserve && [weekWarnUSD,warnUSD].every(n=>n>=1 && n<cutoffUSD),422,
    'Set each warning to at least $1 and below the 30-day cutoff. The cutoff can be up to $80.');
  return {burst,daily,weekWarnUSD,warnUSD,cutoffUSD};
}

// Standard GPT-6.3 Astra rates, including the long-context tier.
// Unknown input composition is priced as all cache writes.
export function estimate({input,output,cached,cacheWrite}={}) {
  if(!count(input) || !count(output) || input===0) return null;
  const [read,hit,write,out]=input>272000?[160,8,200,600]:[80,4,100,400];
  if(cached==null || cacheWrite==null) return Math.ceil((input*write+output*out)/10);
  if(!count(cached) || !count(cacheWrite) || cached+cacheWrite>input) return null;
  return Math.ceil(((input-cached-cacheWrite)*read+cached*hit+cacheWrite*write+output*out)/10);
}

export function balance(charges,now,limits=defaultLimits) {
  const today=billingDay(now);
  const burst=limits.burst??defaultLimits.burst;
  const recent=[];
  let used=0,attempts=0,todayUsed=0,burstUsed=0,weekUsed=0,weekAttempts=0,monthAttempts=0;
  for(const charge of charges) {
    if(!Number.isSafeInteger(charge.cost) || charge.cost<0 || !Number.isSafeInteger(charge.at)) throw Error();
    if(charge.at<=now-budgetMs) continue;
    used+=charge.cost;
    monthAttempts++;
    if(charge.at>now-weekMs) {weekUsed+=charge.cost;weekAttempts++}
    if(charge.at>now-burstMs) {burstUsed+=charge.cost;recent.push(charge.at)}
    if(charge.day===today) {todayUsed+=charge.cost;attempts++}
  }
  const blocked=used+reserve>limits.cutoffUSD*reserve?'budget':
    attempts>=limits.daily?'daily':recent.length>=burst?'burst':null;
  // After a limit reduction, several attempts may need to expire before
  // another fits. Find the oldest of the most recent N attempts.
  const next=blocked==='burst'?recent.sort((a,b)=>b-a)[burst-1]+burstMs:null;
  return {used,attempts,todayUsed,burstAttempts:recent.length,burstUsed,weekUsed,weekAttempts,monthAttempts,
    weekWarning:weekUsed>=limits.weekWarnUSD*reserve,warning:used>=limits.warnUSD*reserve,
    blocked,...(next?{burstNextAt:next}:{})};
}

export function reserveAttempt(state,now,retryOf) {
  // Only the current, already submitted job can add a second reservation.
  // Keep the original dollar when the provider did not return usage.
  if(retryOf!==undefined) {
    if(!retryOf || state.active!==retryOf || retryOf.stage!=='started' || retryOf.retry) return false;
  } else if(state.active) return false;
  if(balance(state.charges,now,state.limits).blocked) return false;
  state.charges=state.charges.filter(c=>c.at>now-budgetMs);
  state.charges.push({at:now,day:billingDay(now),cost:reserve});
  if(retryOf) retryOf.retry='model';
  return true;
}
