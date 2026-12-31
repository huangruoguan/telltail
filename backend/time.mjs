import {requireThat} from './auth.mjs';

const dayFormat = timeZone => new Intl.DateTimeFormat('en-CA',{
  timeZone, year:'numeric', month:'2-digit', day:'2-digit',hourCycle:'h23',
  hour:'2-digit', minute:'2-digit', second:'2-digit'
});
function parts(date, zone) {
  return Object.fromEntries(dayFormat(zone).formatToParts(date).map(p => [p.type,p.value]));
}
export function localDay(date, zone) {
  const {year,month,day} = parts(date, zone);
  return [year,month,day].join('-');
}
export const iso = time => new Date(Math.floor(time / 1000) * 1000).toISOString().replace('.000Z','Z');
export const previousDay = day => iso(Date.parse(day)-86400000).slice(0,10);
export function checkDay(day) {
  requireThat(typeof day === 'string' && /^20\d\d-\d\d-\d\d$/.test(day) &&
    Number.isFinite(Date.parse(day)) && iso(Date.parse(day)).startsWith(day));
}
// Resolve the household wall clock on the selected date, including DST offsets.
export function possibleInstant(day, minute, zone) {
  checkDay(day);
  requireThat(Number.isInteger(minute) && minute >= 0 && minute < 1440);
  const target = Date.parse(day) + minute * 60000;
  let guess = target;
  for (let i=0; i<4; i++) {
    const p = parts(guess,zone);
    const difference = target - Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
    if (!difference) return guess;
    guess += difference;
  }
  return null;
}
export function instant(day,minute,zone) {
  const at=possibleInstant(day,minute,zone);
  requireThat(at!==null,422,'That local time does not exist. Choose another time.');
  return at;
}
