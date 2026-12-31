import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {blank,change} from '../diary.mjs';

// Exercise the real renderer and navigation without a session or network.
function diary(access,history={state:null,replaceState(value){this.state=value}}) {
  const source=readFileSync(new URL('../../web/app.js',import.meta.url),'utf8');
  const hint={textContent:''};
  const handlers={},sheetHandlers={};
  const preview={innerHTML:'',replaceChildren(){this.innerHTML=''}};
  const form={dataset:{form:'preferences'},addEventListener(type,fn){this[type]=fn},querySelector:()=>preview,
    fields:{breakfast:'08:00',lunch:'13:00',monitoring:'60',grace:'30',timeZone:'America/Los_Angeles'}};
  const app={close(){},showModal(){},addEventListener(name,fn){sheetHandlers[name]=fn},
    querySelector:selector=>selector==='form'?form:hint,replaceChildren(){},removeAttribute(){}};
  const navigator={};
  const window={scrollY:0,addEventListener(){},scrollTo(){}};
  const location={search:'',reloads:0,reload(){this.reloads++}};
  const today='2026-12-31';
  const data={access,day:today,today,timeZone:'America/Los_Angeles',monitoring:'off',
    name:'Tuanz',schedule:{breakfast:480,lunch:780,monitoring:60,grace:30},cameras:[{id:'cam',name:'Tuanz Cam'}],selectedCamera:'cam',
    meals:[{id:'breakfast',food:'EATING_DRY',opens:today+'T16:00:00Z',monitoringEnds:today+'T17:00:00Z',
      deadline:today+'T16:30:00Z',started:true,monitored:true,due:true}],
    visits:[{activity:'PASSING_BY',start:today+'T16:00:00Z',end:today+'T16:00:10Z',summary:'Cat passed.'}],
    otherEvents:['OTHER','OBJECT','HUMAN'].map((type,i)=>({
      type,at:today+'T16:0'+i+':00Z',complete:true,summary:'Private '+type+' <tag>'
    }))};
  const api={session:async()=>({signedIn:true}),read:async(day=today)=>({...data,day,otherEvents:day===today?data.otherEvents:[]})};
  const {act,boot,mealFields}=runInNewContext(source.slice(source.indexOf('const app ='),source.lastIndexOf('boot();'))+
    '\nstate=data; ({act,boot,mealFields})',{
    document:{querySelector:()=>app,getElementById:()=>null,addEventListener(name,fn){handlers[name]=fn}},window,
    api,FormData:class {constructor(target){return Object.entries(target.fields)}},
    history,location,data,navigator,clearTimeout(){},setTimeout(){},setInterval(){}
  });
  const click=async action=>{await act(action);return app.innerHTML};
  const submit=()=>sheetHandlers.submit({preventDefault(){},target:form});
  return {click,boot,app,api,history,location,window,navigator,handlers,hint,data,form,submit,preview,mealFields};
}

test('each tab has an accessible page name without an extra visible heading or profile block',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    data.name='Profile name';
    for(const [tab,title] of [['overview','Overview'],['diary','Diary'],['settings','Settings']]) {
      const html=await click('tab:'+tab);
      assert.match(html,new RegExp('data-action="tab:'+tab+'"[^>]*aria-current="page"'));
      assert.match(html,new RegExp('<main class="content" aria-label="'+title+'">'));
      assert.doesNotMatch(html,/<h1|headline|Profile name|class="pet"|Shared meal diary/);
      assert.equal((html.match(/class="avatar"/g)??[]).length,1);
      if(tab!=='settings') assert.match(html,/Previous day.*Today.*Next day/);
    }
  }
});

test('owner switches diaries, filters private events and stays in that view across dates',async()=>{
  const {click}=diary('owner');
  const cat=await click('tab:diary');
  assert.match(cat,/Cat visits.*Other events.*All visits.*Food.*Water.*Other.*Cat passed/);
  assert.doesNotMatch(cat,/Private|<h2>/);
  const events=await click('journal:events');
  assert.match(events,/#lock-keyhole.*Other events.*All events.*Human.*Object.*Other/);
  assert.match(events,/Private HUMAN &lt;tag&gt;.*Private OBJECT.*Private OTHER/);
  assert.doesNotMatch(events,/<tag>|Cat passed|<h2>|Only you/);
  for(const type of ['HUMAN','OBJECT','OTHER']) {
    const filtered=await click('filter:'+type);
    assert.deepEqual(filtered.match(/Private \w+/g),['Private '+type]);
    assert.match(filtered,new RegExp('#event-'+type.toLowerCase()));
  }
  assert.match(await click('previous'),/All events.*No matching events/);
  assert.match(await click('today'),/All events.*Private OTHER/);
  assert.match(await click('journal:visits'),/All visits.*Cat passed/);
});

test('the member UI never exposes private navigation, even with unexpected data',async()=>{
  const {click}=diary('member');
  for(const action of ['tab:diary','journal:events','filter:other']) {
    const html=await click(action);
    assert.match(html,/aria-label="Diary".*All visits.*Food.*Water.*Other.*Cat passed/);
    assert.doesNotMatch(html,/Private|Only you|journal:|Other events|All events|lock-keyhole|diary-note/);
  }
});

test('logo reloads the page and restores navigation only after checking access',async()=>{
  const {click,location,history}=diary('owner');
  assert.match(await click('tab:diary'),/data-action="reload"[^>]*>.*class="wordmark"/);
  await click('journal:events');
  await click('filter:HUMAN');
  await click('previous');
  await click('reload');
  assert.equal(location.reloads,1);
  assert.deepEqual(JSON.parse(JSON.stringify(history.state)),{refreshView:{
    section:'diary',journalView:'events',filter:'HUMAN',day:'2026-12-30'
  }});
  const member=diary('member',{...history});
  await member.boot();
  assert.match(member.app.innerHTML,/aria-label="Diary".*All visits.*Cat passed/);
  assert.doesNotMatch(member.app.innerHTML,/Other events|Only you|Human/);
  const owner=diary('owner',history);
  await owner.boot();
  assert.match(owner.app.innerHTML,/Dec 30, 2026.*aria-pressed="true">Human.*No matching events/);
  assert.equal(history.state.refreshView,undefined);
});

test('an empty filter does not claim the entire diary is empty',async()=>{
  for(const access of ['owner','member']) {
    const {click,data}=diary(access);
    await click('tab:diary');
    assert.match(await click('filter:food'),/No matching visits/);
    assert.match(await click('filter:all'),/Cat passed/);
    data.visits=[];
    assert.match(await click('filter:all'),/No visits recorded/);
  }
});

test('routine meal watch modes have no Overview card or duplicate deadline shortcut',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    for(const mode of ['auto','off','once']) {
      data.monitoring=mode;
      if(role==='owner') data.analysis={mode,ready:true,used:120000,attempts:1};
      else data.selectedCamera=null;
      const html=await click('tab:overview');
      assert.match(html,/date-control.*Meals observed.*Meal windows.*Breakfast.*<h2>Visits /);
      assert.doesNotMatch(html,/class="notice|data-action="analysis"|Meal watch|data-action="connection"|Deadlines|Shared diary/);
    }
  }
});

test('monitoring and spending warnings follow the date and precede the meals summary',async()=>{
  const {click,data}=diary('owner');
  data.meals[0].gap=true;
  data.analysis={used:51000000,attempts:3,mode:'off',tested:true,ready:true,warning:true};
  const overview=await click('tab:overview');
  assert.match(overview,/<\/header><main[^>]*><div class="date-control".*data-action="analysis".*Monitoring interrupted for breakfast.*\$50 spending warning.*Meals observed/);
  assert.equal(overview.match(/class="notice/g).length,1);
  assert.doesNotMatch(overview,/\$51|31-day estimate/);
  assert.match(await click('analysis'),/Meal watch off.*\$51\.00.*3 \/ 15.*Tuanz Cam.*OpenAI.*mode:once.*Check one new recording.*mode:auto.*Turn on automatic meal watch.*Limits and privacy/);
  data.meals[0].gap=false;
  assert.match(await click('tab:overview'),/date-control.*\$50 spending warning.*Meals observed/);
  data.analysis.warning=false;
  data.analysis.blocked='daily';
  assert.match(await click('tab:overview'),/date-control.*Daily limit reached.*Meals observed/);
  assert.doesNotMatch(await click('analysis'),/mode:once|mode:auto/);
  data.analysis.blocked='budget';
  assert.match(await click('tab:overview'),/date-control.*Spending limit reached.*Meals observed/);
  data.analysis.blocked=null;
  data.analysis.reason='privacy';
  assert.match(await click('tab:overview'),/date-control.*Meal watch paused for review.*Meals observed/);
  data.analysis.reason=null;
  data.analysis.mode=data.monitoring='once';
  assert.match(await click('analysis'),/Waiting for next recording.*Pause meal watch/);
  data.analysis.busy=true;
  assert.match(await click('analysis'),/Checking one recording.*Pause meal watch/);
});

test('members see coverage and missed-meal warnings without the owner’s controls or spending information',async()=>{
  const {click,data}=diary('member');
  data.selectedCamera=null;
  data.analysis={warning:true,reason:'credentials',blocked:'daily'};
  const meal=data.meals[0];
  Object.assign(meal,{alert:true,gap:true});
  const html=await click('tab:overview');
  assert.match(html,/date-control.*data-action="meal:breakfast".*Monitoring interrupted for breakfast.*Meals observed/);
  assert.doesNotMatch(html,/data-action="analysis"|camera|spending|limit reached|paused|Missed/i);
  meal.gap=false;
  assert.match(await click('tab:overview'),/date-control.*Missed breakfast.*Meals observed/);
  meal.pending=true;
  assert.doesNotMatch(await click('tab:overview'),/notice|Missed/);
  meal.pending=false;
  meal.ate=true;
  assert.doesNotMatch(await click('tab:overview'),/notice|Missed/);
});

test('an owner warning opens the relevant meal, camera or watch controls',async()=>{
  const {click,data}=diary('owner');
  data.analysis={mode:'auto',ready:true};
  data.meals[0].gap=true;
  assert.match(await click('tab:overview'),/date-control.*data-action="meal:breakfast".*Monitoring interrupted.*Meals observed/);
  data.meals[0].gap=false;
  data.selectedCamera=null;
  assert.match(await click('tab:overview'),/date-control.*data-action="camera".*No feeding camera selected.*Meals observed/);
  data.analysis.reason='cleanup';
  assert.match(await click('tab:overview'),/date-control.*data-action="analysis".*Meal watch paused for review.*Meals observed/);
});

test('meal details use the qualifying visit and keep one interruption message',async()=>{
  const {click,data}=diary('owner');
  Object.assign(data.meals[0],{ate:true,basis:'headDown'});
  Object.assign(data.visits[0],{activity:'EATING_DRY',summary:'She ate at the tray.'});
  const detail=await click('meal:breakfast');
  assert.match(detail,/Ate.*She ate at the tray/);
  assert.doesNotMatch(detail,/head.down|Repeated food intake/i);
  Object.assign(data.meals[0],{ate:false,gap:true});
  assert.match(await click('meal:breakfast'),/Monitoring was interrupted and may have missed a visit/);
});

test('Ring shortcut keeps the same icon and uses the phone app or desktop website regardless of screen width',async()=>{
  const {click,navigator,window}=diary('owner');
  window.innerWidth=390;
  navigator.userAgent='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15';
  const settings=await click('tab:settings');
  assert.match(settings,/Monitor\s1h · Grace\s30m/);
  assert.match(settings,/data-action="camera".*Feeding camera.*Tuanz Cam.*<\/button><a class="ring-launch"/);
  assert.match(settings,/href="https:\/\/ring\.com\/" target="_blank"[^>]*rel="noopener noreferrer"><img src="\/assets\/ring\.jpg"/);
  assert.doesNotMatch(settings,/ring:\/\//);
  window.innerWidth=844;
  for(const device of [
    {userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 Safari/604.1'},
    {userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148',standalone:true},
    {userAgent:'Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari/537.36'},
    {userAgent:'',userAgentData:{mobile:true}}
  ]) {
    Object.assign(navigator,device);
    const mobile=await click('tab:settings');
    assert.match(mobile,/href="ring:\/\/" aria-label="Open Ring app"[^>]*><img src="\/assets\/ring\.jpg"[^>]*><\/a>/);
    assert.doesNotMatch(mobile,/target="_blank"|href="https:\/\/ring\.com\//);
  }
  assert.doesNotMatch(await diary('member').click('tab:settings'),/Feeding camera|ring:\/\/|ring\.jpg|ring\.com/);
});

test('pull to refresh fires once on release and ignores other gestures and dialogs',async()=>{
  const {handlers,window,app,hint,location}=diary('owner');
  const touch=(clientY,clientX=0)=>({target:{closest:()=>null},touches:[{clientX,clientY}],cancelable:true,preventDefault(){}});
  const start=()=>handlers.touchstart(touch(0));
  const move=(y,x)=>handlers.touchmove(touch(y,x));
  const end=()=>handlers.touchend();
  window.scrollY=80;
  start();window.scrollY=0;move(120);end();
  start();move(100,160);end();
  start();move(-20);move(100);end();
  start();move(120);handlers.touchcancel();end();
  start();move(120);move(35);end();
  start();handlers.touchstart({touches:[{},{}]});move(120);end();
  app.open=true;start();move(120);end();app.open=false;
  start();move(30);
  assert.equal(hint.textContent,'Pull to refresh');
  move(100);
  assert.equal(hint.textContent,'Release to refresh');
  assert.equal(location.reloads,0);
  end();end();
  assert.equal(location.reloads,1);
  assert.equal(hint.textContent,'');
});

test('owners see real Ring connection steps and never see recording checks from stale responses',async()=>{
  const {data,click,api,boot,app}=diary('owner');
  data.cameras=[];
  data.ringTest={linked:false};
  assert.match(await click('camera'),/Ring Appstore/);
  const linking={googleEmail:'cat@example.org',ringEmail:'ring@example.org',challenge:'challenge'};
  api.session=async()=>({signedIn:true,linking});
  await boot();
  assert.match(app.innerHTML,/ring@example.org.*cat@example.org.*meal windows.*video and audio.*separate step.*Connect Ring/);
  assert.doesNotMatch(app.innerHTML,/This test|developer console|GPT analysis are off/);
  api.confirmRing=async challenge=>{
    assert.equal(challenge,linking.challenge);
    return linking;
  };
  assert.match(await click('confirmRing:challenge'),/Ring connected.*Choose a camera for meal monitoring/);
  data.ringTest={linked:true,lastMotion:data.visits[0].start};
  data.cameras=[{id:'cam',name:'Tuanz Cam'}];
  for(const legacy of [{check:{challenge:'old'}},{hostnameCheck:{challenge:'old'}},
    {check:{durationOnly:true,challenge:'old'}},{check:{refresh:true}}]) {
    data.ringTest={linked:true,lastMotion:data.visits[0].start,...legacy};
    await click('today');
    const html=await click('camera');
    assert.match(html,/Last motion.*checked.*Tuanz Cam.*Save selection.*Manage access in Ring.*Refresh shared cameras/);
    assert.doesNotMatch(html,/reviewCheck|diagnostic|before running|recording check|hostname|duration check/i);
  }
});

test('Settings lists the relevant controls, with privacy still reachable from the account icon',async()=>{
  for(const role of ['owner','member']) {
    const {click,navigator,data,api}=diary(role);
    data.analysis={mode:'auto',used:0,attempts:0,ready:true};
    data.monitoring='auto';
    for(const standalone of [false,true]) {
      navigator.standalone=standalone;
      const html=await click('tab:settings');
      const body=html.slice(html.indexOf('<main'));
      const rows=[...body.matchAll(/<b>([^<]+)<\/b>/g)].map(m=>m[1]);
      assert.deepEqual(rows,role==='owner'
        ? ['Schedule','Feeding camera','Meal watch on','Meal deadlines','Household','Sign out']
        : ['Schedule','Meal deadlines','Sign out']);
      assert.doesNotMatch(body,/Home Screen|data-action="install"|data-action="account"|Account and privacy|Profile|Meal diary|class="avatar"/);
      assert.match(html,/data-action="account".*aria-label="Account"/);
    }
    assert.match(await click('account'),/Account &amp; privacy.*Sign out/);
    if(role==='owner') {
      api.household=async()=>({member:null});
      const household=await click('household');
      assert.match(household,/read cat visits and edit meal times.*Other events stay private/);
      assert.doesNotMatch(household,/Tuanz/);
    }
  }
});

test('Schedule preserves the existing name and the owner and member permission split',async()=>{
  for(const role of ['owner','member']) {
    const {click,data,api,form,submit}=diary(role);
    data.name='Saved profile';
    const html=await click('preferences');
    assert.match(html,/>Schedule<\/h2>.*Breakfast.*Lunch.*Monitoring period.*Grace period.*Save changes/);
    assert.doesNotMatch(html,/Saved profile|Cat’s name|name="name"|Profile/);
    if(role==='owner') assert.match(html,/Home time zone/);
    else assert.doesNotMatch(html,/Home time zone|name="timeZone"/);
    let saved;
    api.settings=async(day,revision,command)=>{saved=structuredClone(command);return data};
    Object.assign(form.fields,{name:'Unwanted edit',timeZone:'UTC',lunch:'14:15',monitoring:'90',grace:'45'});
    submit();
    const schedule={breakfast:480,lunch:855,monitoring:90,grace:45};
    if(role==='member') assert.deepEqual(saved,{action:'schedule',schedule});
    else {
      assert.deepEqual(saved,{action:'preferences',name:data.name,timeZone:'UTC',schedule});
      const d={...blank(),name:data.name};
      change(d,saved);
      assert.equal(d.name,data.name);
      assert.deepEqual(d.schedule,schedule);
    }
  }
});

test('Schedule renders separate time controls and previews each meal with independent monitoring and grace',async()=>{
  for(const role of ['owner','member']) {
    const {data,form,click,preview}=diary(role);
    Object.assign(data.schedule,{breakfast:360,monitoring:300,grace:60});
    Object.assign(form.fields,{breakfast:'06:00',monitoring:'300',grace:'60'});
    const html=await click('preferences');
    const times=html.match(/<div class="meal-times">(.*?)<\/div>/)[1];
    assert.deepEqual([...times.matchAll(/<label><span>(.*?)<\/span><input name="(\w+)" type="time" value="(.*?)"[^>]*><\/label>/g)]
      .map(m=>m.slice(1)),[['Breakfast','breakfast','06:00'],['Lunch','lunch','13:00']]);
    assert.match(preview.innerHTML,/Breakfast.*6–11 AM.*7:00 AM.*Lunch.*1–6 PM.*2:00 PM/);
    form.fields.lunch='10:59';
    form.input();
    assert.equal(preview.innerHTML,'');
    form.fields.lunch='11:00';
    form.input();
    assert.match(preview.innerHTML,/Lunch.*11 AM–4 PM/);
    form.fields.breakfast='';
    form.input();
    assert.equal(preview.innerHTML,'');
  }
});

test('an additional UI meal definition extends the form, overlap checks, preview and submitted times',async()=>{
  const {data,form,click,preview,api,submit,mealFields}=diary('owner');
  // Exercise a future third row in the isolated renderer only.
  mealFields.push({id:'evening',label:'Evening'});
  data.schedule.evening=1080;
  form.fields.evening='18:00';
  const html=await click('preferences');
  assert.match(html,/Breakfast.*Lunch.*Evening.*name="evening" type="time" value="18:00"/);
  assert.match(preview.innerHTML,/Evening.*6–7 PM.*6:30 PM/);
  for(const time of ['13:59','23:01']) {
    form.fields.evening=time;
    form.input();
    assert.equal(preview.innerHTML,'');
  }
  form.fields.evening='18:15';
  form.input();
  assert.match(preview.innerHTML,/Evening.*6:15–7:15 PM.*6:45 PM/);
  let saved;
  api.settings=async(day,revision,command)=>{saved=structuredClone(command);return data};
  submit();
  assert.deepEqual(saved.schedule,{...data.schedule,evening:1095});
});

test('one push availability note in Settings, with deadlines and interruption status still visible',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    const settings=await click('tab:settings');
    assert.match(settings,/Meal deadlines.*In-app only · No push notifications/);
    assert.equal(settings.match(/push/ig).length,1);
    const deadlines=await click('connection');
    assert.match(deadlines,/Breakfast.*Due <time>8:30 AM.*Missed/);
    assert.doesNotMatch(deadlines,/push|alert at|Edit schedule|data-action="preferences"/i);
    data.meals[0].pending=true;
    const overview=await click('tab:overview');
    assert.doesNotMatch(overview,/notice|Missed|push|Ring connection test|<small><\/small>/i);
    assert.match(await click('meal:breakfast'),/recording is still being checked/);
  }
});

test('last result labels only a validated event type, handles previous records and keeps private details out of Settings',async()=>{
  const {click,data}=diary('owner');
  const last={at:Date.parse(data.visits[0].start),count:1,cost:60000,complete:true};
  data.analysis={mode:'off',ready:true,tested:true,attempts:1,used:60000,last};
  assert.match(await click('analysis'),/1 cat visit · \$0\.06/);
  for(const [type,label] of [['HUMAN','Human'],['OBJECT','Object'],['OTHER','Other']]) {
    Object.assign(last,{eventType:type,count:0,complete:false});
    const result=await click('analysis');
    assert.ok(result.includes('0 cat visits · '+label+' · $0.06 · Partial coverage'));
    assert.doesNotMatch(result,/Private|<tag>/);
  }
  Object.assign(last,{eventType:'HUMAN',count:1,complete:true});
  assert.match(await click('analysis'),/1 cat visit · Human · \$0\.06/);
  assert.doesNotMatch(await click('tab:settings'),/Last result|Human/);
  last.eventType='<script>';
  assert.doesNotMatch(await click('analysis'),/<script>|undefined/);
  data.analysis.reason='credentials';
  assert.match(await click('analysis'),/AWS workload identity.*OpenAI project permissions/);
  assert.doesNotMatch(await click('analysis'),/project key|API key/i);
  const member=diary('member');
  member.data.analysis=data.analysis;
  for(const action of ['tab:settings','analysis','camera']) {
    assert.doesNotMatch(await member.click(action),/Last result|Feeding camera|Usage and limits|project permissions/);
  }
});

test('the shipped icon sheet contains exactly the illustrations used by the PWA',async()=>{
  const {click,data,api,boot,app}=diary('owner');
  data.ringTest={linked:true};
  data.analysis={mode:'off',used:0,attempts:0};
  const pages=[];
  for(const action of ['tab:overview','tab:diary','journal:events','tab:settings','camera']) pages.push(await click(action));
  data.meals[0].ate=true;
  pages.push(await click('tab:overview'));
  data.meals[0].gap=true;
  pages.push(await click('tab:overview'));
  api.session=async()=>({signedIn:false,demo:true});
  await boot();
  pages.push(app.innerHTML);
  const used=new Set(Array.from(pages.join('').matchAll(/icons\.svg#([\w-]+)/g),m=>m[1]));
  const svg=readFileSync(new URL('../../web/assets/icons.svg',import.meta.url),'utf8');
  const symbols=Array.from(svg.matchAll(/<symbol id="([\w-]+)"/g),m=>m[1]);
  assert.deepEqual(symbols.sort(),[...used].sort());
});
