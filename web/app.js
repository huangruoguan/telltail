import {api} from './client.js';
import './theme.js';

const app = document.querySelector('#app');
const sheet = document.querySelector('#sheet');
const toast = document.querySelector('#toast');
const art = '<img class="art" src="/assets/mealtime.webp" width="960" height="640" alt="">';
const photo = '<img class="avatar" src="/assets/portrait.webp" width="324" height="324" alt="">';
const tail = '<span class="tail" aria-hidden="true"><span><span></span></span></span>';
const logo = '<span class="logo">'+photo+'<span class="wordmark">'+
  '<img src="/assets/wordmark.webp" width="600" height="198" alt="Telltail">'+tail+'</span></span>';
const icon = (name, size=20) => '<svg width="'+size+'" height="'+size+'" aria-hidden="true"><use href="/assets/icons.svg#'+name+'"></use></svg>';
const safe = text => String(text).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const button = (action,label,cls='',attrs='') => '<button type="button" class="'+cls+'" data-action="'+action+'" '+attrs+'>'+label+'</button>';
const square = (action, symbol, text, disabled=false) => button(action,icon(symbol,19),'square',
  'aria-label="'+text+'" title="'+text+'" '+(disabled?'disabled':''));
const google = '<svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true"><path fill="#4285f4" d="M22.6 12.3c0-.8-.07-1.5-.2-2.2H12v4.2h5.95a5 5 0 0 1-2.2 3.25v2.73h3.56c2.1-1.92 3.29-4.74 3.29-7.98Z"/><path fill="#34a853" d="M12 23c2.97 0 5.46-.98 7.31-2.72l-3.56-2.73c-1 .66-2.27 1.05-3.75 1.05-2.9 0-5.36-1.96-6.24-4.59H2.1v2.83A11 11 0 0 0 12 23Z"/><path fill="#fbbc05" d="M5.76 14.01a6.6 6.6 0 0 1 0-4.02V7.16H2.1a11 11 0 0 0 0 9.68Z"/><path fill="#ea4335" d="M12 5.4c1.62 0 3.07.55 4.21 1.65l3.15-3.15A10.55 10.55 0 0 0 12 1a11 11 0 0 0-9.9 6.16l3.66 2.83C6.64 7.36 9.1 5.4 12 5.4Z"/></svg>';

const activityLabels = {
  EATING_DRY:'Dry food', EATING_WET:'Canned food', DRINKING:'Drinking water',
  INVESTIGATING:'Checking a bowl', SNIFFING:'Sniffing', LICKING_EMPTY_BOWL:'Licking an empty bowl',
  WAITING_FOR_FOOD:'Waiting for food', PASSING_BY:'Passing by', OTHER:'Feeding area visit'
};
// Each diary filter shares one illustration across its activities.
const visitGroup = activity => activity.startsWith('EATING_') ? 'food' : activity==='DRINKING' ? 'water' : 'other';
// The display choice controls the illustration. Each serving keeps its own ID.
const mealArt = new Map([
  ['Breakfast','sunrise'], ['Lunch','sun'], ['Supper','moon'], ['Snack','treat']
]);
const mealChoices = [...mealArt.keys()];
const tabs = {overview:['Overview','house'],diary:['Diary','book-open'],settings:['Settings','settings']};
const showVerdict = m => m.ate || (m.started && m.monitored && !m.gap && !m.pending);
function verdict(m) {
  if(m.cameraGap && m.gap && !m.ate) return '<span class="status">Unverified</span>';
  if (!showVerdict(m)) return '<span></span>';
  if (m.ate) return '<span class="status ate">'+icon('circle-check',15)+'Ate</span>';
  if (m.due) return '<span class="status missed">'+icon('circle-alert',15)+'Missed</span>';
  return '<span class="status">Not yet</span>';
}
const filters = {all:'All visits',food:'Food',water:'Water',other:'Other'};
const eventLabels = {HUMAN:'Human',OBJECT:'Object',OTHER:'Other'};
const eventFilters = {all:'All events',...eventLabels};
let state, section='overview', journalView='visits', filter='all', turn=0, timeout, lockTimer, pending=false;
const shape = name => '<span class="shape '+name+'" aria-hidden="true"></span>';
const pretty = (day, weekday='long') => new Date(day+'T12:00:00Z').toLocaleDateString('en-US',
  {month:'short', day:'numeric',year:'numeric',weekday,timeZone:'UTC'});
const homeFormatter = () => new Intl.DateTimeFormat('en-US',{
  timeZone:state.timeZone,year:'numeric',month:'2-digit',day:'2-digit',
  hourCycle:'h23',hour:'2-digit',minute:'2-digit',second:'2-digit'
});
function homeTime(t,formatter) {
  const p=Object.fromEntries(formatter.formatToParts(new Date(t)).map(part=>[part.type,part.value]));
  return {day:[p.year,p.month,p.day].join('-'),second:p.hour*3600+p.minute*60+Number(p.second)};
}
const dateOf = t => homeTime(t,homeFormatter()).day;
const clock = (t,seconds=false) => new Date(t).toLocaleTimeString('en-US',{
  hour:'numeric',minute:'2-digit',second:seconds?'2-digit':undefined,timeZone:state.timeZone});
const mm = n => String(n).padStart(2,'0');
const inputTime = m => mm(Math.floor(m/60))+':'+mm(m%60);
const minutes = t => Number(t.split(':')[0])*60+Number(t.split(':')[1]);
function rangeLabel(from,to) {
  const start=from.replace(':00',''), end=to.replace(':00','');
  return (start.slice(-2)===end.slice(-2)?start.slice(0,-3):start)+'–'+end;
}
const windowLabel=m=>rangeLabel(clock(m.opens),clock(m.monitoringEnds));
const checkErrors={
  duration:'Recording too long.',
  burst:'4-hour limit reached.',
  daily:'Daily check limit reached.',
  budget:'Spending limit reached.',
  quota:'OpenAI usage or rate limit reached.',
  rateLimit:'OpenAI temporarily limited requests.',
  overloaded:'OpenAI was temporarily overloaded.',
  authTimeout:'OpenAI sign-in timed out.',
  authUnavailable:'The sign-in service was unavailable.',
  modelTimeout:'OpenAI didn’t return the analysis in time.',
  overspend:'The check exceeded its spending allowance.',
  incomplete:'Some seconds of the recording were not checked.',
  analysis:'The video review failed.',
  api:'OpenAI rejected the request.',
  unavailable:'Ring didn’t make the recording available in time.',
  camera:'Couldn’t verify the Ring recording.',
  cameraOffline:'The Ring camera was offline during this meal.',
  cameraUnavailable:'Telltail couldn’t access Ring during this meal.',
  motionMissing:'Ring recorded motion that wasn’t checked.',
  coverageUnknown:'Couldn’t verify Ring coverage for this meal.',
  privacy:'Couldn’t confirm camera privacy settings.',
  credentials:'OpenAI authorization failed.',
  download:'Couldn’t download the recording.',
  upload:'Couldn’t upload the recording.',
  schedule:'The meal plan changed before the check started.',
  cancelled:'The check was cancelled.',
  paused:'Skipped when Meal watch paused.',
  unfinished:'No result or reason was recorded.',
  expired:'The check timed out.',
  busy:'Too many checks were waiting.',
  cleanup:'Couldn’t confirm deletion of the temporary upload.',
  uncertain:'The cost of the request couldn’t be confirmed.'
};
const checkReason=code=>Object.hasOwn(checkErrors,code)?checkErrors[code]:'Couldn’t verify the recording.';
const checkRecords=()=>state.access==='owner'?state.analysis?.failedChecks??[]:[];
const skipped=f=>['burst','daily','budget','paused'].includes(f.code);
function mealChecks(meal) {
  const checks=meal.ate?[]:checkRecords().filter(f=>f.meal===meal.id);
  const failures=checks.filter(f=>!skipped(f));
  // Members get the shared flag without private reasons. Preserve warnings
  // for legacy gaps when neither a flag nor a reason is available.
  const failed=failures.length>0 || (meal.gap && (meal.checkFailed ?? checks.length===0));
  return {checks,failures,failed};
}
const checkSummary=f=>clock(f.at)+' · '+checkReason(f.code);
function failureList(checks) {
  // Closely spaced motion events can otherwise look like duplicate entries.
  const times=checks.map(f=>clock(f.at));
  return '<ul class="check-failures">'+checks.map((f,i)=>{
    const repeated=times[i]===times[i-1] || times[i]===times[i+1];
    return '<li><time>'+(repeated?clock(f.at,true):times[i])+'</time><span>'+checkReason(f.code)+'</span></li>';
  }).join('')+'</ul>';
}
const checkHistory=(title,items)=>items.length?'<details class="analysis-info"><summary>'+title+
  ' · '+pretty(state.day,'short')+' ('+items.length+')</summary>'+failureList(items)+'</details>':'';
const shortPeriod=n=>n%60?n+'m':(n/60)+'h';
const duration = seconds => {
  const n = Math.round(seconds);
  return n>=60 ? Math.floor(n/60)+'m'+(n%60?' '+n%60+'s':'') : n+'s';
};
function notify(message) {
  clearTimeout(timeout);
  toast.textContent = message;
  timeout = setTimeout(() => toast.textContent='',3500);
}
function clearView() {
  resetPull();
  turn++;
  clearTimeout(lockTimer);
  state=null;
  sheet.close();
  sheet.replaceChildren();
  app.replaceChildren();
  toast.textContent='';
  section='overview';journalView='visits';filter='all';
}
function lockLater() {
  clearTimeout(lockTimer);
  if (state) lockTimer=setTimeout(() => {clearView();reconnect('Diary locked','Reconnect to continue.');},15*60000);
}
function reconnect(title,copy) {
  app.innerHTML='<main class="reconnect">'+logo+'<h1>'+title+'</h1><p>'+copy+'</p>'+button('retry','Reconnect','primary')+'</main>';
}
function login(demo, failed, linking) {
  app.innerHTML = '<main class="welcome"><section class="welcome-card">'+logo+
    '<div class="welcome-art">'+art+'</div><div class="welcome-content">'+
    (linking?'<h1>Connect Ring</h1><p>Sign in with the Google account you chose for Telltail. You’ll review both accounts before connecting.</p>':
      '<h1>A closer look at <em>mealtime.</em></h1><p>See when your cat eats dry food after each PETKIT serving.</p>')+
    (failed?'<p class="error">Sign-in didn’t finish. Please try again.</p>':'')+
    (demo ? button('demo','Open sample diary '+icon('arrow-right'),'primary wide')+
      '<p class="hint">'+icon('shield-check',16)+' Local preview · Sample data only</p>' :
      '<a class="google wide" href="/auth/google">'+google+'Continue with Google</a>'+
      '<p class="hint">'+icon('lock-keyhole',15)+' Use an authorized Google account.</p>')+
    '</div></section></main>';
}
function nav() {
  return '<nav aria-label="Main">'+Object.entries(tabs).map(([key,[name,symbol]]) =>
    button('tab:'+key,icon(symbol,19)+name,key===section?'selected':'',key===section?'aria-current="page"':'')).join('')+'</nav>';
}
function top() {
  return '<header><div class="bar">'+button('reload',logo,'brand','title="Refresh Telltail"')+nav()+
    '<div class="account">'+(state.demo?'<span class="sample">Sample diary</span>':'')+
    button('account',icon('user-round',21),'account-btn','aria-label="Account"')+'</div></div>'+
    '<svg class="pull-meter" viewBox="0 0 32 32" aria-hidden="true">'+
    '<circle cx="16" cy="16" r="13" pathLength="100"/><path d="M16 10v12m-5-5 5 5 5-5"/></svg>'+
    '<div class="pull-hint" role="status"></div></header>';
}
function datePicker() {
  return '<div class="date-control">'+square('previous','chevron-left','Previous day')+
    button('calendar',icon('calendar-days',18)+'<span>'+(state.day===state.today?'Today':pretty(state.day,'short'))+'</span>','date')+
    square('next','chevron-right','Next day',state.day>=state.today)+'</div>';
}
function mealRow(m) {
  return button('meal:'+m.id,shape(mealArt.get(m.name)??'food')+
    '<span class="meal-label"><b>'+safe(m.name)+'</b>'+
    '<small class="meal-time">'+clock(m.opens).replace(':00','')+'</small></span>'+
    verdict(m)+icon('chevron-right',17),'meal-row');
}
const checkTitle=(name,count)=>count>1?count+' checks failed for '+name:name+' check failed';
function amberNotice(key,symbol,action,lines) {
  const body=icon(symbol,22)+'<span><b>'+safe(lines[0])+'</b>'+
    lines.slice(1).map(message=>'<small>'+safe(message)+'</small>').join('')+'</span>';
  const id=state.access==='owner' && state.overview?.actions?.[key];
  const label='Dismiss '+lines[0]+' for the household';
  // Keep the details and dismiss targets separate for touch and keyboard users.
  return '<div class="notice gap">'+
    (action?button(action,body+icon('chevron-right',17),'warning-body'):'<div class="warning-body">'+body+'</div>')+
    (id?button('dismissWarning:'+safe(id),icon('x',18),'dismiss-warning',
      'aria-label="'+safe(label)+'" title="Dismiss for the household"'):'')+'</div>';
}
function cameraNotice(code) {
  if(!code) return '';
  const offline=code==='cameraOffline';
  const title=offline?'Camera offline':'Camera unavailable';
  const message=offline?'Ring reports the camera is offline. Check its power and Wi-Fi.':
    isMember()?'Telltail can’t reach the camera. Ask the household owner to check Ring access.':
    !state.selectedCamera?'Reconnect the camera in Ring, then resume Meal watch.':
    'Telltail can’t access the camera. Check the connection in Ring.';
  return '<div role="alert">'+button('camera',icon('cloud-off',22)+'<span><b>'+title+'</b><small>'+message+
    '</small></span>'+icon('chevron-right',17),'notice missed camera-issue')+'</div>';
}
function mealNotices() {
  const today=state.day===state.today;
  const a=today && state.access==='owner' && state.analysis;
  const hidden=new Set(state.overview?.hidden);
  const warnings=[];
  if(state.skippedMeals?.length && !hidden.has('clock'))
    warnings.push('The clock change skipped '+new Intl.ListFormat('en-US').format(state.skippedMeals.map(m=>m.name))+'.');
  const issue=today && state.analysis?.cameraIssue;
  const attention=a?.reason && !(issue && a.reason==='camera') && !hidden.has('pause');
  const blocked=a?.blocked && !hidden.has(a.blocked);
  if(attention) warnings.push('Meal watch paused for review');
  if(blocked) warnings.push(limitLabel(a.blocked));
  const spending=spendingWarnings(a,hidden);
  warnings.push(...spending);
  // Only the owner can act on a missing camera.
  const missingCamera=today && state.access!=='member' && !state.selectedCamera && !hidden.has('camera');
  if(missingCamera && !a?.reason && !issue) warnings.push('No Ring camera selected');
  let warning='';
  if(warnings.length) {
    const action=attention || blocked || spending.length?'analysis':missingCamera?'camera':null;
    warning=amberNotice('system','circle-alert',action,warnings);
  }
  // Current limits have their own notice above. Skips and checks outside
  // the current plan stay in history without generating a failure card.
  for(const meal of state.meals) {
    const key='meal:'+meal.id;
    if(meal.ate || meal.cameraGap || hidden.has(key)) continue;
    const {failures,failed}=mealChecks(meal);
    if(!failed) continue;
    const lines=[checkTitle(meal.name,failures.length)];
    const latest=failures.at(-1);
    if(latest) lines.push(checkSummary(latest));
    warning+=amberNotice(key,'cloud-off',key,lines);
  }
  const alerts=state.meals.filter(m=>m.alert && !m.ate && !m.gap && !m.pending);
  return cameraNotice(issue)+warning+alerts.map(m=>button('meal:'+m.id,icon('bell',21)+'<span><b>Missed '+safe(m.name)+
    '</b><small>No eating detected by '+clock(m.deadline)+'.'+
    (Date.parse(m.monitoringEnds)<Date.parse(m.deadline)?' Monitoring ended at '+clock(m.monitoringEnds)+'.':
     !m.monitoringEnded?' Monitoring continues until '+clock(m.monitoringEnds)+'.':'')+
    '</small></span>'+icon('chevron-right',17),'notice missed')).join('');
}
const MAX_VISIT_ROWS=4;
const visitPriority={other:0,water:1,food:2};
function dayVisits(formatter) {
  // Only known cat activities belong on the chart. A private event with
  // type OTHER is separate from a cat visit with activity OTHER.
  const visits=state.visits.filter(v=>Object.hasOwn(activityLabels,v?.activity));
  // Keep the list in real time order, even when the household clock goes back.
  return visits.map(({start,activity})=>({
    ...homeTime(start,formatter),start:Date.parse(start),group:visitGroup(activity)
  })).filter(v=>v.day===state.day)
    .sort((a,b)=>a.start-b.start);
}
function monitoringRanges(meal,formatter) {
  // Plot the evaluated interval, including any cutoff at the next serving.
  // Look at its last included second so midnight lands at 24:00.
  const start=Date.parse(meal.opens),end=Date.parse(meal.monitoringEnds);
  if(!(start<end)) return [];
  const first=homeTime(start,formatter),last=homeTime(end-1,formatter);
  if(first.day!==state.day) return [];
  if(last.day===first.day && last.second+1-first.second===(end-start)/1000)
    return [[first.second,last.second+1]];

  // Only windows spanning a clock change need to project each real minute.
  // Skip nonexistent hours and shade a repeated minute only once.
  const seconds=[];
  for(let t=start;t<end;t+=60000) {
    const local=homeTime(t,formatter);
    if(local.day===state.day) seconds.push(local.second);
  }
  const ranges=[];
  for(const second of seconds.sort((a,b)=>a-b)) {
    const prior=ranges.at(-1);
    if(prior && prior[1]>=second) prior[1]=second+60;
    else ranges.push([second,second+60]);
  }
  return ranges;
}
function monitoringBands(formatter) {
  const bands=state.meals.map(meal=>{
    const ranges=monitoringRanges(meal,formatter);
    if(!ranges.length) return '';
    return '<g><title>'+safe(meal.name+' · '+windowLabel(meal))+'</title>'+
      ranges.map(([start,end])=>'<rect x="'+start+'" width="'+(end-start)+'" height="1"/>').join('')+'</g>';
  }).join('');
  return '<svg class="visit-windows" viewBox="0 0 86400 1" preserveAspectRatio="none" aria-label="Meal monitoring windows">'+bands+'</svg>';
}
function visitTimeline(visits,formatter) {
  if(!visits.length) return list([]);
  const counts={food:0,water:0,other:0};
  const points=visits.map(({group,second})=>{
    counts[group]++;
    return '<li data-group="'+group+'" data-second="'+second+'" aria-label="'+wallClock(Math.floor(second/60))+' · '+filters[group]+'">'+
      '<span class="visit-disc">'+shape(group)+'</span></li>';
  });
  const ticks=Array.from({length:25},(_,h)=>{
    const label=h%6===0?'<b>'+(h%12||12)+' <small>'+(h%24<12?'AM':'PM')+'</small></b>':'';
    return '<span>'+label+'</span>';
  });
  const totals=Object.entries(counts).map(([group,n])=>
    '<span>'+shape(group)+filters[group]+' <b>'+n+'</b></span>');
  return '<div class="panel visit-chart">'+
    '<div class="visit-plot">'+monitoringBands(formatter)+
    '<ol id="visit-track" role="list" aria-label="Cat visits by time of day">'+points.join('')+'</ol></div>'+
    '<div class="visit-axis" aria-hidden="true">'+ticks.join('')+'</div>'+
    '<div class="visit-totals">'+totals.join('')+'</div></div>';
}
function layoutVisits() {
  const track=document.getElementById('visit-track');
  if(!track) return;
  // Measure once. Use the same diameter for the illustration and collisions.
  const width=track.getBoundingClientRect().width;
  const size=Math.min(29,width*.095);
  const step=size+5, stem=16;
  const rows=[];
  // Give each category its own range of layers, newest on top within it.
  // Pack left to right by wall time, which can repeat on a fall-back day.
  const points=Array.from(track.children,(point,i)=>{
    const priority=visitPriority[point.dataset.group];
    return {point,priority,layer:priority*track.children.length+i+1,fraction:Number(point.dataset.second)/86400};
  });
  for(const {point,priority,layer,fraction} of points.sort((a,b)=>a.fraction-b.fraction)) {
    const x=fraction*width;
    // Take the lowest clear row, otherwise overlap the least important disc.
    // Keep the last disc of each kind so a paw can't mask a bowl underneath.
    let row=0, weakest=Infinity;
    for(let r=0;r<MAX_VISIT_ROWS;r++) {
      const top=rows[r]?.findLast(disc=>disc?.right>x);
      if(!top) {row=r;break}
      if(top.layer<weakest) {row=r;weakest=top.layer}
    }
    (rows[row]??=[])[priority]={right:x+size+1.25,layer};
    point.firstElementChild.style.zIndex=String(layer);
    point.style.left=fraction*100+'%';
    point.style.height=stem+row*step+'px';
  }
  track.style.setProperty('--visit-size',size+'px');
  track.style.height=stem+(rows.length-1)*step+size+'px';
}
window.addEventListener('resize',layoutVisits);
function overview() {
  const formatter=homeFormatter(),visits=dayVisits(formatter);
  const count = state.meals.filter(m=>m.ate).length;
  return datePicker()+mealNotices()+
    '<div class="summary"><section class="banner">'+art+'<div class="score"><h2>Meals observed</h2>'+
    '<div class="score-number"><strong>'+count+'</strong> of '+state.meals.length+'</div></div></section>'+
    '<section class="panel schedule"><h2>Meal plan</h2>'+
    state.meals.map(mealRow).join('')+'</section></div>'+
    '<section><div class="section-heading"><h2>Visits <span class="count">'+visits.length+'</span></h2></div>'+visitTimeline(visits,formatter)+'</section>';
}
function row(v) {
  const label=activityLabels[v.activity]||activityLabels.OTHER;
  const length=(Date.parse(v.end)-Date.parse(v.start))/1000;
  return '<article class="visit-row">'+shape(visitGroup(v.activity))+'<span class="entry-title"><b>'+label+'</b><small>'+clock(v.start)+'</small></span>'+
    '<span class="entry-copy">'+safe(v.summary)+'</span><span class="duration">'+icon('clock-3',15)+duration(length)+'</span></article>';
}
function list(visits,filtered=false) {
  return visits.length ? '<div class="panel list">'+visits.map(row).join('')+'</div>' :
    '<div class="panel empty">'+shape('other')+(filtered?
      '<b>No matching visits</b><p>Try another filter or day.</p>':
      '<b>No visits recorded</b><p>Cat visits appear during meal monitoring.</p>')+'</div>';
}
function eventList() {
  const events=state.otherEvents.filter(e=>filter==='all'||filter===e.type)
    .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  if(!events.length) return '<div class="panel empty">'+icon('event-other',42)+
    (filter==='all'?'<b>No other events recorded</b><p>Events appear here after meal watch checks a recording.</p>':
      '<b>No matching events</b><p>Try another filter or day.</p>')+'</div>';
  return '<div class="panel list">'+events.map(e=>
    '<article class="visit-row event-row">'+icon('event-'+e.type.toLowerCase(),44)+
    '<span class="entry-title"><b>'+eventFilters[e.type]+'</b><small>'+clock(e.at)+'</small></span>'+
    '<span class="entry-copy">'+safe(e.summary)+(e.complete===false?'<small>Recording check failed</small>':'')+'</span></article>'
  ).join('')+'</div>';
}
function journal() {
  const owner=state.access==='owner' && Array.isArray(state.otherEvents);
  const events=owner && journalView==='events';
  const options=events?eventFilters:filters;
  const selector=owner?'<div class="diary-switch" role="group" aria-label="Diary view">'+
    button('journal:visits','Cat visits',events?'':'selected','aria-pressed="'+!events+'"')+
    button('journal:events',icon('lock-keyhole',15)+'Other events',events?'selected':'','aria-pressed="'+events+'"')+
    '</div>':'';
  const header=(state.monitoring?datePicker():'')+selector+
    '<div class="filters" role="group" aria-label="'+(events?'Event':'Visit')+' filters">'+Object.entries(options).map(([key,name])=>button('filter:'+key,name,
      key===filter?'selected':'','aria-pressed="'+(filter===key)+'"')).join('')+'</div>';
  if(events) return header+eventList();
  const entries = state.visits.filter(v=>filter==='all'||visitGroup(v.activity)===filter);
  if(!entries.length) return header+list([],filter!=='all');
  const groups = new Map();
  for (const v of entries) {
    const key=dateOf(v.start);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(v);
  }
  if(state.monitoring && groups.size===1 && groups.has(state.day)) return header+list(entries);
  return header+
    ([...groups].map(([day,visits])=>'<div class="section-heading"><h2>'+pretty(day)+'</h2>'+
      button('day:'+day,'Day view '+icon('arrow-right',17),'text-btn')+'</div>'+list(visits)).join(''));
}
function setting(action,symbol,title,desc) {
  return button(action,icon(symbol,23)+'<span><b>'+title+'</b><small>'+safe(desc)+'</small></span>'+icon('chevron-right',17),'setting');
}
const isMember=()=>state?.access==='member';
const inHousehold=()=>state?.access==='owner' || isMember();
// Keep the same forms for both roles. Navigation, disclosure controls and
// sign-out live outside these fieldsets and remain usable.
const settingsFields=html=>isMember()?'<fieldset class="view-only" disabled>'+html+'</fieldset>':html;
function ringShortcut() {
  // Window width changes the layout, never the destination. A phone may
  // report a desktop user agent, so default to the website when unsure.
  const phone=navigator.userAgentData?.mobile ?? /iPhone|Android.*Mobile/i.test(navigator.userAgent);
  const label=phone?'Open Ring app':'Open Ring website in a new tab';
  const destination=phone?'href="ring://"':'href="https://ring.com/" target="_blank"';
  return '<a class="ring-launch" '+destination+' aria-label="'+label+'" title="'+label+'" rel="noopener noreferrer">'+
    '<img src="/assets/ring.jpg" width="36" height="36" alt=""></a>';
}
const selectedCameraName=()=>state.cameras.find(c=>c.id===state.selectedCamera)?.name;
function cameraSetting() {
  const picker=setting('camera','video','Ring camera',(state.demo?'Sample · ':'')+(selectedCameraName() || 'None selected'));
  if(!inHousehold()) return picker;
  return '<div class="camera-row">'+picker+ringShortcut()+'</div>';
}
function ringStatus() {
  const ring=state.ringTest;
  if(!ring.linked) return 'Open Telltail in the Ring Appstore to connect your account.';
  if(!state.cameras.length) return 'No compatible camera is shared.';
  if(!state.selectedCamera) return 'Select your Ring camera.';
  if(state.analysis?.cameraIssue==='cameraOffline') return 'Ring reports the camera is offline.';
  if(state.analysis?.cameraIssue) return 'Telltail couldn’t reach the camera.';
  if(!ring.lastMotion) return 'Waiting for motion during a meal window.';
  return 'Last motion during a meal window · '+(dateOf(ring.lastMotion)===state.today?'Today':'Yesterday')+
    ' at '+clock(ring.lastMotion)+'.';
}
function linkReview(link) {
  if(link.expired) return modal('Connection expired','<p>Start again from Ring to link this account.</p>'+
    button('cancelRing','Dismiss','secondary wide'));
  modal('Connect Ring?','<p>Connect the Ring account <b>'+safe(link.ringEmail)+'</b> to the Telltail diary for <b>'+
    safe(link.googleEmail)+'</b>?</p><p>Only continue if you started this request.</p>'+
    '<p>Choose a Ring camera after connecting. Telltail will track its motion during meal windows. Sending video and audio to OpenAI requires a separate step in Meal watch.</p>'+
    button('confirmRing:'+link.challenge,'Connect Ring','primary wide')+button('cancelRing','Cancel','secondary wide'));
}
async function ringAction(action,challenge) {
  if(state?.access!=='owner') return;
  pending=true;
  const id=turn;
  try {
    const result=await (action==='confirmRing'?api.confirmRing(challenge):action==='cancelRing'?api.cancelRing():api.refreshRing());
    if(id!==turn) return;
    const diary=await api.read();
    if(id!==turn) return;
    state=diary;
    sheet.close();
    section='settings';
    draw();
    if(action==='confirmRing') modal('Ring connected','<p>'+safe(result.ringEmail)+' is connected to the diary for '+
      safe(result.googleEmail)+'. '+(result.retryDiscovery?'Camera discovery failed. Refresh the shared cameras to retry.':
      'Choose a camera for meal monitoring.')+'</p>'+button('camera','Choose Ring camera','primary wide'));
    if(action==='refreshRing') cameraPicker();
    broadcast?.postMessage('update');
  } finally {pending=false}
}
function cameraPicker() {
  if(isMember()) {
    return modal('Ring camera','<p class="selected-camera">'+icon('video')+
      '<span>'+safe(selectedCameraName() || 'No camera selected.')+'</span></p>');
  }
  const ring=state.ringTest;
  const manageLabel='Manage access in Ring '+icon('arrow-up-right',16);
  const manage=ring?.linked?'<p><a class="text-btn" href="https://account.ring.com/account/integrations" target="_blank" rel="noopener noreferrer">'+manageLabel+'</a></p>'+
    button('refreshRing','Refresh shared cameras','secondary wide'):'';
  if(ring && !state.cameras.length) return modal('Ring camera','<p>'+safe(ringStatus())+'</p>'+manage);
  if (!state.cameras.length) return modal('Ring camera','<p>No Ring account is linked to this diary.</p>');
  const options = state.cameras.map(c=>'<label class="camera"><input type="radio" name="device" value="'+safe(c.id)+'" '+
    (c.id===state.selectedCamera?'checked':'')+'>'+icon('video')+safe(c.name)+'</label>').join('');
  modal('Ring camera','<p>'+(ring?safe(ringStatus())+' '+analysisLabel()+'.':
    'These are sample cameras. Choose one camera for meal monitoring. Events from other cameras are ignored.')+'</p>'+
    '<form data-form="camera">'+options+'<label class="camera"><input type="radio" name="device" value="" '+
    (state.selectedCamera?'':'checked')+'>'+icon('cloud-off')+'None</label>'+submit('Save selection')+'</form>'+manage);
}
const usd=amount=>'$'+(amount/1e6).toFixed(2);
const defaultBurst=12;
const limitLabel=kind=>kind==='burst'?'4-hour limit reached':kind==='daily'?'Daily limit reached':'Spending limit reached';
function spendingWarnings(a,hidden=new Set()) {
  if(!a || a.blocked==='budget') return [];
  const messages=[];
  if(a.weekWarning && !hidden.has('week')) messages.push('7-day spending warning · $'+(a.limits?.weekWarnUSD??12));
  if(a.warning && !hidden.has('month')) messages.push('30-day spending warning · $'+(a.limits?.warnUSD??50));
  return messages;
}
function analysisLabel() {
  const a=state.analysis;
  if(a?.reason || a?.needsReview) return 'Meal watch paused for review';
  if(a?.blocked) return 'Meal watch limit reached';
  if(a?.paused) return 'Meal watch paused';
  return (a?.mode??state.monitoring)==='auto'?'Meal watch on':'Meal watch off';
}
const canStart=a=>a.mode==='off' && a.ready && !a.busy && !a.blocked;
function watchSettings() {
  const a=state.analysis;
  if(!inHousehold() || !a) return '';
  const spending=spendingWarnings(a);
  const usage=a.blocked==='budget'?'30-day cutoff reached':a.blocked==='burst'?'4-hour limit reached':
    spending.length>1?'7-day and 30-day spending warnings':
    spending[0]??'Astra · Usage and limits';
  const aiSettings=setting('analysis','notebook-pen','AI settings',usage);
  if(isMember()) return aiSettings;
  const on=a.mode==='auto';
  const hint=!a.ready?'Choose Tuanz Cam first':a.blocked?'Limit reached · See AI settings':
    !on && a.busy?'Finishing the current check':a.reason || a.needsReview?'Paused · Review AI settings':
    'Sends video and audio to OpenAI';
  const toggle=button(on?'mode:off':'mode:auto','<span aria-hidden="true"></span>','watch-switch',
    'role="switch" aria-label="Meal watch" aria-describedby="watch-hint" aria-checked="'+on+'" '+
    (!on && !canStart(a)?'disabled':''));
  return '<div class="setting watch-row">'+icon('clock-3',23)+'<span><b>Meal watch</b>'+
    '<small id="watch-hint">'+hint+'</small></span>'+toggle+'</div>'+aiSettings;
}
function usageSummary(a) {
  const row=(period,attempts,amount)=>'<tr><th scope="row">'+period+'</th><td>'+safe(attempts)+'</td><td>'+safe(amount)+'</td></tr>';
  const amount=value=>value==null?'—':usd(value);
  return '<div class="analysis-summary"><div class="analysis-model"><b>GPT-6.3 Astra</b><small>'+analysisLabel()+'</small></div>'+
    '<table class="usage"><thead><tr><th>Period</th><th>Attempts</th><th>Est. cost</th></tr></thead><tbody>'+
    row('Last 4 hours',(a.burstAttempts??'—')+' / '+(a.limits?.burst??defaultBurst),amount(a.burstUsed))+
    row('Today',a.attempts+' / '+(a.limits?.daily??15),amount(a.todayUsed))+
    row('Last 7 days',a.weekAttempts??'—',amount(a.weekUsed))+
    row('Last 30 days',a.monthAttempts??'—',amount(a.used)+' / $'+(a.limits?.cutoffUSD??80))+
    '</tbody></table></div>';
}
function limitEditor(limits) {
  if(!limits) return '';
  const values={burst:defaultBurst,...limits};
  const field=(name,title,min,max)=>'<label class="limit-field"><span>'+title+'</span>'+
    '<input name="'+name+'" type="number" inputmode="numeric" min="'+min+'" max="'+max+
    '" step="1" required value="'+safe(values[name])+'"'+
    (name.endsWith('USD')?' aria-describedby="limit-error"':'')+'></label>';
  return '<form data-form="limits" aria-labelledby="limits-title">'+settingsFields(
    '<h3 id="limits-title">'+(isMember()?'Usage limits':'Edit limits')+'</h3>'+
    field('burst','Attempts per 4 hours',1,60)+
    field('daily','Attempts per day',1,60)+field('weekWarnUSD','7-day warning ($)',1,79)+
    field('warnUSD','30-day warning ($)',1,79)+field('cutoffUSD','30-day cutoff ($)',2,80)+
    '<small role="alert" id="limit-error"></small>'+
    '<small>Each attempt counts for 4 hours. The daily count resets at midnight Pacific. Warnings don’t pause Meal watch.'+
      (isMember()?' Only the owner can change these limits.':'')+'</small>'+
    (isMember()?'':submit('Save limits')))+'</form>';
}
function limitNotice(a) {
  if(a.blocked==='budget') return 'Less than $1 remains in the rolling 30-day budget.';
  if(a.blocked==='daily') return 'The daily limit resets at midnight Pacific.';
  if(a.blocked!=='burst') return '';
  if(state.access!=='owner' || !a.burstNextAt) return '4-hour limit reached.';
  const next=Math.ceil(a.burstNextAt/1000)*1000;
  const day=dateOf(next)===state.today?'':' tomorrow';
  return '4-hour limit reached. The next attempt becomes available'+day+' at '+clock(next,true)+'.';
}
function analysisPanel() {
  const a=state.analysis;
  if(!inHousehold() || !a) return;
  const rule=state.headDownRule;
  const reasons={
    camera:'Check Ring access and the selected camera.',
    privacy:'The camera has privacy zones or their status could not be verified. No upload was authorized.',
    credentials:'OpenAI authorization failed. Check the AWS workload identity and its OpenAI project permissions.',
    authTimeout:'OpenAI sign-in timed out. You can resume Meal watch when the service is available.',
    authUnavailable:'Sign-in was temporarily unavailable. Try resuming in a few minutes.',
    rateLimit:'OpenAI temporarily limited requests. Wait before resuming.',
    overloaded:'OpenAI was temporarily overloaded. Try resuming in a few minutes.',
    quota:'Check API credits and rate limits before trying again.',
    uncertain:'A request may have been charged. The estimate keeps $1 per unconfirmed request. Check API usage.',
    cleanup:'Temporary file deletion is unconfirmed. Check OpenAI files and usage.',
    overspend:'The last request cost more than its $1 reservation. Review pricing and usage.',
    interrupted:'Meal watch was interrupted. Review Ring and API usage before trying again.',
    diaryFull:'The daily diary reached its storage limit. Saved entries are intact. Resume Meal watch on a new day.'
  };
  const last=state.access==='owner' && a.last;
  const checks=checkRecords();
  const failed=last?.status==='failed' || last?.complete===false;
  const event=Object.hasOwn(eventLabels,last?.eventType)?eventLabels[last.eventType]:null;
  const result=last && dateOf(last.at)===state.day ?
    '<small class="last-result">Last result · '+pretty(state.day,'short')+' at '+clock(last.at)+'<br>'+
      (failed?'<b>'+(skipped(last)?'Skipped':'Failed')+'</b> · '+checkReason(last.code):
        safe(last.count)+(last.count===1?' cat visit':' cat visits')+(event?' · '+event:''))+
      ' · '+(last.cost===null?'Cost unknown':usd(last.cost))+
      (last.retryHold?' · Includes a $1 hold for the first request':'')+'</small>':'';
  const attention=[isMember()?(a.needsReview?'The owner can review the pause.':''):reasons[a.reason],
    limitNotice(a)].filter(Boolean).join(' ');
  modal('AI settings',usageSummary(a)+
    spendingWarnings(a).map(message=>'<p role="alert">'+safe(message)+'</p>').join('')+
    (attention?'<p role="alert">'+attention+'</p>':'')+
    (!a.ready && !isMember()?'<p>Choose Tuanz Cam under Settings → Ring camera first.</p>':'')+
    (a.busy?'<p>A recording is in progress. Pausing stops new requests. A request already sent may still be charged.</p>':'')+
    limitEditor(a.limits)+
    result+
    checkHistory('Failed checks',checks.filter(f=>!skipped(f)))+
    checkHistory('Skipped checks',checks.filter(skipped))+
    '<details class="analysis-info"><summary>What counts as eating?</summary>'+
    '<p>During a meal window, a visit to the PETKIT tray counts if she takes bites or licks of dry food in at least two different seconds.</p>'+
    (rule?'<p>It also counts if she spends at least <b>'+safe(rule.seconds)+' seconds</b> total with her head down in the tray within any <b>'+
      safe(rule.windowSeconds)+' seconds</b> of one visit. She can look up between dips. Pauses and drinking don’t count.</p>':'')+
    '</details>'+
    '<details class="analysis-info"><summary>Costs and privacy</summary>'+
    '<p>Telltail reserves $1 per model request. Estimates include outstanding reservations. Actual OpenAI charges may differ.</p>'+
    '<p>One retry is allowed for a temporary sign-in failure or an explicit rate or capacity rejection. Each model request counts toward the 4-hour, daily and spending limits.</p>'+
    '<p>'+(a.ready && selectedCameraName()?'<b>'+safe(selectedCameraName())+'</b> · ':'')+
    (state.meals.length?new Intl.ListFormat('en-US').format(state.meals.map(windowLabel)):'No monitoring windows on this date')+
    '<small>'+safe(state.timeZone)+'</small></p>'+
    '<p>Only new motion during monitoring can send up to 150 seconds of video and audio to OpenAI. Longer recordings fail before upload. Audio can include conversations. Telltail requests deletion and keeps a text diary.</p>'+
    '<p>Everyone can read cat visits and manage their own notifications. Only the owner can change household settings.'+
    (isMember()?'':' Only you see Other events.')+'</p></details>');
}
async function changeAnalysis({mode,limits}) {
  const a=state?.analysis;
  if(pending || !a || state.access!=='owner') return;
  if(limits && !a.limits) return;
  if(!limits && !(mode==='auto' && canStart(a) || mode==='off' && a.mode==='auto')) return;
  pending=true;
  const id=turn,day=state.day;
  try {
    if(limits) await api.limits(limits,a.version,state.revision);
    else await api.analysis(mode,a.version,state.revision);
    if(id!==turn) return;
    const result=await api.read(day);
    if(id!==turn) return;
    state=result;
    sheet.close();
    draw();
    notify(limits?'Limits saved':analysisLabel());
    broadcast?.postMessage('update');
  } finally {pending=false}
}
const revision='__TELLTAIL_BUILD__';
let releasedAt, checkingBuild=false, updateReady=false;
function showBuild() {
  const el=document.getElementById('build-info');
  if(el) el.textContent='Build '+revision.slice(0,8)+(releasedAt?' · Deployed '+new Date(releasedAt).toLocaleString():'');
}
function applyUpdate() {
  if(!updateReady || document.hidden || pending || sheet.open) return;
  updateReady=false;
  location.reload();
}
async function checkBuild() {
  if(document.hidden || checkingBuild || !/^[a-f0-9]{12}$/.test(revision)) return;
  checkingBuild=true;
  try {
    const result=await fetch('/version.json',{cache:'no-store',credentials:'omit',redirect:'error'});
    if(!result.ok) return;
    const info=await result.json();
    if(!/^[a-f0-9]{12}$/.test(info.revision)) return;
    updateReady=info.revision!==revision;
    if(updateReady) applyUpdate();
    else { releasedAt=info.releasedAt; showBuild(); }
  } catch { /* An offline resume can continue using the current shell. */ }
  finally { checkingBuild=false; }
}
function settings() {
  return '<section class="panel settings"'+(isMember()?' data-readonly':'')+'>'+
    setting('preferences','sliders-horizontal','Meal plan',
      'Monitor\u00a0'+shortPeriod(state.schedule.monitoring)+' · Grace\u00a0'+shortPeriod(state.schedule.grace))+
    (inHousehold()?setting('notifications','bell','Notifications','Meals and camera'):'')+
    cameraSetting()+
    watchSettings()+
    (inHousehold()?setting('household','user-round','Household',isMember()?'Shared with you':'Manage diary access'):'')+
    setting('about','music','About Telltail','Theme song and lyrics')+
    setting('logout','log-out',state.demo?'Leave sample diary':'Sign out','Clear this session on this device')+'</section>'+
    (localOnly?'':'<p class="build-info" id="build-info"></p>');
}
function pushSupport() {
  const ios=/iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform==='MacIntel' && navigator.maxTouchPoints>1);
  if(ios && !navigator.standalone && !window.matchMedia('(display-mode: standalone)').matches)
    return 'Open Telltail from your Home Screen to enable notifications.';
  if(!window.Notification || !window.PushManager || !navigator.serviceWorker)
    return 'This browser doesn’t support notifications.';
  if(window.Notification.permission==='denied')
    return 'Allow notifications for Telltail in your device settings.';
}
function notificationSwitch(action,label,hint,on,disabled=false) {
  const toggle=button(action+':'+(on?'off':'on'),'<span aria-hidden="true"></span>','watch-switch',
    'role="switch" aria-label="'+label+'" aria-describedby="'+action+'-hint" aria-checked="'+on+'" '+
    (disabled?'disabled':''));
  return '<div class="setting missed-row"><span><b>'+label+'</b>'+
    '<small id="'+action+'-hint">'+safe(hint)+'</small></span>'+toggle+'</div>';
}
async function localSubscription() {
  if(pushSupport()) return;
  if(window.Notification.permission!=='granted') return null;
  try {
    const reg=await navigator.serviceWorker.getRegistration();
    return await reg?.pushManager.getSubscription()??null;
  } catch {
    // A temporary browser error shouldn't prevent disabling a saved device.
    return;
  }
}
// Renew a cookie or recover it from an existing opt-in. This path must never
// ask for permission, subscribe, or turn a removed registration back on.
let syncingDevice;
async function checkDevice() {
  if(!inHousehold()) return {};
  const id=turn;
  const sub=await localSubscription();
  if(id!==turn || !sub?.toJSON) return {missing:sub===null};
  try {
    const prefs=await api.notifications({action:'sync',subscription:sub.toJSON()});
    if(prefs.disconnect && id===turn) await sub.unsubscribe().catch(()=>{});
    return id===turn?{prefs}:{};
  } catch(e) {
    // A browser with an unsupported subscription can still manage other devices.
    if(e.status===422) return {missing:true};
    throw e;
  }
}
function syncDevice() {
  return syncingDevice??=checkDevice().finally(()=>{syncingDevice=undefined});
}
function notificationPanel(prefs,needsSetup=false) {
  const {registered,missedMeals,cameraConnection,householdAlerts}=prefs;
  const on=registered && !needsSetup;
  const meals=on && Boolean(missedMeals),camera=on && Boolean(cameraConnection);
  const unavailable=pushSupport();
  const paused=householdAlerts===false || prefs.paused;
  const household=isMember()?'':notificationSwitch('householdAlerts','Household alerts',
    'Send automatic alerts to everyone who opts in.',householdAlerts);
  const personal=notificationSwitch('missed','Missed meals',
    'Alert me on this device if no eating is detected by the deadline.',meals,!meals && unavailable)+
    notificationSwitch('cameraConnection','Camera connection',
      'Alert me if the camera is offline or unreachable for 5 minutes, and when access returns.',camera,!camera && unavailable);
  const restore=cameraConnection && missedMeals?'either alert':cameraConnection?'Camera connection':'Missed meals';
  const status=unavailable || (needsSetup?'Turn on '+restore+' again to reconnect this device.':
    paused?'Automatic alerts are paused for the household.':
    on && state.monitoring!=='auto'?(isMember()?'Meal watch is paused.':'Meal watch is paused. You can still test this device.'):
    !on && !isMember()?'Turn on an alert to send a test.':'');
  const test=isMember()?'':button('testNotification',icon('bell',18)+'<span>Send test notification</span>','secondary wide test-notification',
    'aria-describedby="test-result" '+(!on || unavailable?'disabled':''));
  const manage=prefs.deviceCount?button('manageDevices','Manage devices<span>'+prefs.deviceCount+'</span>'+
    icon('chevron-right',17),'manage-devices'):'';
  modal('Notifications','<div class="notification-choices">'+household+personal+'</div>'+
    (test || status?'<div>'+test+'<small id="notification-hint">'+safe(status)+'</small>'+
      (test?'<small role="status" id="test-result"></small>':'')+'</div>':'')+manage);
}
async function openNotifications() {
  if(!inHousehold() || pending) return;
  const id=turn;
  pending=true;
  try {
    const {prefs:verified,missing}=await syncDevice();
    const prefs=verified??await api.notifications();
    if(id===turn) notificationPanel(prefs,prefs.needsSetup || (prefs.registered && missing));
  } finally {pending=false}
}
async function manageDevices(removeId) {
  if(!inHousehold() || pending || !sheet.open) return;
  const id=turn;
  pending=true;
  try {
    let result,message='';
    try {
      result=await api.notifications(removeId?{action:'remove',id:removeId}:{action:'devices'});
      if(result.removedCurrent && id===turn) await dropSubscription();
      if(removeId) message='Device removed.';
    } catch(e) {
      if(!removeId || e.status!==409) throw e;
      // A different tab may have already removed or reconnected this device.
      result=await api.notifications({action:'devices'});
      message=e.message;
    }
    if(id!==turn || !sheet.open) return;
    const {devices,limit}=result;
    const rows=devices.map(d=>{
      const label=safe(d.label),instant=new Date(d.addedAt);
      const date=instant.toLocaleDateString('en-US',{
        month:'short',day:'numeric',year:'numeric',timeZone:state.timeZone});
      const added='<span>Added </span>'+date+' <time datetime="'+instant.toISOString()+'">· '+clock(d.addedAt)+'</time>';
      const topics=[d.missedMeals!==false && 'Missed meals',d.cameraConnection && 'Camera connection'].filter(Boolean);
      const name=d.current?'this device':label+' added '+date+' at '+clock(d.addedAt);
      return '<li><span><b>'+label+'</b>'+(d.current?'<em>This device</em>':'')+
        '<small>'+added+'</small><small>'+topics.join(' · ')+'</small></span>'+
        button('reviewDevice:'+safe(d.id),'Remove','text-btn','aria-label="Remove '+name+'"')+'</li>';
    }).join('');
    modal('Manage devices',(message?'<span role="status">'+safe(message)+'</span>':'')+
      (rows?'<div><div class="plan-head"><b>Alert devices</b><span>'+devices.length+' of '+limit+'</span></div>'+
        '<ul class="push-devices">'+rows+'</ul></div>':'<p>No devices are set up for alerts.</p>')+
      button('notifications',icon('chevron-left',16)+'Notifications','secondary wide'));
  } finally {pending=false}
}
function reviewDevice(id,trigger) {
  if(!inHousehold() || !trigger || !sheet.open) return;
  const row=trigger.closest('li');
  const current=Boolean(row.querySelector('em')),label=safe(row.querySelector('b').textContent);
  modal('Remove device?','<div><b>'+label+(current?' · This device':'')+'</b>'+
    '<small>'+safe(row.querySelector('small').textContent)+'</small></div>'+
    '<p>All alerts will stop on '+(current?'this device':'the selected device')+'. This won’t sign you out.</p>'+
    button('removeDevice:'+safe(id),'Remove device','primary wide')+
    button('manageDevices','Cancel','secondary wide'));
}
// Older workers treat unfamiliar payloads as missed meals. Keep the same
// scope but require a compatible worker before enrolling in camera alerts.
const workerPath='/sw.js?push=camera-v2';
const registerWorker=()=>navigator.serviceWorker.register(workerPath,{scope:'/',updateViaCache:'none'});
const handlesPush=worker=>worker?.scriptURL===location.origin+workerPath;
const pushReady=reg=>reg?.active?.state==='activated' && handlesPush(reg.active);
async function pushRegistration() {
  let timer,worker,check;
  const timeout=new Promise(resolve=>{timer=setTimeout(resolve,8000)});
  try {
    const registration=navigator.serviceWorker.getRegistration().then(reg=>
      [reg?.active,reg?.waiting,reg?.installing].some(handlesPush)?reg:registerWorker());
    const reg=await Promise.race([registration,timeout]);
    if(!reg || pushReady(reg)) return reg;
    // serviceWorker.ready can resolve while the old script is still active.
    worker=[reg.installing,reg.waiting,reg.active].find(handlesPush);
    if(!worker) return;
    const activated=new Promise(resolve=>{
      check=()=>{
        if(pushReady(reg)) resolve(reg);
        else if(worker.state==='redundant') resolve();
      };
      worker.addEventListener('statechange',check);
      check();
    });
    return await Promise.race([activated,timeout]);
  } catch {return}
  finally {
    clearTimeout(timer);
    if(check) worker.removeEventListener('statechange',check);
  }
}
async function testNotification() {
  const send=sheet.querySelector('[data-action="testNotification"]');
  if(state?.access!=='owner' || pending || !sheet.open || !send || send.disabled) return;
  const id=turn, label=send.querySelector('span'),feedback=sheet.querySelector('#test-result');
  const current=()=>id===turn && sheet.open && send.isConnected;
  pending=true;
  send.disabled=true;
  label.textContent='Preparing…';
  feedback.textContent='';
  const error=sheet.querySelector('#error');
  error.textContent='';
  try {
    const support=pushSupport();
    if(support) {error.textContent=support;return}
    const reg=await pushRegistration();
    if(!current()) return;
    let subscription;
    try {subscription=await reg?.pushManager.getSubscription()}
    catch {
      if(current()) error.textContent='No test was sent. Telltail couldn’t check this device’s subscription. Try again.';
      return;
    }
    if(!current()) return;
    if(!pushReady(reg)) {
      error.textContent='No test was sent. Telltail couldn’t update notifications. Check your connection and try again.';
      return;
    }
    if(window.Notification.permission!=='granted' || !subscription) {
      const prefs=await api.notifications();
      if(current()) notificationPanel(prefs,true);
      return;
    }
    label.textContent='Sending…';
    const {outcome}=await api.notifications({action:'test'});
    if(!current()) return;
    if(outcome==='accepted') feedback.textContent='Test sent. Look for “Telltail test” on this device.';
    else if(outcome==='expired') {
      // Don't reuse a retired endpoint when this person reconnects.
      try {await subscription.unsubscribe()} catch { /* already retired by the push service */ }
      const prefs=await api.notifications();
      if(!current()) return;
      notificationPanel(prefs);
      sheet.querySelector('#error').textContent='This device’s subscription expired. Turn on an alert again.';
    } else if(outcome==='authorization') error.textContent='The push service rejected Telltail’s sign-in.';
    else if(outcome==='rejected') error.textContent='The push service rejected this test. Try again later.';
    else error.textContent='Couldn’t confirm the test. Check your notifications before trying again.';
  } catch(e) {
    if(!current()) return;
    if(e.status===401) return boot();
    if(e.status===410) {
      const prefs=await api.notifications().catch(()=>null);
      if(!current()) return;
      if(prefs) notificationPanel(prefs);
      else {error.textContent='Couldn’t refresh your settings. Reopen Notifications and try again.';return}
    }
    sheet.querySelector('#error').textContent=e.status?e.message:'Couldn’t confirm the test. Check your notifications before trying again.';
  } finally {
    pending=false;
    label.textContent='Send test notification';
    send.disabled=false;
  }
}
async function dropSubscription() {
  try {
    const reg=await navigator.serviceWorker?.getRegistration();
    const sub=await reg?.pushManager?.getSubscription();
    await sub?.unsubscribe();
  } catch { /* The server already removed this device. */ }
}
async function changeNotifications(kind,on) {
  if(!inHousehold() || pending || !sheet.open || (kind==='householdAlerts' && isMember())) return;
  const topic=kind==='missed'?'missedMeals':kind;
  const connecting=kind!=='householdAlerts' && on;
  if(connecting && pushSupport()) return;
  const id=turn;
  pending=true;
  const toggle=sheet.querySelector('[data-action="'+kind+':'+(on?'on':'off')+'"]');
  toggle?.setAttribute('aria-busy','true');
  try {
    let prefs;
    if(kind==='householdAlerts') {
      prefs=await api.notifications({action:'household',enabled:on});
    } else if(connecting) {
      // Request permission in the user's tap handler, before any network I/O.
      const allowed=window.Notification.permission==='granted'?'granted':await window.Notification.requestPermission();
      if(id!==turn || !sheet.open) return;
      if(allowed!=='granted') {
        const current=await api.notifications();
        if(id===turn && sheet.open) notificationPanel(current,current.registered);
        return;
      }
      const registration=topic==='cameraConnection'?await pushRegistration():await navigator.serviceWorker.getRegistration();
      if(!registration?.active || (topic==='cameraConnection' && !pushReady(registration))) throw Error();
      if(id!==turn || !sheet.open) return;
      const {publicKey}=await api.notifications({action:'prepare'});
      if(id!==turn || !sheet.open) return;
      const key=Uint8Array.from(atob(publicKey.replaceAll('-','+').replaceAll('_','/')+'='),c=>c.charCodeAt(0));
      const manager=registration.pushManager;
      let sub=await manager.getSubscription();
      if(sub) {
        const old=new Uint8Array(sub.options?.applicationServerKey??[]);
        if(old.length!==key.length || old.some((b,i)=>b!==key[i])) {await sub.unsubscribe();sub=null}
      }
      if(id!==turn || !sheet.open) return;
      const created=!sub;
      sub??=await manager.subscribe({userVisibleOnly:true,applicationServerKey:key});
      if(id!==turn || !sheet.open) return;
      try {
        prefs=await api.notifications({action:'enable',topic,publicKey,subscription:sub.toJSON()});
      } catch(e) {
        // Roll back a newly created subscription only on a definitive rejection.
        if(created && [409,422].includes(e.status)) await sub.unsubscribe().catch(()=>{});
        throw e;
      }
    } else {
      prefs=await api.notifications({action:'disable',topic});
      if(!prefs.registered) await dropSubscription();
    }
    const needsSetup=kind==='householdAlerts' && prefs.registered && await localSubscription()===null;
    if(id===turn && sheet.open) {
      notificationPanel(prefs,needsSetup);
      const label=kind==='householdAlerts'?'Household alerts':kind==='missed'?'Missed meals':'Camera connection';
      sheet.querySelector('[role="switch"][aria-label="'+label+'"]')?.focus();
    }
  } catch(e) {
    if(id!==turn) return;
    if(e.status===401) return boot();
    const text=(connecting && pushSupport()) || (e.status?e.message:'Couldn’t update notifications. Reopen Notifications and try again.');
    if(sheet.open) document.querySelector('#error').textContent=text;
    else notify(text);
  } finally {toggle?.removeAttribute('aria-busy');pending=false}
}
function draw(interactive=true) {
  resetPull();
  app.innerHTML=top()+'<main class="content" aria-label="'+tabs[section][0]+'">'+({overview,diary:journal,settings}[section]())+'</main>';
  // Rebuilding the header on navigation should not restart the tail flick.
  if(document.timeline) app.querySelector('.tail').style.setProperty('--phase',-document.timeline.currentTime+'ms');
  if(section==='overview') layoutVisits();
  if(section==='settings') showBuild();
  if (interactive) lockLater();
}
function modal(title,body) {
  resetPull();
  sheet.innerHTML='<div class="sheet-inner"'+(isMember()?' data-readonly':'')+'><div class="sheet-head"><h2 id="sheetTitle">'+safe(title)+'</h2>'+
    square('close','x','Close')+'</div>'+body+'<p id="error" role="alert"></p></div>';
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop=0;
}
const input = (title,name,type,value,attrs='') => '<label>'+title+'<input name="'+name+'" type="'+type+
  '" value="'+safe(value)+'" required '+attrs+'></label>';
const dayInput = day => input('Date','day','date',day,'min="2000-01-01" max="'+state.today+'"');
const submit = text => '<button type="submit" class="primary wide">'+text+'</button>';
async function household(command) {
  if(!inHousehold() || (isMember() && command!==undefined) || pending) return;
  const id=turn;
  pending=true;
  try {
    let result,status='';
    try {
      result=await api.household(command);
      if(command) status=command.action==='share'?'Diary shared':'Access removed';
    } catch(e) {
      if(id!==turn || (command && !sheet.open)) return;
      if(!command || e.status!==409) throw e;
      // Refresh stale membership without resubmitting an invitation or removal.
      result=await api.household();
      status=e.message;
    }
    if(id!==turn || (command && !sheet.open)) return;
    if(isMember()) return modal('Household',
      '<p>You can read cat visits, view household settings and manage your own notifications.</p>'+
      '<p class="shared-address">Shared with <b>'+safe(result.member.email)+'</b></p>');
    const {members,limit}=result;
    const count=members.length+1;
    const people='<div><div class="plan-head"><b>People</b><span>'+count+' of '+limit+'</span></div>'+
      '<ul class="household-people"><li><b>You</b><small>Owner</small></li>'+
      members.map(({email,id})=>'<li><span class="shared-address">'+safe(email)+'</span>'+
        button('stopSharing:'+safe(id),'Stop sharing','text-btn','aria-label="Stop sharing with '+safe(email)+'"')+
        '</li>').join('')+'</ul></div>';
    const prompt=count>=limit?'<p>This household is full. Remove someone to share with another person.</p>':
      '<form data-form="share">'+input('Their Gmail address','email','email','',
        'maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false"')+
      '<small>Use their primary Gmail address exactly as it appears at sign-in. No invitation email is sent.</small>'+
      submit('Review access')+'</form>';
    modal('Household',(status?'<b role="status">'+safe(status)+'</b>':'')+
      '<p>Members can read cat visits, see the meal plan, selected camera, AI usage and limits, and manage their own notifications. Other events stay private.</p>'+
      people+prompt);
  } finally {pending=false}
}
function reviewSharing({email,id}) {
  if(state?.access!=='owner') return;
  modal(id?'Stop sharing?':'Share this diary?',
    '<p><b>'+safe(email)+'</b> '+(id?'will lose access and stop receiving alerts on all devices. The diary and Ring connection will stay in place.':
      'will be able to read cat visits, receive meal alerts and see the meal plan, selected camera, AI usage and limits. Other events stay private. You can remove access here anytime.')+'</p>'+
    '<form data-form="household"><input type="hidden" name="'+(id?'id':'email')+'" value="'+safe(id||email)+'">'+
    submit(id?'Remove access':'Share diary')+'</form>'+button('household','Cancel','secondary wide'));
}
const periodField=(name,title,hint,value)=>'<label class="period"><span>'+title+
  '<small id="'+name+'Hint">'+hint+'</small></span><span class="minute-field">'+
  '<input type="number" name="'+name+'" aria-label="'+title+'" aria-describedby="'+name+'Hint" '+
  'min="1" max="1440" step="1" inputmode="numeric" required value="'+safe(value)+'"><span>min</span></span></label>';

function mealPicker(name,index) {
  // Preserve an older custom label until the user picks a replacement.
  const previous=mealArt.has(name)?'':'<option hidden selected value="'+safe(name)+'">'+safe(name)+'</option>';
  return '<select name="mealName" aria-label="Meal type '+(index+1)+'" required>'+previous+
    mealChoices.map(choice=>'<option'+(choice===name?' selected':'')+'>'+choice+'</option>').join('')+'</select>';
}
function mealInputs(meals) {
  return meals.map(({id,name,start},i)=>'<li class="meal-edit">'+
    '<span class="meal-index" aria-hidden="true">'+(i+1)+'</span>'+
    '<input type="hidden" name="mealId" value="'+safe(id??'')+'">'+
    mealPicker(name,i)+
    '<input name="mealTime" aria-label="Meal time '+(i+1)+'" type="time" required value="'+(Number.isInteger(start)?inputTime(start):'')+'">'+
    (isMember()?'':button('removeMeal:'+i,icon('x',18),'remove-meal','aria-label="Remove meal '+(i+1)+'"'+(meals.length===1?' disabled':'')))+
    '</li>').join('');
}
function scheduleFrom(form) {
  const data=new FormData(form);
  const ids=data.getAll('mealId'),times=data.getAll('mealTime');
  const meals=data.getAll('mealName').map((name,i)=>({
    ...(ids[i]?{id:ids[i]}:{}),name,start:minutes(times[i])
  }));
  return {meals,monitoring:Number(data.get('monitoring')),grace:Number(data.get('grace'))};
}
function editMeals(removeIndex) {
  if(isMember()) return;
  const form=sheet.querySelector('form');
  const {meals}=scheduleFrom(form);
  const adding=removeIndex===undefined;
  if(adding) {
    const name=mealChoices.find(choice=>!meals.some(m=>m.name===choice))??'Snack';
    meals.push({name});
  } else if(meals.length>1) meals.splice(removeIndex,1);
  else return;
  form.querySelector('.meal-times').innerHTML=mealInputs(meals);
  schedulePreview(form);
  if(adding) form.querySelector('.meal-edit:last-child select').focus();
  else form.querySelector('.add-meal').focus({preventScroll:true});
}
const timeFormat=new Intl.DateTimeFormat('en-US',{hour:'numeric',minute:'2-digit',timeZone:'UTC'});
const wallClock=n=>timeFormat.format(n*60000);
function planProblem({meals,monitoring,grace}) {
  if(!meals.length || meals.some(m=>!m.name.trim() || !Number.isInteger(m.start))) return 'Choose a meal and a time for each row.';
  if(![monitoring,grace].every(n=>Number.isInteger(n) && n>0 && n<=1440)) return 'Use whole minutes from 1 to 1440 for both periods.';
  for(const [i,meal] of meals.entries()) {
    if(meal.start+Math.max(monitoring,grace)>1440) return 'End monitoring and the grace period for '+meal.name+' by midnight.';
    if(i && meals[i-1].start+monitoring>meal.start)
      return meals[i-1].name+' and '+meal.name+' overlap. Space meals farther apart or shorten monitoring.';
  }
}
function schedulePreview(form,schedule=scheduleFrom(form)) {
  const p=form.querySelector('.schedule-preview');
  const {meals,monitoring:monitor,grace}=schedule;
  // Keep the focused row still while typing. Preview and save in time order.
  meals.sort((a,b)=>a.start-b.start);
  const problem=planProblem(schedule);
  if(!isMember()) form.querySelector('button[type="submit"]').disabled=Boolean(problem);
  if(problem) {
    p.innerHTML='<p class="plan-problem">'+safe(problem)+'</p>';
    return;
  }
  const rows=meals.map(({start,name})=>'<tr><th scope="row">'+safe(name.trim())+'</th>'+
    '<td>'+rangeLabel(wallClock(start),wallClock(start+monitor))+'</td><td>'+wallClock(start+grace)+'</td></tr>');
  p.innerHTML='<table aria-label="Meal plan preview"><thead><tr><th>Meal</th><th>Monitoring</th><th>Deadline</th></tr></thead>'+
    '<tbody>'+rows.join('')+'</tbody></table>'+
    (monitor===grace?'':'<small>'+(monitor>grace?
      'Monitoring continues after the deadline. A later visit can still count toward the meal.':
      'Monitoring ends before the deadline. No extra video is checked while waiting.')+'</small>');
  return schedule;
}
function preferences() {
  const s=state.schedule;
  const member=isMember();
  const plan=state.meals.concat(state.skippedMeals??[]).map(({id,name})=>({id,name,start:s[id]})).sort((a,b)=>a.start-b.start);
  const zones=member?[state.timeZone]:[...new Set([state.timeZone,Intl.DateTimeFormat().resolvedOptions().timeZone,'UTC',...Intl.supportedValuesOf('timeZone')])];
  modal('Meal plan','<form data-form="preferences">'+settingsFields(
    '<label>Home time zone<select name="timeZone">'+zones.map(z=>'<option>'+safe(z)+'</option>').join('')+'</select></label>'+
    '<div class="plan-editor"><div class="plan-head"><b>Meals</b><span>'+(member?'View only':'Sorted by time when saved')+'</span></div>'+
    '<ol class="meal-times">'+mealInputs(plan)+'</ol>'+
    (member?'':button('addMeal',icon('plus',18)+'Add meal','add-meal'))+'</div>'+
    '<div class="periods">'+
    periodField('monitoring','Monitoring period','How long to watch for motion after dispensing.',s.monitoring)+
    periodField('grace','Grace period','How long to wait after dispensing before flagging a missed meal.',s.grace)+'</div>'+
    '<div class="schedule-preview" aria-live="polite"></div>'+
    (member?'':'<small class="schedule-note">Saving updates today’s meals using visits already in the diary. More meals or longer monitoring can increase GPT costs.</small>'+
      submit('Save changes')))+'</form>');
  const form=sheet.querySelector('form');
  // Disabled controls are not included in FormData. Preview the saved values.
  if(member) return schedulePreview(form,{meals:plan,monitoring:s.monitoring,grace:s.grace});
  form.addEventListener('input',()=>schedulePreview(form));
  schedulePreview(form);
}
function mealDetail(id) {
  const m = state.meals.find(item=>item.id===id);
  const related=state.visits.filter(v=>Date.parse(v.start)<Date.parse(m.monitoringEnds) && Date.parse(v.end)>Date.parse(m.opens));
  const {checks,failures,failed}=mealChecks(m);
  const reason=m.ate && related.some(v=>v.activity===m.food)?'':
    m.ate?(m.basis==='headDown'?'She met the head-down eating threshold at the PETKIT tray.':'She ate at the PETKIT tray.'):
    m.cameraGap && m.gap?'Camera access was interrupted. This meal won’t be marked missed.':
    m.gap?(!failed?'Monitoring was incomplete. ':
      failures.length>1?'Some checks failed. ':'A recording check failed. ')+'This meal won’t be marked missed.':
    !m.started?'This meal window hasn’t started yet.':
    !m.monitored?'Telltail doesn’t have a full monitoring history for this meal.':
    m.pending?'A recording is still being checked.':
    'No eating detected during this window.';
  modal(m.name,'<div class="meal-detail"><strong>'+activityLabels[m.food]+'</strong>'+verdict(m)+'</div>'+
    '<p>'+pretty(state.day,'short')+' · Monitoring '+windowLabel(m)+'<br>Missed-meal check at '+clock(m.deadline)+'</p>'+
    (reason?'<p>'+reason+'</p>':'')+
    (checks.length?failureList(checks):'')+
    (related.length?list(related):''));
}
const localOnly=['127.0.0.1','localhost'].includes(location.hostname);
function failure(e) {
  if (e.status===401 || e.status===409) {
    clearView(); reconnect(e.status===401?'Session expired':'Diary updated',e.message);
  } else {
    const text=e.status?e.message:'Couldn’t reach Telltail. Check your connection and try again.';
    if (sheet.open) document.querySelector('#error').textContent=text;
    else notify(text);
  }
}
// Carry only navigation choices through a user-requested reload. Recheck access
// against the new session before restoring the private view.
function reloadPage() {
  if(!state || pending || sheet.open) return;
  resetPull();
  const day=state.day===state.today?null:state.day;
  history.replaceState({refreshView:{section,journalView,filter,day}},'','/');
  window.scrollTo(0,0);
  location.reload();
}
// Only the page moves. Both navigation bars stay anchored to the viewport.
const refreshDistance=80;
let pull;
function resetPull() {
  if(!pull) return;
  pull.spring?.cancel();
  pull.content.style.transform='';
  pull.meter.style.removeProperty('--progress');
  pull.meter.style.removeProperty('--drop');
  pull.meter.classList.remove('ready','visible');
  pull.hint.textContent='';
  pull=null;
}
function releasePull(commit=false) {
  if(!pull || pull.spring) return;
  const current=pull;
  const {content,meter,hint}=current;
  const refresh=commit && current.ready;
  const settle=()=>{
    if(pull!==current) return;
    resetPull();
    if(refresh) reloadPage();
  };
  if(!content.style.transform || !content.animate) return settle();
  hint.textContent=refresh?'Refreshing…':'';
  meter.classList.remove('visible');
  // A reload would interrupt the spring if started on the touchend frame.
  current.spring=content.animate([
    {transform:content.style.transform},{transform:'translate3d(0,0,0)'}
  ],{duration:320,easing:'cubic-bezier(.2,.9,.3,1.2)',fill:'forwards'});
  current.spring.onfinish=settle;
}
document.addEventListener('touchstart',e=>{
  if(pull?.spring) return;
  if(pull) return releasePull();
  if(!state || pending || sheet.open || window.scrollY>0 || e.touches.length!==1 ||
    e.target.closest('nav, dialog, input, select, textarea')) return;
  const {clientX:x,clientY:y}=e.touches[0];
  pull={x,y,hint:app.querySelector('.pull-hint'),meter:app.querySelector('.pull-meter'),
    content:app.querySelector('main.content'),reduced:window.matchMedia('(prefers-reduced-motion: reduce)').matches};
},{passive:true});
document.addEventListener('touchmove',e=>{
  if(!pull || pull.spring) return;
  if(e.touches.length!==1 || window.scrollY>0 || !e.cancelable) return releasePull();
  const {clientX,clientY}=e.touches[0];
  const distance=clientY-pull.y;
  if(distance<=Math.abs(clientX-pull.x)) return releasePull();
  e.preventDefault();
  pull.ready=distance>=refreshDistance;
  const label=pull.ready?'Release to refresh':distance>=12?'Pull to refresh':'';
  if(pull.hint.textContent!==label) pull.hint.textContent=label;
  if(pull.reduced) return;
  // Start close to the finger, then resist more as the pull approaches 160px.
  const drop=160*distance/(200+distance);
  pull.content.style.transform='translate3d(0,'+drop+'px,0)';
  pull.meter.style.setProperty('--drop',drop+'px');
  pull.meter.style.setProperty('--progress',Math.min(1,distance/refreshDistance));
  pull.meter.classList.add('visible');
  pull.meter.classList.toggle('ready',pull.ready);
},{passive:false});
document.addEventListener('touchcancel',()=>releasePull());
document.addEventListener('touchend',()=>releasePull(true));
async function boot() {
  clearView();
  const id=turn;
  try {
    const session=await api.session();
    if(id!==turn) return;
    const failed=location.search.includes('signin=failed');
    const mealDay=location.hash?.match(/^#meal-(20\d\d-\d\d-\d\d)$/)?.[1];
    const view=mealDay?{section:'overview',day:mealDay}:history.state?.refreshView;
    history.replaceState({},'','/');
    if (!session.signedIn) login(session.demo,failed,session.linking);
    else {
      const diary=await api.read(view?.day);
      if(id!==turn) return;
      state=diary;
      if(view && Object.hasOwn(tabs,view.section)) {
        section=view.section;
        if(section==='diary') {
          if(view.journalView==='events' && state.access==='owner' && Array.isArray(state.otherEvents))
            journalView='events';
          if(Object.hasOwn(journalView==='events'?eventFilters:filters,view.filter)) filter=view.filter;
        }
      }
      draw();
      syncDevice().catch(()=>{}); // A push outage must not block the diary.
      if(session.linking && state.access==='owner') linkReview(session.linking);
    }
  } catch {
    if(id===turn) reconnect('You’re offline','Connect to load your private diary.');
  } finally { app.removeAttribute('aria-busy'); }
}
async function read(day,destination=section) {
  const id=++turn, diary=await api.read(day);
  if(id!==turn) return;
  sheet.close();
  state=diary;
  section=destination;
  draw();
}
async function update(command) {
  if (pending || isMember()) return;
  pending=true;
  const id=turn;
  try {
    const result=await api.settings(command.action==='camera'?state.day:null,state.revision,command);
    if (id!==turn) return;
    state=result;
    sheet.close();
    draw();
    notify('Settings saved');
    broadcast?.postMessage('update');
  } finally {pending=false}
}
const broadcast = 'BroadcastChannel' in window ? new BroadcastChannel('telltail-session') : null;
if (broadcast) broadcast.onmessage = () => boot();
async function dismissWarning(id) {
  if(pending || state?.access!=='owner' || section!=='overview' ||
    !Object.values(state.overview?.actions??{}).includes(id)) return;
  const current=turn,day=state.day;
  pending=true;
  try {
    const updated=await api.dismissWarning(day,id);
    if(current!==turn) return;
    state=updated;
    draw();
    notify('Dismissed for the household.');
    broadcast?.postMessage('update');
  } catch(e) {
    if(current!==turn) return;
    if(e.status!==409) throw e;
    await read(day);
    notify(e.message);
  } finally {pending=false}
}
async function act(action,trigger) {
  const [kind,arg]=action.split(':');
  switch(kind) {
    case 'confirmRing':case 'cancelRing':case 'refreshRing':return ringAction(kind,arg);
    case 'retry': return boot();
    case 'reload': return reloadPage();
    case 'demo': await api.demo(); broadcast?.postMessage('login'); return boot();
    case 'close': return sheet.close();
    case 'about': return modal('About Telltail','<theme-player></theme-player>');
    case 'tab': section=arg;journalView='visits';filter='all'; draw(); window.scrollTo(0,0); break;
    case 'journal':
      if(state.access!=='owner' || !Array.isArray(state.otherEvents)) return;
      journalView=arg;filter='all';draw();break;
    case 'filter': filter=arg;draw();break;
    case 'day': return read(arg,'overview');
    case 'today': return read(state.today);
    case 'previous': case 'next': {
      const day=new Date(state.day);
      day.setUTCDate(day.getUTCDate()+(kind==='next'?1:-1));
      return read(day.toISOString().slice(0,10));
    }
    case 'calendar': return modal('Choose a day','<form data-form="calendar">'+dayInput(state.day)+submit('View day')+'</form>'+
      button('today','Go to today','text-btn'));
    case 'dismissWarning':return dismissWarning(arg);
    case 'analysis':return analysisPanel();
    case 'notifications':return openNotifications();
    case 'manageDevices':return manageDevices();
    case 'reviewDevice':return reviewDevice(arg,trigger);
    case 'removeDevice':return manageDevices(arg);
    case 'testNotification':return testNotification();
    case 'householdAlerts':case 'missed':case 'cameraConnection':return changeNotifications(kind,arg==='on');
    case 'mode':return changeAnalysis({mode:arg});
    case 'household':return household();
    case 'stopSharing':
      if(state.access!=='owner' || !trigger) return;
      return reviewSharing({id:arg,email:trigger.closest('li').querySelector('.shared-address').textContent});
    case 'preferences': return preferences();
    case 'addMeal': return editMeals();
    case 'removeMeal': return editMeals(Number(arg));
    case 'meal': return mealDetail(arg);
    case 'camera':return cameraPicker();
    case 'account':return modal('Account & privacy',state.demo?
      '<p>This sample diary is temporary and separate from Google accounts. Use sample information only. Leaving starts a fresh diary next time.</p>'+button('logout','Leave sample diary','primary wide'):
      (isMember()?'<p>You can read cat visits, view household settings and manage your own notifications.</p>':
        '<p>Signed in with Google. Telltail stores your encrypted diary and account settings. Videos are never kept in the diary.</p>')+
      button('logout',icon('log-out',18)+'Sign out','primary wide'));
    case 'logout':
      // Let a concurrent cookie repair finish before revoking this browser.
      await syncingDevice?.catch(()=>{});
      await api.signOut();
      if(inHousehold()) await dropSubscription();
      broadcast?.postMessage('logout');
      return boot();
  }
}
document.addEventListener('click',e=>{
  const button=e.target.closest('[data-action]');
  if (button && !button.matches(':disabled') && !pending) {
    lockLater();
    act(button.dataset.action,button).catch(failure);
  }
});
sheet.addEventListener('click',e=>{if(e.target===sheet) sheet.close()});
sheet.addEventListener('toggle',({target})=>{
  if(target.open && target.matches('details.analysis-info')) target.scrollIntoView({block:'nearest'});
},true);
sheet.addEventListener('close',()=>{ if(!sheet.open) sheet.replaceChildren() });
sheet.addEventListener('input',e=>{
  const form=e.target.form;
  if(form?.dataset.form==='limits') {
    form.querySelector('#limit-error').textContent='';
    form.elements.weekWarnUSD.removeAttribute('aria-invalid');
    form.elements.warnUSD.removeAttribute('aria-invalid');
  }
});
sheet.addEventListener('submit',e=>{
  e.preventDefault();
  if(pending) return;
  const form=e.target, action=form.dataset.form;
  if(isMember() && action!=='calendar') return;
  const data=Object.fromEntries(new FormData(form));
  let command;
  switch(action) {
    case 'limits': {
      const limits={burst:Number(data.burst),daily:Number(data.daily),weekWarnUSD:Number(data.weekWarnUSD),
        warnUSD:Number(data.warnUSD),cutoffUSD:Number(data.cutoffUSD)};
      const invalid=['weekWarnUSD','warnUSD'].find(name=>limits[name]>=limits.cutoffUSD);
      if(invalid) {
        const warning=form.elements[invalid];
        const period=invalid==='weekWarnUSD'?'7-day':'30-day';
        form.querySelector('#limit-error').textContent='Keep the '+period+' warning below the 30-day cutoff.';
        warning.setAttribute('aria-invalid','true');
        warning.focus();
        return;
      }
      return changeAnalysis({limits}).catch(failure);
    }
    case 'share':return reviewSharing({email:data.email.trim().toLowerCase()});
    case 'household':
      return household(data.id?{action:'remove',id:data.id}:{action:'share',email:data.email}).catch(failure);
    case 'camera':command={action,device:data.device||null};break;
    case 'calendar':read(data.day).catch(failure);return;
    case 'preferences': {
      const schedule=schedulePreview(form);
      if(!schedule) return;
      // The existing owner preferences API still requires the stored name.
      command={action,name:state.name,timeZone:data.timeZone,schedule};
      break;
    }
  }
  update(command).catch(failure);
});
// Don't restore private markup from browser back/forward snapshots.
window.addEventListener('pagehide',clearView);
window.addEventListener('pageshow',e=>{if(e.persisted) boot()});
// Recheck an open diary when a meal window or home date changes. Background
// refreshes must never dismiss a form or extend the screen's inactivity timer.
async function refresh(resuming=false) {
  if(document.hidden || !state || pending || pull) return;
  const id=turn, current=state, today=dateOf(Date.now());
  const isDue=current.meals.some(m=>
    m.pending ||
    (!m.started && Date.parse(m.opens)<=Date.now()) ||
    (!m.monitoringEnded && (Date.parse(m.monitoringEnds)<=Date.now() || m.alert)) ||
    (!m.due && Date.parse(m.deadline)<=Date.now()));
  const visibleWarnings=section==='overview' && Object.keys(current.overview?.actions??{}).length>0;
  if(!resuming && !isDue && !visibleWarnings && current.today===today && !current.ringTest?.linked && current.access!=='member') return;
  try {
    if(sheet.open) {
      if(!resuming && current.access!=='member') return;
      const s=await api.session();
      if(id===turn && !s.signedIn) boot();
      return;
    }
    const followToday=current.day===current.today && current.today!==today;
    const diary=await api.read(followToday ? today : current.day);
    if(id!==turn || current!==state || sheet.open || pending || pull) return;
    state=diary;
    draw(false);
    if(resuming) syncDevice().catch(()=>{});
  } catch (e) {
    if(id!==turn || current!==state || pending) return;
    if(e.status===401) return boot();
    clearView();
    reconnect('Unable to refresh','Reconnect to load your private diary.');
  }
}
document.addEventListener('visibilitychange',()=>{
  if(document.hidden) resetPull();
  checkBuild();
  refresh(true);
});
window.addEventListener('pageshow',()=>checkBuild());
sheet.addEventListener('close',applyUpdate);
setInterval(()=>{applyUpdate(); refresh()},30000);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange',()=>{
    navigator.serviceWorker.controller?.postMessage({type:'cache-shell'});
  });
  registerWorker().catch(()=>notify('Offline mode unavailable.'));
  navigator.serviceWorker.addEventListener('message',({data})=>{
    if(pending || sheet.open) return;
    const camera=data?.type==='open-camera';
    if(!camera && (data?.type!=='open-meal' || !/^20\d\d-\d\d-\d\d$/.test(data.day))) return;
    if(state) read(camera?undefined:data.day,'overview').catch(failure);
    else boot();
  });
}
boot();
