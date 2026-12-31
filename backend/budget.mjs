import {localDay} from './time.mjs';

// All ledger amounts are integer millionths of a dollar. A rolling 31 days
// avoids assuming that a local month boundary replenishes the API grant.
export const reserve=1_000_000, warning=50*reserve, ceiling=80*reserve, dailyLimit=15;
const dayMs=86400000;
export const billingDay=t=>localDay(t,'America/Los_Angeles');
const count=n=>Number.isSafeInteger(n) && n>=0 && n<=10_000_000;

// Standard GPT-6.3 Astra rates, including the long-context tier.
// Unknown input composition is priced as all cache writes.
export function estimate({input,output,cached,cacheWrite}={}) {
  if(!count(input) || !count(output) || input===0) return null;
  const [read,hit,write,out]=input>272000?[160,8,200,600]:[80,4,100,400];
  if(cached==null || cacheWrite==null) return Math.ceil((input*write+output*out)/10);
  if(!count(cached) || !count(cacheWrite) || cached+cacheWrite>input) return null;
  return Math.ceil(((input-cached-cacheWrite)*read+cached*hit+cacheWrite*write+output*out)/10);
}

export function balance(charges,now) {
  const today=billingDay(now);
  let used=0,attempts=0;
  for(const charge of charges) {
    if(!Number.isSafeInteger(charge.cost) || charge.cost<0 || !Number.isSafeInteger(charge.at)) throw Error();
    if(charge.at<=now-31*dayMs) continue;
    used+=charge.cost;
    if(charge.day===today) attempts++;
  }
  return {used,attempts,warning:used>=warning,blocked:used+reserve>ceiling?'budget':attempts>=dailyLimit?'daily':null};
}

export function reserveAttempt(state,now,retryOf) {
  // Only the current, already submitted job can add a second reservation.
  // Keep the original dollar when the provider did not return usage.
  if(retryOf!==undefined) {
    if(!retryOf || state.active!==retryOf || retryOf.stage!=='started' || retryOf.retry) return false;
  } else if(state.active) return false;
  if(balance(state.charges,now).blocked) return false;
  state.charges=state.charges.filter(c=>c.at>now-31*dayMs);
  state.charges.push({at:now,day:billingDay(now),cost:reserve});
  if(retryOf) retryOf.retry='model';
  return true;
}
