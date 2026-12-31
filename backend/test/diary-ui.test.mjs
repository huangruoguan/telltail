import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

// Exercise the real renderer and navigation without a session or network.
function diary(access,history={state:null,replaceState(value){this.state=value}}) {
  const source=readFileSync(new URL('../../web/app.js',import.meta.url),'utf8');
  const hint={textContent:''};
  const app={close(){},showModal(){},addEventListener(){},querySelector:()=>hint,replaceChildren(){},removeAttribute(){}};
  const handlers={};
  const navigator={};
  const window={scrollY:0,addEventListener(){},scrollTo(){}};
  const location={search:'',reloads:0,reload(){this.reloads++}};
  const today='2026-12-31';
  const data={access,day:today,today,timeZone:'America/Los_Angeles',monitoring:'off',
    name:'Tuanz',schedule:{monitoring:60,grace:30},cameras:[{id:'cam',name:'Tuanz Cam'}],selectedCamera:'cam',
    meals:[{id:'breakfast',food:'EATING_DRY',opens:today+'T16:00:00Z',monitoringEnds:today+'T17:00:00Z',
      deadline:today+'T16:30:00Z',started:true,monitored:true,due:true}],
    visits:[{activity:'PASSING_BY',start:today+'T16:00:00Z',end:today+'T16:00:10Z',summary:'Cat passed.'}],
    otherEvents:['OTHER','OBJECT','HUMAN'].map((type,i)=>({
      type,at:today+'T16:0'+i+':00Z',complete:true,summary:'Private '+type+' <tag>'
    }))};
  const api={session:async()=>({signedIn:true}),read:async(day=today)=>({...data,day,otherEvents:day===today?data.otherEvents:[]})};
  const {act,boot}=runInNewContext(source.slice(source.indexOf('const app ='),source.lastIndexOf('boot();'))+
    '\nstate=data; ({act,boot})',{
    document:{querySelector:()=>app,getElementById:()=>null,addEventListener(name,fn){handlers[name]=fn}},window,
    api,
    history,location,data,navigator,clearTimeout(){},setTimeout(){},setInterval(){}
  });
  const click=async action=>{await act(action);return app.innerHTML};
  return {click,boot,app,api,history,location,window,navigator,handlers,hint,data};
}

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
    assert.match(html,/<h1>Diary<\/h1>.*All visits.*Food.*Water.*Other.*Cat passed/);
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
  assert.match(member.app.innerHTML,/<h1>Diary<\/h1>.*All visits.*Cat passed/);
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

test('overview names interrupted meals and preserves warnings while usage stays in the dialog',async()=>{
  const {click,data}=diary('owner');
  data.meals[0].gap=true;
  data.analysis={used:51000000,attempts:3,mode:'off',tested:true,ready:true,warning:true};
  const overview=await click('tab:overview');
  assert.match(overview,/Monitoring interrupted for breakfast.*\$50 spending warning.*<h2>Visits /);
  assert.doesNotMatch(overview,/\$51|31-day estimate/);
  assert.match(await click('analysis'),/\$51\.00.*3 \/ 15.*OpenAI.*mode:once.*mode:auto.*Limits and privacy/);
  data.analysis.blocked='daily';
  assert.doesNotMatch(await click('analysis'),/mode:once|mode:auto/);
  data.analysis.blocked=null;
  data.analysis.mode=data.monitoring='once';
  assert.match(await click('analysis'),/Waiting for next recording.*Pause analysis/);
  data.analysis.busy=true;
  assert.match(await click('analysis'),/Analyzing one recording.*Pause analysis/);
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

test('home screen instructions appear in a browser and disappear in installed iOS and standalone PWAs',async()=>{
  const {click,navigator,window}=diary('owner');
  assert.match(await click('tab:settings'),/Add to Home Screen/);
  navigator.standalone=true;
  assert.doesNotMatch(await click('tab:settings'),/Add to Home Screen/);
  assert.doesNotMatch(await click('install'),/Add to Home Screen/);
  navigator.standalone=false;
  window.matchMedia=query=>({matches:query==='(display-mode: standalone)'});
  assert.doesNotMatch(await click('tab:settings'),/Add to Home Screen/);
  window.matchMedia=()=>({matches:false});
  assert.match(await click('tab:settings'),/Add to Home Screen/);
});

test('one push availability note in Settings, with deadlines and interruption status still visible',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    const settings=await click('tab:settings');
    assert.match(settings,/Meal deadlines.*In-app only · No push notifications/);
    assert.equal(settings.match(/push/ig).length,1);
    const deadlines=await click('connection');
    assert.match(deadlines,/Breakfast.*Due <time>8:30 AM.*Missed/);
    assert.doesNotMatch(deadlines,/push|alert at/i);
    data.meals[0].pending=true;
    const overview=await click('tab:overview');
    assert.match(overview,/recording is waiting for analysis/);
    assert.doesNotMatch(overview,/push|Ring connection test|<small><\/small>/i);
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
  const {click,data}=diary('owner');
  data.ringTest={linked:true};
  const pages=[];
  for(const action of ['tab:overview','tab:diary','journal:events','tab:settings','camera']) pages.push(await click(action));
  data.meals[0].ate=true;
  pages.push(await click('tab:overview'));
  const used=new Set(Array.from(pages.join('').matchAll(/icons\.svg#([\w-]+)/g),m=>m[1]));
  const svg=readFileSync(new URL('../../web/assets/icons.svg',import.meta.url),'utf8');
  const symbols=Array.from(svg.matchAll(/<symbol id="([\w-]+)"/g),m=>m[1]);
  assert.deepEqual(symbols.sort(),[...used].sort());
});
