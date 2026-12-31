import {api} from './client.js';

const app = document.querySelector('#app');
const sheet = document.querySelector('#sheet');
const toast = document.querySelector('#toast');
const art = '<img class="art" src="/assets/mealtime.webp" width="960" height="640" alt="">';
const photo = '<img class="avatar" src="/assets/portrait.webp" width="324" height="324" alt="">';
const logo = '<span class="logo">'+photo+'<img class="wordmark" src="/assets/wordmark.webp" alt="Telltail"></span>';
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
const meals = {
  breakfast:['Breakfast','sunrise'], lunch:['Lunch','sun']
};
const tabs = {overview:['Overview','house'],diary:['Diary','book-open'],settings:['Settings','settings']};
const showVerdict = m => m.ate || (m.started && m.monitored && !m.gap && !m.pending);
function verdict(m) {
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
const dateOf = t => {
  const formatter = new Intl.DateTimeFormat('en-US',{timeZone:state.timeZone,year:'numeric',month:'2-digit',day:'2-digit'});
  const p = Object.fromEntries(formatter.formatToParts(new Date(t)).map(part=>[part.type,part.value]));
  return [p.year,p.month,p.day].join('-');
};
const clock = t => new Date(t).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',timeZone:state.timeZone});
const mm = n => String(n).padStart(2,'0');
const inputTime = m => mm(Math.floor(m/60))+':'+mm(m%60);
const minutes = t => Number(t.split(':')[0])*60+Number(t.split(':')[1]);
function rangeLabel(from,to) {
  const start=from.replace(':00',''), end=to.replace(':00','');
  return (start.slice(-2)===end.slice(-2)?start.slice(0,-3):start)+'–'+end;
}
const windowLabel=m=>rangeLabel(clock(m.opens),clock(m.monitoringEnds));
const periodLabel=n=>n%60?n+' min':n===60?'1 hour':(n/60)+' hours';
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
  cancelPull();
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
    '<div class="pull-hint" role="status"></div></header>';
}
function datePicker() {
  return '<div class="date-control">'+square('previous','chevron-left','Previous day')+
    button('calendar',icon('calendar-days',18)+'<span>'+(state.day===state.today?'Today':pretty(state.day,'short'))+'</span>','date')+
    square('next','chevron-right','Next day',state.day>=state.today)+'</div>';
}
function mealRow(m) {
  const [title,illustration] = meals[m.id];
  return button('meal:'+m.id,shape(illustration)+
    '<span class="meal-label"><b>'+title+'</b><small>Dry food</small></span>'+
    '<span class="meal-time">'+windowLabel(m)+'</span>'+verdict(m)+icon('chevron-right',17),'meal-row');
}
function mealNotices() {
  const gaps=state.meals.filter(m=>m.gap);
  const interruption=gaps.length?'Monitoring interrupted for '+gaps.map(m=>meals[m.id][0].toLowerCase()).join(' and ')+'.':'';
  if(state.monitoring) {
    const a=state.access==='owner' && state.analysis;
    const note=interruption || (state.meals.some(m=>m.pending)?'A recording is waiting for analysis.':'');
    const body=icon('notebook-pen',22)+'<span><b>'+analysisLabel()+'</b>'+
      (note?'<small>'+note+'</small>':'')+
      (a?.warning?'<small>$50 spending warning</small>':'')+'</span>';
    const style=a?.warning || a?.reason || a?.blocked || interruption?'notice gap':'notice';
    return a?button('analysis',body+icon('chevron-right',17),style):'<div class="'+style+'">'+body+'</div>';
  }
  if(state.access==='member') return '<div class="notice">'+icon('notebook-pen',22)+
    '<span><b>Shared diary</b><small>You can edit meal times in Settings.</small></span></div>';
  if(state.ringTest) return button('camera',icon('video',22)+
    '<span><b>Feeding camera</b><small>'+safe(ringStatus())+'</small></span>'+icon('chevron-right',17),'notice');
  const warning=interruption?'<div class="notice gap">'+icon('cloud-off',22)+
    '<span><b>'+interruption+'</b><small>The diary may have missed a visit.</small></span></div>':'';
  if(!state.selectedCamera) return '<div class="notice gap">'+icon('cloud-off',22)+
    '<span><b>Monitoring off</b><small>No feeding camera is connected.</small></span></div>';
  const alerts=state.meals.filter(m=>m.alert && !m.gap && !m.pending);
  return warning+alerts.map(m=>button('meal:'+m.id,icon('bell',21)+'<span><b>Missed '+meals[m.id][0].toLowerCase()+
    '</b><small>No eating detected at the PETKIT tray by '+clock(m.deadline)+'.'+
    (Date.parse(m.monitoringEnds)<Date.parse(m.deadline)?' Monitoring ended at '+clock(m.monitoringEnds)+'.':
     !m.monitoringEnded?' Monitoring continues until '+clock(m.monitoringEnds)+'.':'')+
    '</small></span>'+icon('chevron-right',17),'notice missed')).join('');
}
function overview() {
  const visits = state.visits.filter(v=>dateOf(v.start)===state.day);
  const count = state.meals.filter(m=>m.ate).length;
  const segments = state.meals.map(m=>'<i class="'+(m.ate?'filled':'')+'"></i>').join('');
  return '<div class="headline"><h1>'+safe(state.name)+'’s day</h1><div class="actions">'+datePicker()+'</div></div>'+
    '<div class="summary"><section class="banner">'+art+'<div class="score"><h2>Meals observed</h2>'+
    '<div class="score-number"><strong>'+count+'</strong> of '+state.meals.length+'</div><div class="segments">'+segments+'</div>'+
    '<div class="food-source">'+icon('wheat',19)+'PETKIT · Dry food</div></div></section>'+
    '<section class="panel schedule"><div class="panel-heading"><h2>Meal windows</h2>'+
    button('connection',icon('clock-3',17)+'Deadlines','text-btn')+'</div>'+
    state.meals.map(mealRow).join('')+'</section></div>'+mealNotices()+
    '<section><div class="section-heading"><h2>Visits <span class="count">'+visits.length+'</span></h2>'+
    button('tab:diary','View diary '+icon('arrow-right',17),'text-btn')+'</div>'+list(visits)+'</section>';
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
      '<b>No visits recorded</b><p>Visits appear during breakfast and lunch windows.</p>')+'</div>';
}
function eventList() {
  const events=state.otherEvents.filter(e=>filter==='all'||filter===e.type)
    .sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
  if(!events.length) return '<div class="panel empty">'+icon('event-other',42)+
    (filter==='all'?'<b>No other events recorded</b><p>Events appear here after analysis during meal windows.</p>':
      '<b>No matching events</b><p>Try another filter or day.</p>')+'</div>';
  return '<div class="panel list">'+events.map(e=>
    '<article class="visit-row event-row">'+icon('event-'+e.type.toLowerCase(),44)+
    '<span class="entry-title"><b>'+eventFilters[e.type]+'</b><small>'+clock(e.at)+'</small></span>'+
    '<span class="entry-copy">'+safe(e.summary)+(e.complete?'':'<small>Partial coverage</small>')+'</span></article>'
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
  const header='<div class="headline"><h1>Diary</h1>'+(state.monitoring?datePicker():'')+'</div>'+selector+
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
function ringShortcut() {
  // Window width changes the layout, never the destination. A phone may
  // report a desktop user agent, so default to the website when unsure.
  const phone=navigator.userAgentData?.mobile ?? /iPhone|Android.*Mobile/i.test(navigator.userAgent);
  const label=phone?'Open Ring app':'Open Ring website in a new tab';
  const destination=phone?'href="ring://"':'href="https://ring.com/" target="_blank"';
  return '<a class="ring-launch" '+destination+' aria-label="'+label+'" title="'+label+'" rel="noopener noreferrer">'+
    '<img src="/assets/ring.jpg" width="36" height="36" alt=""></a>';
}
function cameraSetting() {
  if(state.access==='member') return '';
  const selected=state.cameras.find(c=>c.id===state.selectedCamera);
  const picker=setting('camera','video','Feeding camera',(state.demo?'Sample · ':'')+(selected?.name || 'None selected'));
  if(state.access!=='owner') return picker;
  return '<div class="camera-row">'+picker+ringShortcut()+'</div>';
}
function ringStatus() {
  const ring=state.ringTest;
  if(!ring.linked) return 'Open Telltail in the Ring Appstore to connect your account.';
  if(!state.cameras.length) return 'No compatible camera is shared.';
  if(!state.selectedCamera) return 'Select your feeding camera.';
  if(!ring.lastMotion) return 'Waiting for motion during a meal window.';
  return 'Last motion during a meal window · '+(dateOf(ring.lastMotion)===state.today?'Today':'Yesterday')+
    ' at '+clock(ring.lastMotion)+'.';
}
function linkReview(link) {
  if(link.expired) return modal('Connection expired','<p>Start again from Ring to link this account.</p>'+
    button('cancelRing','Dismiss','secondary wide'));
  modal('Connect Ring?','<p>Connect the Ring account <b>'+safe(link.ringEmail)+'</b> to the Telltail diary for <b>'+
    safe(link.googleEmail)+'</b>?</p><p>Only continue if you started this request.</p>'+
    '<p>Choose a feeding camera after connecting. Telltail will track its motion during meal windows. Sending video and audio to OpenAI requires a separate step in Meal analysis.</p>'+
    button('confirmRing:'+link.challenge,'Connect Ring','primary wide')+button('cancelRing','Cancel','secondary wide'));
}
async function ringAction(action,challenge) {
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
      'Choose a camera for meal monitoring.')+'</p>'+button('camera','Choose feeding camera','primary wide'));
    if(action==='refreshRing') cameraPicker();
    broadcast?.postMessage('update');
  } finally {pending=false}
}
function cameraPicker() {
  if(state.access==='member') return;
  const ring=state.ringTest;
  const manage=ring?.linked?'<p><a class="text-btn" href="https://account.ring.com/account/integrations" target="_blank" rel="noopener noreferrer">Manage access in Ring '+icon('arrow-up-right',16)+'</a></p>'+
    button('refreshRing','Refresh shared cameras','secondary wide'):'';
  if(ring && !state.cameras.length) return modal('Feeding camera','<p>'+safe(ringStatus())+'</p>'+manage);
  if (!state.cameras.length) return modal('Feeding camera','<p>No Ring account is linked to this diary.</p>');
  const options = state.cameras.map(c=>'<label class="camera"><input type="radio" name="device" value="'+safe(c.id)+'" '+
    (c.id===state.selectedCamera?'checked':'')+'>'+icon('video')+safe(c.name)+'</label>').join('');
  modal('Feeding camera','<p>'+(ring?safe(ringStatus())+' '+analysisLabel()+'.':
    'These are sample cameras. Choose one camera for meal monitoring. Events from other cameras are ignored.')+'</p>'+
    '<form data-form="camera">'+options+'<label class="camera"><input type="radio" name="device" value="" '+
    (state.selectedCamera?'':'checked')+'>'+icon('cloud-off')+'None</label>'+submit('Save selection')+'</form>'+manage);
}
const usd=amount=>'$'+(amount/1e6).toFixed(2);
function analysisLabel() {
  if(state.analysis?.reason) return 'Analysis paused for review';
  if(state.analysis?.blocked) return 'Analysis limit reached';
  if(state.monitoring==='once') return state.analysis?.busy?'Analyzing one recording':'Waiting for next recording';
  return state.monitoring==='auto'?'Meal analysis on':'Meal analysis off';
}
function analysisPanel() {
  const a=state.analysis;
  if(state.access!=='owner' || !a) return;
  const reasons={
    camera:'Check Ring access and the selected camera.',
    privacy:'The camera has privacy zones or their status could not be verified. No upload was authorized.',
    credentials:'OpenAI authorization failed. Check the AWS workload identity and its OpenAI project permissions.',
    quota:'Check API credits and rate limits before trying again.',
    uncertain:'A request may have been charged. The $1 hold remains in the estimate. Check API usage.',
    cleanup:'Temporary file deletion is unconfirmed. Check OpenAI files and usage.',
    overspend:'The last request cost more than its $1 reservation. Review pricing and usage.',
    interrupted:'Analysis was interrupted. Review Ring and API usage before trying again.'
  };
  const last=a.last;
  const event=Object.hasOwn(eventLabels,last?.eventType)?eventLabels[last.eventType]:null;
  const active=a.mode!=='off';
  const attention=reasons[a.reason] || (a.blocked==='daily'?'The daily limit resets at midnight Pacific.':
    a.blocked?'There is less than $1 of budget left for another request.':'');
  const actions=!a.ready?'<p>Select Tuanz Cam in Feeding camera first.</p>':active || a.blocked || a.busy?'':
    button('mode:once','Analyze one new recording','primary wide')+
    (a.tested && !a.reason?button('mode:auto','Enable automatic analysis','secondary wide'):'');
  modal('Meal analysis','<div class="analysis-summary"><b>'+analysisLabel()+'</b>'+
    '<div class="usage"><span>31-day estimate<strong>'+usd(a.used)+' / $80</strong></span>'+
    '<span>Attempts today<strong>'+safe(a.attempts)+' / 15</strong></span></div></div>'+
    (a.warning?'<p role="alert">$50 spending warning</p>':'')+
    (attention?'<p role="alert">'+attention+'</p>':'')+
    (active?button('mode:off','Pause analysis','primary wide'):'')+
    (a.busy?'<p>A recording is in progress. Pausing stops new requests. A request already sent may still be charged.</p>':'')+
    '<div class="analysis-info">'+(a.ready?'<b>Tuanz Cam</b> · ':'')+state.meals.map(windowLabel).join(' and ')+
    '<small>'+safe(state.timeZone)+'</small>'+
    '<p>Each analysis sends up to 150 seconds of video and audio to OpenAI. Audio can include conversations. Telltail requests deletion and keeps a text diary.</p>'+
    '<p>The $80 cutoff is an estimate. Actual charges may differ.</p></div>'+
    actions+
    (last?'<small class="last-result">Last result · '+pretty(dateOf(last.at),'short')+' at '+clock(last.at)+
      '<br>'+safe(last.count)+(last.count===1?' cat visit':' cat visits')+(event?' · '+event:'')+
      ' · '+(last.cost===null?'Cost unknown':usd(last.cost))+(last.complete?'':' · Partial coverage')+'</small>':'')+
    '<details class="analysis-info"><summary>Limits and privacy</summary>'+
    '<p>Telltail reserves $1 per request, warns at $50 and allows 15 attempts per Pacific day. The $80 cutoff applies to Telltail’s 31-day estimate.</p>'+
    '<p>Household members can edit the schedule. Other events, including people and moving objects, are private to your account.</p></details>');
}
async function changeAnalysis(mode) {
  if(pending || state.access!=='owner' || !state.analysis) return;
  pending=true;
  const id=turn;
  try {
    await api.analysis(mode,state.analysis.version,state.revision);
    const result=await api.read(state.day);
    if(id!==turn) return;
    state=result;
    sheet.close();
    draw();
    notify(analysisLabel());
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
function installed() {
  return navigator.standalone===true || window.matchMedia?.('(display-mode: standalone)').matches;
}
function settings() {
  const member=state.access==='member';
  return '<div class="headline"><h1>Settings</h1></div><div class="settings"><section class="panel"><div class="pet">'+photo+
    '<div><h2>'+safe(state.name)+'</h2><small>'+(member?'Shared meal diary':'Meal diary')+'</small></div></div>'+
    setting('preferences','sliders-horizontal',member?'Meal schedule':'Profile and schedule',
      'Monitor\u00a0'+shortPeriod(state.schedule.monitoring)+' · Grace\u00a0'+shortPeriod(state.schedule.grace))+
    cameraSetting()+
    (state.access==='owner' && state.analysis?setting('analysis','notebook-pen',analysisLabel(),state.analysis.warning?'$50 spending warning':'Usage and limits'):'')+
    setting('connection','bell','Meal deadlines','In-app only · No push notifications')+'</section><section class="panel">'+
    (state.access==='owner'?setting('household','user-round','Household','Share this diary with one person'):'')+
    setting('account','shield-check','Account and privacy',state.demo?'Temporary preview':'Signed in with Google')+
    (installed()?'':setting('install','square-plus','Add to Home Screen',localOnly?'Preview on this computer only':'Quick access on your iPhone'))+
    setting('logout','log-out',state.demo?'Leave sample diary':'Sign out','Clear this session on this device')+'</section></div>'+
    (localOnly?'':'<p class="build-info" id="build-info"></p>');
}
function draw(interactive=true) {
  app.innerHTML=top()+'<main class="content">'+({overview,diary:journal,settings}[section]())+'</main>';
  if(section==='settings') showBuild();
  if (interactive) lockLater();
}
function modal(title,body) {
  sheet.innerHTML='<div class="sheet-inner"><div class="sheet-head"><h2 id="sheetTitle">'+safe(title)+'</h2>'+
    square('close','x','Close')+'</div>'+body+'<p id="error" role="alert"></p></div>';
  if (!sheet.open) sheet.showModal();
  sheet.scrollTop=0;
}
const input = (title,name,type,value,attrs='') => '<label>'+title+'<input name="'+name+'" type="'+type+
  '" value="'+safe(value)+'" required '+attrs+'></label>';
const dayInput = day => input('Date','day','date',day,'min="2000-01-01" max="'+state.today+'"');
const submit = text => '<button type="submit" class="primary wide">'+text+'</button>';
async function household(command) {
  if(state.access!=='owner' || pending) return;
  const id=turn;
  pending=true;
  try {
    const {member}=await api.household(command);
    if(id!==turn || (command && !sheet.open)) return;
    const details='<p>One other person can read '+safe(state.name)+'’s cat visits and edit meal times, monitoring and grace periods. Other events stay private. Only you can manage Ring and sharing.</p>';
    const prompt=member?
      '<p class="shared-address">Shared with <b>'+safe(member.email)+'</b></p>'+
      button('stopSharing:'+member.id,'Stop sharing','secondary wide'):
      '<form data-form="share">'+input('Their Gmail address','email','email','',
        'maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false"')+
      '<small>Use their primary Gmail address exactly as it appears at sign-in. No invitation email is sent.</small>'+
      submit('Review access')+'</form>';
    modal('Household',details+(command?'<b role="status">'+(member?'Diary shared':'Access removed')+'</b>':'')+prompt);
  } finally {pending=false}
}
function reviewSharing({email,id}) {
  modal(id?'Stop sharing?':'Share this diary?',
    '<p><b>'+safe(email)+'</b> '+(id?'will lose access on all devices. The diary and Ring connection will stay in place.':
      'will be able to read cat visits and change the meal schedule. Other events stay private. You can remove access here anytime.')+'</p>'+
    '<form data-form="household"><input type="hidden" name="'+(id?'id':'email')+'" value="'+safe(id||email)+'">'+
    submit(id?'Remove access':'Share diary')+'</form>'+button('household','Cancel','secondary wide'));
}
const periodField=(name,title,hint,value)=>'<label class="period"><span>'+title+
  '<small id="'+name+'Hint">'+hint+'</small></span><span class="minute-field">'+
  '<input type="number" name="'+name+'" aria-label="'+title+'" aria-describedby="'+name+'Hint" '+
  'min="1" max="1440" step="1" inputmode="numeric" required value="'+safe(value)+'"><span>min</span></span></label>';

function schedulePreview(form) {
  const p=form.querySelector('.schedule-preview');
  const data=Object.fromEntries(new FormData(form));
  const monitor=Number(data.monitoring), grace=Number(data.grace);
  const times=[minutes(data.breakfast),minutes(data.lunch)];
  if(![monitor,grace].every(n=>Number.isInteger(n) && n>0) || !times.every(Number.isFinite) ||
      times[0]+monitor>times[1] || times[1]+Math.max(monitor,grace)>1440) {
    p.replaceChildren();
    return;
  }
  const wallClock=n=>new Date(n*60000).toLocaleTimeString('en-US',{hour:'numeric',minute:'2-digit',timeZone:'UTC'});
  const rows=times.map((start,i)=>'<tr><th scope="row">'+(i?'Lunch':'Breakfast')+'</th>'+
    '<td>'+rangeLabel(wallClock(start),wallClock(start+monitor))+'</td><td>'+wallClock(start+grace)+'</td></tr>');
  p.innerHTML='<table aria-label="Daily schedule preview"><thead><tr><th>Meal</th><th>Monitoring</th><th>Deadline</th></tr></thead>'+
    '<tbody>'+rows.join('')+'</tbody></table>'+
    (monitor===grace?'':'<small>'+(monitor>grace?
      'Monitoring continues after the deadline. A later visit can still count toward the meal.':
      'Monitoring ends before the deadline. No extra video is analyzed while waiting.')+'</small>');
}
function preferences() {
  const s=state.schedule;
  const member=state.access==='member';
  const zones=[...new Set([state.timeZone,Intl.DateTimeFormat().resolvedOptions().timeZone,'UTC',...Intl.supportedValuesOf('timeZone')])];
  modal(member?'Meal schedule':'Profile & schedule','<form data-form="preferences">'+
    (member?'<p>Changes apply to both of you. Times use '+safe(state.timeZone)+'.</p>':
      input('Cat’s name','name','text',state.name,'maxlength="36"')+
      '<label>Home time zone<select name="timeZone">'+zones.map(z=>'<option>'+safe(z)+'</option>').join('')+'</select></label>')+
    '<div class="pair">'+input('Breakfast','breakfast','time',inputTime(s.breakfast))+input('Lunch','lunch','time',inputTime(s.lunch))+'</div>'+
    '<div class="periods">'+
    periodField('monitoring','Monitoring period','How long to watch for motion after dispensing.',s.monitoring)+
    periodField('grace','Grace period','How long to wait after dispensing before flagging a missed meal.',s.grace)+'</div>'+
    '<div class="schedule-preview" aria-live="polite"></div>'+
    '<small class="schedule-note">'+(state.access?'The whole household uses these windows. Longer monitoring can increase GPT costs when analysis is on.':
      'Longer monitoring can increase GPT costs. Changing the schedule recalculates past meals.')+'</small>'+
    submit('Save changes')+'</form>');
  const form=sheet.querySelector('form');
  form.addEventListener('input',()=>schedulePreview(form));
  schedulePreview(form);
}
function mealDetail(id) {
  const m = state.meals.find(item=>item.id===id);
  const related=state.visits.filter(v=>Date.parse(v.start)<Date.parse(m.monitoringEnds) && Date.parse(v.end)>Date.parse(m.opens));
  const reason=m.gap?'Monitoring was interrupted and may have missed a visit.':
    m.ate && related.some(v=>v.activity===m.food)?'':
    m.ate?(m.basis==='headDown'?'She met the head-down eating threshold at the PETKIT tray.':'She ate at the PETKIT tray.'):
    !m.started?'This meal window hasn’t started yet.':
    !m.monitored?'Monitoring was off when this meal window started.':
    m.pending?'Monitoring is still in progress.':
    'No eating detected during this window.';
  modal(meals[id][0],'<div class="meal-detail"><strong>'+activityLabels[m.food]+'</strong>'+verdict(m)+'</div>'+
    '<p>'+pretty(state.day,'short')+' · Monitoring '+windowLabel(m)+'<br>Missed-meal check at '+clock(m.deadline)+'</p>'+
    (reason?'<p>'+reason+'</p>':'')+
    (related.length?list(related):''));
}
const localOnly=['127.0.0.1','localhost'].includes(location.hostname);
function alertDetails() {
  const rule=state.headDownRule;
  const rows=state.meals.map(m=>'<li><div><b>'+meals[m.id][0]+'</b><small>Monitoring <span>'+windowLabel(m)+'</span></small></div>'+
    '<span>Due <time>'+clock(m.deadline)+'</time></span></li>').join('');
  modal('Meal deadlines','<p>'+pretty(state.day,'short')+' · '+safe(state.timeZone)+'</p>'+
    '<ul class="deadlines">'+rows+'</ul><p>After each serving, the monitoring window lasts '+periodLabel(state.schedule.monitoring)+
    '. The missed-meal check is due '+periodLabel(state.schedule.grace)+' after dispensing.</p>'+
    '<p>“Ate” counts repeated bites at the PETKIT tray during the meal window.'+
    (rule?' It also counts '+rule.seconds+' seconds with her head down in that bowl within '+rule.windowSeconds+
      ' seconds of one visit. She can look up between dips. Pauses and drinking don’t count.':'')+'</p>'+
    '<p>If no eating is detected, the status reads “Not yet” before the deadline and “Missed” afterward. The camera can miss a meal.</p>'+
    (state.access?'<p>'+analysisLabel()+'.</p>':'')+
    button('preferences','Edit schedule','secondary wide'));
}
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
  const day=state.day===state.today?null:state.day;
  history.replaceState({refreshView:{section,journalView,filter,day}},'','/');
  window.scrollTo(0,0);
  location.reload();
}
// A new single-finger pull must start at the top. Don't hijack a scroll
// returning to the top, a pinch, or a gesture inside a sheet.
let pull;
function cancelPull() {
  if(pull) pull.hint.textContent='';
  pull=null;
}
document.addEventListener('touchstart',e=>{
  cancelPull();
  if(!state || pending || sheet.open || window.scrollY>0 || e.touches.length!==1 ||
    e.target.closest('nav, dialog, input, select, textarea')) return;
  const {clientX:x,clientY:y}=e.touches[0];
  pull={x,y,hint:app.querySelector('.pull-hint'),ready:false};
},{passive:true});
document.addEventListener('touchmove',e=>{
  if(!pull) return;
  if(e.touches.length!==1 || window.scrollY>0 || !e.cancelable) return cancelPull();
  const {clientX,clientY}=e.touches[0];
  const distance=clientY-pull.y;
  if(distance<=Math.abs(clientX-pull.x)) return cancelPull();
  e.preventDefault();
  pull.ready=distance>=80;
  const label=pull.ready?'Release to refresh':distance>=12?'Pull to refresh':'';
  if(pull.hint.textContent!==label) pull.hint.textContent=label;
},{passive:false});
document.addEventListener('touchcancel',cancelPull);
document.addEventListener('touchend',()=>{
  const ready=pull?.ready;
  cancelPull();
  if(ready) reloadPage();
});
async function boot() {
  clearView();
  const id=turn;
  try {
    const session=await api.session();
    if(id!==turn) return;
    const failed=location.search.includes('signin=failed');
    const view=history.state?.refreshView;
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
  if (pending) return;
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
async function act(action) {
  const [kind,arg]=action.split(':');
  switch(kind) {
    case 'confirmRing':case 'cancelRing':case 'refreshRing':return ringAction(kind,arg);
    case 'retry': return boot();
    case 'reload': return reloadPage();
    case 'demo': await api.demo(); broadcast?.postMessage('login'); return boot();
    case 'close': return sheet.close();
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
    case 'analysis':return analysisPanel();
    case 'mode':return changeAnalysis(arg);
    case 'household':return household();
    case 'stopSharing':return reviewSharing({id:arg,email:sheet.querySelector('.shared-address b').textContent});
    case 'preferences': return preferences();
    case 'meal': return mealDetail(arg);
    case 'install':if(installed()) return;
      return modal('Add to Home Screen',(localOnly?'<p>This address only works on the computer running Telltail. Your iPhone will need an HTTPS address it can reach.</p>':'')+
      '<p>Open Telltail in Safari on your iPhone. Tap Share, then Add to Home Screen and confirm.</p><p>Opening your diary requires a connection.</p>');
    case 'camera':return cameraPicker();
    case 'connection':return alertDetails();
    case 'account':return modal('Account & privacy',state.demo?
      '<p>This sample diary is temporary and separate from Google accounts. Use sample information only. Leaving starts a fresh diary next time.</p>'+button('logout','Leave sample diary','primary wide'):
      (state.access==='member'?'<p>You can read this shared diary and edit its meal schedule. The owner manages Ring and sharing.</p>':
        '<p>Signed in with Google. Telltail stores your encrypted diary and account settings. Videos are never kept in the diary.</p>')+
      button('logout',icon('log-out',18)+'Sign out','primary wide'));
    case 'logout':
      await api.signOut();
      broadcast?.postMessage('logout');
      return boot();
  }
}
document.addEventListener('click',e=>{
  const button=e.target.closest('[data-action]');
  if (button && !pending) {
    lockLater();
    act(button.dataset.action).catch(failure);
  }
});
sheet.addEventListener('click',e=>{if(e.target===sheet) sheet.close()});
sheet.addEventListener('close',()=>{ if(!sheet.open) sheet.replaceChildren() });
sheet.addEventListener('submit',e=>{
  e.preventDefault();
  if(pending) return;
  const form=e.target, action=form.dataset.form;
  const data=Object.fromEntries(new FormData(form));
  let command;
  switch(action) {
    case 'share':return reviewSharing({email:data.email.trim().toLowerCase()});
    case 'household':
      household(data.id?{action:'remove',id:data.id}:{action:'share',email:data.email}).catch(failure);
      return;
    case 'camera':command={action,device:data.device||null};break;
    case 'calendar':read(data.day).catch(failure);return;
    case 'preferences': {
      const schedule={breakfast:minutes(data.breakfast),lunch:minutes(data.lunch),
        monitoring:Number(data.monitoring),grace:Number(data.grace)};
      command=state.access==='member'?{action:'schedule',schedule}:{action,name:data.name,timeZone:data.timeZone,schedule};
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
  if(document.hidden || !state || pending) return;
  const id=turn, current=state, today=dateOf(Date.now());
  const isDue=current.meals.some(m=>
    m.pending ||
    (!m.started && Date.parse(m.opens)<=Date.now()) ||
    (!m.monitoringEnded && (Date.parse(m.monitoringEnds)<=Date.now() || m.alert)) ||
    (!m.due && Date.parse(m.deadline)<=Date.now()));
  if(!resuming && !isDue && current.today===today && !current.ringTest?.linked && current.access!=='member') return;
  try {
    if(sheet.open) {
      if(!resuming && current.access!=='member') return;
      const s=await api.session();
      if(id===turn && !s.signedIn) boot();
      return;
    }
    const followToday=current.day===current.today && current.today!==today;
    const diary=await api.read(followToday ? today : current.day);
    if(id!==turn || current!==state || sheet.open || pending) return;
    state=diary;
    draw(false);
  } catch (e) {
    if(id!==turn || current!==state || pending) return;
    if(e.status===401) return boot();
    clearView();
    reconnect('Unable to refresh','Reconnect to load your private diary.');
  }
}
document.addEventListener('visibilitychange',()=>{checkBuild(); refresh(true)});
window.addEventListener('pageshow',()=>checkBuild());
sheet.addEventListener('close',applyUpdate);
setInterval(()=>{applyUpdate(); refresh()},30000);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(()=>notify('Offline mode unavailable.'));
boot();
