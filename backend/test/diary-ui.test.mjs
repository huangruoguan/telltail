import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';
import {blank,change} from '../diary.mjs';
import {headDownRule} from '../feeding.mjs';
import {defaultLimits} from '../budget.mjs';

// Exercise the real renderer and navigation without a session or network.
function diary(access,history={state:null,replaceState(value){this.state=value}},timers={}) {
  const source=readFileSync(new URL('../../web/app.js',import.meta.url),'utf8');
  const hint={textContent:''};
  const meter={style:{setProperty(k,v){this[k]=String(v)},removeProperty(k){delete this[k]}},
    classList:new Set()};
  meter.classList.remove=(...names)=>names.forEach(k=>meter.classList.delete(k));
  meter.classList.toggle=(k,on)=>on?meter.classList.add(k):meter.classList.delete(k);
  const content={style:{transform:''},animate(frames,options) {
    this.spring={frames,options,cancel:()=>{this.spring=null}};
    return this.spring;
  }};
  const handlers={},sheetHandlers={};
  const preview={innerHTML:'',replaceChildren(){this.innerHTML=''}};
  const form={dataset:{form:'preferences'},limitError:{},addEventListener(type,fn){this[type]=fn},
    rows:{},save:{},querySelector(selector) {
      if(selector==='.schedule-preview') return preview;
      if(selector==='#limit-error') return this.limitError;
      if(selector==='.meal-times') return this.rows;
      if(selector==='button[type="submit"]') return this.save;
      return {focus(){}};
    },
    fields:{mealId:['breakfast','lunch'],mealName:['Breakfast','Lunch'],mealTime:['08:00','13:00'],
      monitoring:'60',grace:'30',timeZone:'America/Los_Angeles'}};
  const app={close(){},showModal(){},addEventListener(name,fn){sheetHandlers[name]=fn},
    querySelector:selector=>({'main.content':content,'.pull-meter':meter,form}[selector]??hint),
    replaceChildren(){},removeAttribute(){}};
  const navigator={};
  const window={scrollY:0,addEventListener(name,fn){handlers[name]=fn},scrollTo(){},matchMedia:()=>({matches:false})};
  const location={origin:'https://test.example.org',search:'',reloads:0,reload(){this.reloads++}};
  const today='2026-12-31';
  const data={access,day:today,today,timeZone:'America/Los_Angeles',monitoring:'off',
    name:'Tuanz',schedule:{breakfast:480,lunch:780,monitoring:60,grace:30},cameras:[{id:'cam',name:'Tuanz Cam'}],selectedCamera:'cam',
    meals:[{id:'breakfast',name:'Breakfast',food:'EATING_DRY',opens:today+'T16:00:00Z',monitoringEnds:today+'T17:00:00Z',
      deadline:today+'T16:30:00Z',started:true,monitored:true,due:true},
      {id:'lunch',name:'Lunch',food:'EATING_DRY',opens:today+'T21:00:00Z',monitoringEnds:today+'T22:00:00Z',
        deadline:today+'T21:30:00Z',started:false,monitored:true,due:false}],
    visits:[{activity:'PASSING_BY',start:today+'T16:00:00Z',end:today+'T16:00:10Z',summary:'Cat passed.'}],
    otherEvents:['OTHER','OBJECT','HUMAN'].map((type,i)=>({
      type,at:today+'T16:0'+i+':00Z',complete:true,summary:'Private '+type+' <tag>'
    }))};
  const api={session:async()=>({signedIn:true}),read:async(day=today)=>({...data,day,otherEvents:day===today?data.otherEvents:[]})};
  const {act,boot}=runInNewContext(source.slice(source.indexOf('const app ='),source.lastIndexOf('boot();'))+
    '\nstate=data; ({act,boot})',{
    document:{querySelector:()=>app,getElementById:id=>id==='visit-track'?app.track:null,addEventListener(name,fn){handlers[name]=fn}},window,
    api,FormData:class extends FormData {constructor(target){
      super();
      for(const [key,values] of Object.entries(target.fields)) for(const value of [values].flat()) this.append(key,value);
    }},
    history,location,data,navigator,atob,clearTimeout(){},setTimeout(){},setInterval(){},...timers
  });
  const click=async (action,trigger)=>{await act(action,trigger);return app.innerHTML};
  const submit=()=>sheetHandlers.submit({preventDefault(){},target:form});
  return {click,boot,app,api,history,location,window,navigator,handlers,hint,content,meter,data,form,submit,preview};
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

test('Overview plots only the selected household day and leaves descriptions in Diary',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    data.visits=[
      ['2027-01-01T08:00:00Z','DRINKING'],
      ['2027-01-01T07:59:59Z','PASSING_BY'],
      ['2026-12-31T21:08:03Z','DRINKING'],
      ['2026-12-31T16:01:00Z','EATING_DRY'],
      ['2026-12-31T08:00:00Z','INVESTIGATING'],
      ['2026-12-31T07:59:59Z','EATING_WET']
    ].map(([start,activity])=>({activity,start,end:start,summary:'Diary detail'}));
    const html=await click('tab:overview');
    assert.match(html,/Visits <span class="count">4<.*id="visit-track"/);
    assert.deepEqual([...html.matchAll(/data-second="(\d+)" aria-label="[^"]* · (\w+)"/g)]
      .map(([,time,group])=>[Number(time),group]),[[0,'Other'],[28860,'Food'],[47283,'Water'],[86399,'Other']]);
    const axis=html.match(/class="visit-axis"[^>]*>(.*?)<\/div>/)[1];
    const ticks=[...axis.matchAll(/<span>(.*?)<\/span>/g)].map(([,label])=>label.replace(/<[^>]*>/g,''));
    assert.equal(ticks.length,25);
    assert.deepEqual(ticks.flatMap((label,i)=>label?[[i,label]]:[]),
      [[0,'12 AM'],[6,'6 AM'],[12,'12 PM'],[18,'6 PM'],[24,'12 AM']]);
    assert.match(html,/visit-totals.*Food <b>1<.*Water <b>1<.*Other <b>2</);
    assert.doesNotMatch(html,/Diary detail|Private|visit-row|close-up|Max rows/i);
    assert.match(await click('previous'),/Visits <span class="count">1<.*data-second="86399".*Food <b>1</);
    assert.match(await click('previous'),/Visits <span class="count">0<.*No visits recorded/);
    await click('today');
    const journal=await click('tab:diary');
    assert.match(journal,/visit-row.*Diary detail/);
    assert.doesNotMatch(journal,/visit-chart/);
  }
});

test('only cat visits contribute to chart markers, the heading and the paw total',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    // The fixture includes private HUMAN, OBJECT and OTHER events on this day.
    data.visits=[];
    const empty=await click('tab:overview');
    assert.match(empty,/Visits <span class="count">0<.*No visits recorded/);
    assert.doesNotMatch(empty,/visit-chart|Private/);

    const start=data.otherEvents[0].at;
    data.visits=[{start,activity:'OTHER'},{start,activity:'DRINKING'}];
    const mixed=await click('tab:overview');
    assert.match(mixed,/Visits <span class="count">2</);
    assert.equal(mixed.match(/class="visit-disc"/g).length,2);
    assert.match(mixed,/visit-totals.*Food <b>0<.*Water <b>1<.*Other <b>1</);

    // Even a misplaced private record or an unknown activity must not
    // fall through to the paw icon.
    data.visits.push({start,activity:'HUMAN'},{start,activity:'OBJECT'},{start,activity:'UNKNOWN'},...data.otherEvents);
    assert.equal(await click('tab:overview'),mixed);
  }
});

const bands=html=>Array.from(html.matchAll(/<rect x="(\d+)" width="(\d+)" height="1"\/>/g),
  ([,x,width])=>[Number(x),Number(width)]);

test('each meal shades its actual monitoring interval behind visits, independent of grace and the final visit',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    data.schedule.monitoring=300;
    data.meals[0].monitoringEnds=data.meals[1].opens;
    data.meals.push({...data.meals[0],id:'late',name:'Snack <&>',opens:'2027-01-01T07:35:00Z',
      monitoringEnds:'2027-01-01T08:00:00Z'});
    const html=await click('tab:overview');
    assert.match(html,/class="visit-plot"><svg class="visit-windows" viewBox="0 0 86400 1" preserveAspectRatio="none".*<\/svg><ol id="visit-track"/);
    assert.deepEqual(bands(html),[[28800,18000],[46800,3600],[84900,1500]]);
    assert.match(html,/Snack &lt;&amp;&gt; · 11:35 PM–12 AM/);
    assert.doesNotMatch(html,/<&>/);
    assert.equal(html.match(/class="visit-disc"/g).length,1);
    data.meals[0].deadline='2026-12-31T18:30:00Z';
    assert.deepEqual(bands(await click('tab:overview')),bands(html));
    data.meals[0].monitoringEnds='2026-12-31T16:01:00Z';
    assert.deepEqual(bands(await click('tab:overview'))[0],[28800,60]);
    data.visits=[];
    assert.doesNotMatch(await click('tab:overview'),/visit-windows/);
  }
});

test('the shaded intervals follow the household wall clock across skipped and repeated hours',async()=>{
  const {click,data}=diary('member');
  async function windowFor(day,opens,monitoringEnds) {
    data.day=day;
    data.visits[0].start=day+'T'+opens+'Z';
    data.meals=[{...data.meals[0],opens:data.visits[0].start,monitoringEnds:day+'T'+monitoringEnds+'Z'}];
    return bands(await click('tab:overview'));
  }
  assert.deepEqual(await windowFor('2026-03-08','09:30:00','10:30:00'),[[5400,1800],[10800,1800]]);
  assert.deepEqual(await windowFor('2026-11-01','08:30:00','09:30:00'),[[3600,3600]]);
  assert.deepEqual(await windowFor('2026-11-01','08:00:00','10:30:00'),[[3600,5400]]);
});

function chartPoint(second,group='other') {
  return {dataset:{second:String(second),group},style:{},firstElementChild:{style:{}}};
}
function chartTrack(app,width=340) {
  return app.track={width,style:{setProperty(name,value){this[name]=value}},
    getBoundingClientRect(){return {width:this.width}},children:[]};
}
function plotOverview({app,handlers},html) {
  const track=chartTrack(app);
  track.children=Array.from(html.matchAll(/data-group="(\w+)" data-second="(\d+)"/g),
    ([,group,second])=>chartPoint(second,group));
  handlers.resize();
  return track.children;
}

test('crowded visits keep food over water over paws, then favor newer visits of each kind',async()=>{
  const ui=diary('owner');
  const activities=['EATING_DRY','DRINKING','OTHER','PASSING_BY','DRINKING','EATING_WET',
    'INVESTIGATING','DRINKING','EATING_DRY','EATING_DRY','OTHER'];
  ui.data.visits=activities.map((activity,i)=>({activity,start:new Date(Date.UTC(2026,11,31,16,0,i)).toISOString()})).reverse();
  const points=plotOverview(ui,await ui.click('tab:overview'));
  // After the first four rows fill, water covers a paw and food covers the
  // remaining paw. The next paw stays behind water, even though it's newer.
  assert.deepEqual(points.map(p=>parseFloat(p.style.height)),[16,50,84,118,84,118,50,50,84,50,16]);
  const layers=points.map(p=>Number(p.firstElementChild.style.zIndex));
  assert.deepEqual(layers.map((_,i)=>i).sort((a,b)=>layers[b]-layers[a]),
    [9,8,5,0,7,4,1,10,6,3,2]);
  assert.ok(layers.every(layer=>layer>0));
});

test('the repeated fall-back hour uses local positions and real times within a category',async()=>{
  const ui=diary('owner');
  const {click,data}=ui;
  data.day='2026-11-01';
  data.visits=[{start:'2026-11-01T09:30:00Z',activity:'DRINKING'},
    {start:'2026-11-01T08:45:00Z',activity:'DRINKING'},
    {start:'2026-11-01T08:30:00Z',activity:'EATING_DRY'}];
  const html=await click('tab:overview');
  const [food,early,late]=plotOverview(ui,html);
  assert.equal(food.style.left,late.style.left);
  assert.ok(parseFloat(early.style.left)>parseFloat(late.style.left));
  assert.ok(Number(food.firstElementChild.style.zIndex)>Number(late.firstElementChild.style.zIndex));
  assert.ok(Number(late.firstElementChild.style.zIndex)>Number(early.firstElementChild.style.zIndex));
  assert.equal(data.visits[0].activity,'DRINKING');
});

test('the chart stacks from the bottom, reuses four rows, and reflows without shifting times',async()=>{
  const {click,app,handlers}=diary('owner');
  const track=chartTrack(app);
  const points=seconds=>track.children=seconds.map(s=>chartPoint(s));
  const heights=()=>track.children.map(p=>parseFloat(p.style.height));
  points([...Array(12).fill(28800),43200]);
  await click('tab:overview');
  assert.equal(track.style['--visit-size'],'29px');
  assert.deepEqual(heights(),[16,50,84,118,16,50,84,118,16,50,84,118,16]);
  assert.equal(track.children.at(-1).style.left,'50%');
  assert.equal(track.style.height,'147px');
  // Two hours later the bottom row is still occupied on a phone, but a
  // wide screen has room to bring the third visit back to the baseline.
  points([0,3600,7200,10800]);
  handlers.resize();
  assert.deepEqual(heights(),[16,50,84,16]);
  const positions=track.children.map(p=>p.style.left);
  track.width=500;
  handlers.resize();
  assert.deepEqual(heights(),[16,50,16,50]);
  assert.deepEqual(track.children.map(p=>p.style.left),positions);
});

test('routine meal watch modes have no Overview card or duplicate deadline shortcut',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    for(const mode of ['auto','off']) {
      data.monitoring=mode;
      if(role==='owner') data.analysis={mode,ready:true,used:120000,attempts:1};
      else data.selectedCamera=null;
      const html=await click('tab:overview');
      assert.match(html,/date-control.*Meals observed.*Meal plan.*Breakfast.*<h2>Visits /);
      assert.doesNotMatch(html,/Meal windows|segments|food-source|PETKIT|Dry food|View diary/);
      assert.doesNotMatch(html,/class="notice|data-action="analysis"|Meal watch|data-action="connection"|Deadlines|Shared diary/);
    }
  }
});

test('monitoring and spending warnings follow the date and precede the meals summary',async()=>{
  const {click,data}=diary('owner');
  data.meals[0].gap=true;
  data.analysis={used:51000000,attempts:3,mode:'off',ready:true,warning:true};
  const overview=await click('tab:overview');
  assert.match(overview,/<\/header><main[^>]*><div class="date-control".*data-action="analysis".*30-day spending warning · \$50.*data-action="meal:breakfast".*Breakfast check failed.*Meals observed/);
  assert.equal(overview.match(/class="notice/g).length,2);
  assert.doesNotMatch(overview,/\$51|30-day estimate/);
  assert.match(await click('analysis'),/AI settings.*GPT-6\.3 Astra.*Meal watch off.*3 \/ 15.*\$51\.00.*Costs and privacy.*Tuanz Cam.*OpenAI/);
  data.meals[0].gap=false;
  assert.match(await click('tab:overview'),/date-control.*30-day spending warning · \$50.*Meals observed/);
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
  data.analysis.mode=data.monitoring='auto';
  assert.match(await click('tab:settings'),/data-action="mode:off".*role="switch".*aria-checked="true"/);
  assert.doesNotMatch(await click('analysis'),/data-action="mode:/);
  data.analysis.busy=true;
  assert.match(await click('analysis'),/Meal watch on.*A recording is in progress/);
  assert.match(await click('tab:settings'),/data-action="mode:off"[^>]+aria-checked="true" >/);
});

test('a paused owner can resume directly, with one action and separate failures and skips',async()=>{
  const {click,data,api}=diary('owner');
  const sent=[];
  api.analysis=async(...args)=>sent.push(args);
  data.revision=8;
  data.meals[0].gap=true;
  data.analysis={mode:'off',version:'v1',reason:'authTimeout',paused:true,ready:true,attempts:9,used:840000,
    failedChecks:['authTimeout','paused','paused'].map((code,i)=>({
      at:data.day+'T16:'+['00:40','01:12','01:36'][i]+'Z',code,meal:'breakfast'}))};
  const overview=await click('tab:overview');
  assert.match(overview,/Breakfast check failed.*OpenAI sign-in timed out/);
  assert.doesNotMatch(overview,/3 checks failed|Missed Breakfast/);
  const panel=await click('analysis');
  assert.doesNotMatch(panel,/data-action="mode:/);
  assert.match(panel,/AI settings.*Meal watch paused for review.*Failed checks .*\(1\).*Skipped checks .*\(2\)/);
  assert.match(panel,/8:00 AM.*8:01:12 AM.*8:01:36 AM/);
  assert.doesNotMatch(panel,/Check one|one new recording|mode:once|The check timed out/);
  assert.equal(panel.match(/Skipped when Meal watch paused/g).length,2);
  const settings=await click('tab:settings');
  assert.deepEqual(settings.match(/data-action="mode:\w+"/g),['data-action="mode:auto"']);
  assert.match(settings,/data-action="mode:auto"[^>]+role="switch"[^>]+aria-checked="false" >/);
  await click('mode:once');
  assert.deepEqual(sent,[]);
  await click('mode:auto');
  assert.deepEqual(sent,[['auto','v1',8]]);
});

test('Meal watch is hidden for members in either state and owners cannot start while busy, unready or blocked',async()=>{
  const {click,data,api}=diary('owner');
  api.analysis=()=>assert.fail('disabled switch cannot start watching');
  for(const condition of [{ready:false},{busy:true},{blocked:'burst'},{blocked:'daily'},{blocked:'budget'}]) {
    data.analysis={mode:'off',paused:true,ready:true,reason:'credentials',used:0,attempts:0,...condition};
    assert.doesNotMatch(await click('analysis'),/data-action="mode:/);
    assert.match(await click('tab:settings'),/role="switch"[^>]*disabled/);
    await click('mode:auto');
  }
  const member=diary('member');
  member.data.analysis={mode:'off',ready:true,paused:true};
  member.api.analysis=()=>assert.fail('a member cannot change Meal watch');
  assert.doesNotMatch(await member.click('tab:settings'),/Meal watch|watch-row|mode:auto/);
  await member.click('mode:auto');
  member.data.analysis.mode='auto';
  assert.doesNotMatch(await member.click('tab:settings'),/Meal watch|watch-row|mode:off/);
  await member.click('mode:off');
});

test('member Overview shows coverage and missed-meal warnings without the owner’s controls or spending information',async()=>{
  const {click,data}=diary('member');
  data.selectedCamera=null;
  data.analysis={warning:true,reason:'credentials',blocked:'daily'};
  const meal=data.meals[0];
  Object.assign(meal,{alert:true,gap:true});
  const html=await click('tab:overview');
  assert.match(html,/date-control.*data-action="meal:breakfast".*Breakfast check failed.*Meals observed/);
  assert.doesNotMatch(html,/data-action="analysis"|camera|spending|limit reached|paused|Missed/i);
  meal.gap=false;
  assert.match(await click('tab:overview'),/date-control.*Missed Breakfast.*Meals observed/);
  meal.pending=true;
  assert.doesNotMatch(await click('tab:overview'),/notice|Missed/);
  meal.pending=false;
  meal.ate=true;
  assert.doesNotMatch(await click('tab:overview'),/notice|Missed/);
});

test('AI settings show real totals and save only versioned limits, independently of the switch',async()=>{
  const {click,api,data,form,submit}=diary('owner');
  const sent=[];
  data.revision=40;
  data.monitoring='auto';
  data.analysis={ready:true,mode:'auto',version:'v9',limits:defaultLimits,burstAttempts:3,burstUsed:420000,
    attempts:4,todayUsed:600000,weekAttempts:28,weekUsed:4540000,monthAttempts:83,used:10450000};
  api.limits=async(...args)=>sent.push(structuredClone(args));
  api.analysis=()=>assert.fail('editing limits must not toggle Meal watch');
  const settings=await click('tab:settings');
  const switchRow=settings.slice(settings.indexOf('class="setting watch-row"'),settings.indexOf('data-action="analysis"'));
  assert.match(switchRow,/Meal watch.*video and audio to OpenAI.*role="switch".*aria-checked="true"/);
  assert.doesNotMatch(switchRow,/chevron-right/);
  const panel=await click('analysis');
  assert.match(panel,/Last 4 hours.*3 \/ 12.*\$0\.42.*Today.*4 \/ 15.*\$0\.60.*Last 7 days.*28.*\$4\.54.*Last 30 days.*83.*\$10\.45 \/ \$80/);
  assert.match(panel,/Attempts per 4 hours.*name="burst"[^>]*min="1" max="60"[^>]*step="1" required value="12"/);
  assert.match(panel,/<form data-form="limits" aria-labelledby="limits-title"><h3 id="limits-title">Edit limits<\/h3>/);
  assert.doesNotMatch(panel,/<details[^>]*>.*?<form data-form="limits"/);
  assert.match(panel,/Edit limits.*name="daily".*value="15".*7-day warning.*name="weekWarnUSD".*value="12".*30-day warning.*name="warnUSD".*value="50".*30-day cutoff.*name="cutoffUSD".*value="80".*Save limits/);
  assert.doesNotMatch(panel,/data-action="mode:|role="switch"|undefined|NaN/);
  form.dataset.form='limits';
  form.fields={burst:'8',daily:'20',weekWarnUSD:'12',warnUSD:'12',cutoffUSD:'12'};
  const field=()=>({setAttribute(key,value){this[key]=value},focus(){this.focused=true}});
  form.elements={weekWarnUSD:field(),warnUSD:field()};
  await submit();
  assert.match(form.limitError.textContent,/7-day warning below the 30-day cutoff/);
  assert.equal(form.elements.weekWarnUSD['aria-invalid'],'true');
  assert.equal(form.elements.weekWarnUSD.focused,true);
  form.fields.weekWarnUSD='4';
  await submit();
  assert.match(form.limitError.textContent,/30-day warning below the 30-day cutoff/);
  assert.equal(form.elements.warnUSD['aria-invalid'],'true');
  assert.equal(form.elements.warnUSD.focused,true);
  assert.deepEqual(sent,[]);
  form.fields.cutoffUSD='16';
  await submit();
  assert.deepEqual(sent,[[{burst:8,daily:20,weekWarnUSD:4,warnUSD:12,cutoffUSD:16},'v9',40]]);
  const member=diary('member');
  member.data.analysis=data.analysis;
  member.api.limits=()=>assert.fail('members cannot configure usage');
  Object.assign(member.form,{fields:form.fields,dataset:form.dataset});
  await member.submit();
  assert.match(await member.click('tab:settings'),/AI settings.*Astra/);
  const readOnly=await member.click('analysis');
  assert.match(readOnly,/Today.*4 \/ 15.*\$0\.60.*Last 7 days.*28.*\$4\.54.*Last 30 days.*83.*\$10\.45 \/ \$80/);
  assert.match(readOnly,/Last 4 hours.*3 \/ 12.*\$0\.42/);
  assert.match(readOnly,/<fieldset class="view-only" disabled>.*name="burst".*name="daily".*name="weekWarnUSD".*name="warnUSD".*name="cutoffUSD".*<\/fieldset>/);
  assert.match(readOnly,/Only the owner can change these limits.*What counts as eating.*Costs and privacy/);
  assert.doesNotMatch(readOnly,/Save limits|Other events|Last result|Failed checks|Skipped checks|undefined|NaN/);
});

test('a burst block displays the release time for the owner and retains skipped history when capacity returns',async()=>{
  const {click,data}=diary('owner');
  Object.assign(data.meals[0],{gap:true,checkFailed:false,alert:true});
  data.analysis={ready:true,mode:'auto',limits:{...defaultLimits,daily:25},used:1200000,attempts:12,
    burstAttempts:12,burstUsed:1200000,blocked:'burst',burstNextAt:Date.parse('2026-12-31T20:01:15Z'),
    failedChecks:[{at:'2026-12-31T16:30:00Z',meal:'breakfast',code:'burst'}]};
  const overview=await click('tab:overview');
  assert.match(overview,/data-action="analysis".*4-hour limit reached/);
  assert.doesNotMatch(overview,/Spending limit reached|Daily limit reached|check failed|Missed Breakfast/);
  assert.match(await click('tab:settings'),/aria-checked="true".*AI settings.*4-hour limit reached/);
  const panel=await click('analysis');
  assert.match(panel,/Last 4 hours.*12 \/ 12.*Today.*12 \/ 25.*next attempt.*12:01:15 PM/);
  assert.doesNotMatch(panel,/Less than \$1|Failed checks|tomorrow/);
  const member=diary('member');
  member.data.analysis=data.analysis;
  assert.match(await member.click('analysis'),/Last 4 hours.*12 \/ 12.*4-hour limit reached/);
  assert.doesNotMatch(await member.click('analysis'),/next attempt|12:01:15 PM|Skipped checks/);
  assert.doesNotMatch(await member.click('tab:overview'),/4-hour limit reached/);
  data.analysis.burstNextAt=Date.parse('2027-01-01T08:10:14.850Z');
  assert.match(await click('analysis'),/tomorrow at 12:10:15 AM/);
  Object.assign(data.analysis,{blocked:null,burstAttempts:11,burstNextAt:undefined});
  assert.doesNotMatch(await click('tab:overview'),/class="notice|limit reached|check failed|Missed Breakfast/);
  assert.match(await click('analysis'),/Meal watch on.*11 \/ 12.*Skipped checks.*8:30 AM.*4-hour limit reached/);
});

test('both accounts see the seven-day warning in AI settings and only the owner gets an Overview notice',async()=>{
  const {click,data}=diary('owner');
  data.analysis={ready:true,mode:'auto',limits:{...defaultLimits,weekWarnUSD:4},
    attempts:2,weekUsed:4250000,used:6300000,weekWarning:true,warning:false};
  const overview=await click('tab:overview');
  assert.match(overview,/data-action="analysis".*7-day spending warning · \$4/);
  assert.doesNotMatch(overview,/30-day spending warning|limit reached|paused/);
  assert.doesNotMatch(await click('previous'),/spending warning/);
  assert.match(await click('tab:settings'),/AI settings.*7-day spending warning · \$4/);
  const panel=await click('analysis');
  assert.match(panel,/Meal watch on.*Last 7 days.*\$4\.25.*7-day spending warning · \$4/);
  assert.doesNotMatch(panel,/\$4\.25 \/|30-day spending warning/);
  const member=diary('member');
  member.data.analysis=data.analysis;
  assert.doesNotMatch(await member.click('tab:overview'),/spending warning|data-action="analysis"/);
  assert.match(await member.click('tab:settings'),/AI settings.*7-day spending warning · \$4/);
  assert.match(await member.click('analysis'),/7-day spending warning · \$4.*Usage limits/);
});

test('owner notices show both warnings with a daily cap and prioritize the spending cutoff',async()=>{
  const {click,data}=diary('owner');
  data.analysis={ready:true,mode:'auto',limits:{daily:20,weekWarnUSD:4,warnUSD:12,cutoffUSD:16},
    attempts:20,weekUsed:4800000,used:12800000,weekWarning:true,warning:true,blocked:'daily'};
  assert.match(await click('tab:overview'),/Daily limit reached.*7-day spending warning · \$4.*30-day spending warning · \$12/);
  assert.match(await click('analysis'),/20 \/ 20.*\$12\.80 \/ \$16.*7-day spending warning · \$4.*30-day spending warning · \$12.*midnight Pacific/);
  assert.match(await click('tab:settings'),/7-day and 30-day spending warnings/);
  data.analysis.blocked='budget';
  assert.doesNotMatch(await click('tab:overview'),/spending warning/);
  assert.match(await click('tab:settings'),/30-day cutoff reached/);
  assert.match(await click('analysis'),/Less than \$1 remains in the rolling 30-day budget/);
});

test('an owner warning opens the relevant meal, camera or watch controls',async()=>{
  const {click,data}=diary('owner');
  data.analysis={mode:'auto',ready:true};
  data.meals[0].gap=true;
  assert.match(await click('tab:overview'),/date-control.*data-action="meal:breakfast".*Breakfast check failed.*Meals observed/);
  data.meals[0].gap=false;
  data.selectedCamera=null;
  assert.match(await click('tab:overview'),/date-control.*data-action="camera".*No Ring camera selected.*Meals observed/);
  data.analysis.reason='cleanup';
  assert.match(await click('tab:overview'),/date-control.*data-action="analysis".*Meal watch paused for review.*Meals observed/);
});

test('a confirmed meal clears its failure card and explanation, including for old records',async()=>{
  const {click,data}=diary('owner');
  Object.assign(data.meals[0],{ate:true,basis:'headDown',gap:true});
  Object.assign(data.visits[0],{activity:'EATING_DRY',summary:'She ate at the tray.'});
  const detail=await click('meal:breakfast');
  assert.match(detail,/Ate.*She ate at the tray/);
  assert.doesNotMatch(detail,/head.down|Repeated food intake|failed|interrupt/i);
  assert.doesNotMatch(await click('tab:overview'),/class="notice|failed|interrupt/i);
  Object.assign(data.meals[0],{ate:false,gap:true});
  assert.match(await click('meal:breakfast'),/A recording check failed. This meal won’t be marked missed/);
});

test('failures stack with an independent missed meal and persist only on the selected day until eating',async()=>{
  const {click,api,data}=diary('owner');
  const yesterday='2026-12-30';
  const failedChecks=[
    {meal:'breakfast',at:yesterday+'T16:03:00Z',code:'api'},
    {meal:'breakfast',at:yesterday+'T16:08:00Z',code:'duration'}
  ];
  const breakfast={...data.meals[0],gap:true,alert:false};
  const lunch={...data.meals[1],alert:true,started:true,due:true};
  data.analysis={mode:'auto',ready:true,attempts:15,used:1000000,blocked:'daily',failedChecks:[]};
  api.read=async day=>day===yesterday?{...data,day,meals:[breakfast,lunch],
    analysis:{...data.analysis,failedChecks}}:data;
  const past=await click('previous');
  assert.match(past,/Dec 30.*2 checks failed for Breakfast.*8:08 AM.*Recording too long.*Missed Lunch.*Meals observed/);
  assert.equal(past.match(/class="notice/g).length,2);
  assert.doesNotMatch(past,/Daily limit reached|Missed Breakfast|partial/i);
  const detail=await click('meal:breakfast');
  assert.match(detail,/8:03 AM.*OpenAI rejected.*8:08 AM.*Recording too long/);
  assert.match(await click('meal:lunch'),/Missed/);
  const today=await click('today');
  assert.match(today,/Daily limit reached/);
  assert.doesNotMatch(today,/failed for Breakfast|Recording too long|Missed Lunch/);
  assert.match(await click('previous'),/2 checks failed for Breakfast.*Missed Lunch/);
  breakfast.ate=true;
  const recovered=await click('tab:overview');
  assert.match(recovered,/Missed Lunch.*Ate/);
  assert.doesNotMatch(recovered,/failed for Breakfast|Recording too long/);
  assert.doesNotMatch(await click('meal:breakfast'),/check failed|Recording too long/);
  assert.match(await click('analysis'),/Failed checks.*Dec 30.*8:03 AM.*OpenAI rejected.*8:08 AM.*Recording too long/);
});

test('owner dismissal changes only amber Overview cards, never the meal detail or AI histories',async()=>{
  const {click,data,api}=diary('owner');
  Object.assign(data.meals[0],{gap:true,checkFailed:true});
  Object.assign(data.meals[1],{started:true,due:true,alert:true});
  const at=data.day+'T16:03:00Z';
  data.analysis={mode:'auto',ready:true,used:12000000,attempts:15,blocked:'daily',weekWarning:true,failedChecks:[
    {at,meal:'breakfast',code:'motionMissing'},
    {at:data.day+'T16:09:00Z',meal:'breakfast',code:'download'},
    {at:data.day+'T16:10:00Z',meal:'breakfast',code:'daily'}
  ]};
  data.overview={hidden:[],actions:{system:'limits','meal:breakfast':'checks'}};
  const sent=[];
  api.dismissWarning=async(day,id)=>{
    sent.push([day,id]);
    if(id==='checks') return {...data,overview:{hidden:['meal:breakfast'],actions:{system:'limits'}}};
    // A response from the previous release must not recreate the extra section.
    return {...data,overview:{hidden:['meal:breakfast','daily','week'],actions:{}},
      analysis:{...data.analysis,dismissedWarnings:[
        {at,kind:'checks',name:'Breakfast',count:2},
        {at,kind:'daily',limit:15},{at,kind:'week',limit:12}
      ]}};
  };
  const before=await click('tab:overview');
  assert.match(before,/Daily limit reached.*7-day spending warning.*dismissWarning:limits.*2 checks failed for Breakfast.*dismissWarning:checks.*Missed Lunch/);
  assert.equal(before.match(/class="dismiss-warning"/g).length,2);
  assert.doesNotMatch(before.split('notice missed').at(-1),/dismissWarning/);
  await click('dismissWarning:lunch');
  const partial=await click('dismissWarning:checks');
  assert.doesNotMatch(partial,/checks failed for Breakfast/);
  assert.match(partial,/Daily limit reached.*Missed Lunch/);
  const after=await click('dismissWarning:limits');
  assert.doesNotMatch(after,/notice gap|dismissWarning|checks failed|limit reached|spending warning/);
  assert.match(after,/Missed Lunch/);
  assert.deepEqual(sent,[[data.day,'checks'],[data.day,'limits']]);
  assert.match(await click('meal:breakfast'),/Some checks failed.*wasn’t checked.*Couldn’t download.*Daily check limit reached/);
  const ai=await click('analysis');
  assert.match(ai,/7-day spending warning.*daily limit resets.*Failed checks.*wasn’t checked.*Couldn’t download.*Skipped checks.*Daily check limit reached/);
  assert.doesNotMatch(ai,/Dismissed warnings|2 checks failed for Breakfast|Dismissal only hides/);
});

test('members see shared dismissals after refresh, without controls or private history',async()=>{
  const {click,data,api,handlers}=diary('member');
  Object.assign(data.meals[0],{gap:true,checkFailed:true});
  data.overview={hidden:[],actions:{'meal:breakfast':'not-for-member'}};
  data.analysis={used:0,mode:'auto',ready:true,dismissedWarnings:[{kind:'pause',reason:'credentials'}]};
  api.dismissWarning=()=>assert.fail('a member must never request a dismissal');
  const before=await click('tab:overview');
  assert.match(before,/Breakfast check failed/);
  assert.doesNotMatch(before,/dismissWarning|not-for-member/);
  await click('dismissWarning:not-for-member');
  api.read=async()=>({...data,overview:{hidden:['meal:breakfast']}});
  await handlers.visibilitychange();
  await new Promise(resolve=>setImmediate(resolve));
  assert.doesNotMatch(await click('tab:overview'),/Breakfast check failed/);
  assert.doesNotMatch(await click('analysis'),/Dismissed warnings|OpenAI authorization/);
});

test('raising the daily limit removes the live card and keeps out-of-plan records in AI settings',async()=>{
  const {click,api,data,form,submit}=diary('owner');
  data.meals[0].ate=true;
  const at=data.day+'T19:30:00Z';
  data.analysis={mode:'auto',ready:true,version:'v1',limits:defaultLimits,attempts:15,used:1500000,blocked:'daily',
    failedChecks:[{at:data.day+'T17:15:00Z',code:'credentials'},{at,code:'daily'}],
    last:{at,status:'failed',code:'daily',cost:0}};
  const before=await click('tab:overview');
  assert.match(before,/Daily limit reached/);
  assert.equal(before.match(/class="notice/g).length,1);
  api.limits=async limits=>{
    assert.equal(limits.daily,25);
    data.analysis={...data.analysis,limits,version:'v2',blocked:null};
  };
  form.dataset.form='limits';
  form.fields={...defaultLimits,daily:25};
  await submit();
  const after=await click('tab:overview');
  assert.doesNotMatch(after,/notice|Recording check|limit reached|failed|skipped/i);
  assert.match(after,/Breakfast.*Ate/);
  const history=await click('analysis');
  assert.match(history,/Meal watch on.*15 \/ 25.*Last result.*Skipped.*Daily check limit reached.*\$0\.00/);
  assert.match(history,/Failed checks.*\(1\).*9:15 AM.*OpenAI authorization failed.*Skipped checks.*\(1\).*11:30 AM.*Daily check limit reached/);
});

test('a skip alone preserves incomplete coverage without a failure card or a missed verdict for either role',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    Object.assign(data.meals[0],{gap:true,checkFailed:false,alert:true});
    const at=data.day+'T16:04:00Z';
    data.analysis={mode:'auto',used:0,attempts:0,ready:true,failedChecks:[{meal:'breakfast',at,code:'budget'}]};
    for(const blocked of ['budget',null]) {
      data.analysis.blocked=blocked;
      const overview=await click('tab:overview');
      assert.doesNotMatch(overview,/check failed|checks skipped|Missed|Not yet/i);
      if(role==='owner' && blocked) assert.match(overview,/Spending limit reached/);
      else assert.doesNotMatch(overview,/class="notice/);
      const detail=await click('meal:breakfast');
      assert.match(detail,/Monitoring was incomplete.*won’t be marked missed/);
      assert.doesNotMatch(detail,/check failed|Meal watch was paused/);
      if(role==='member') assert.doesNotMatch(detail,/Spending|8:04 AM|budget/);
    }
  }
});

test('limit skips cannot mask a technical failure or inflate the number of failed checks',async()=>{
  const {click,data}=diary('owner');
  const meal=data.meals[0];
  Object.assign(meal,{gap:true,checkFailed:true});
  data.analysis={mode:'auto',ready:true,attempts:15,used:1500000,
    failedChecks:['daily','rateLimit','budget','paused','burst'].map((code,i)=>({
      at:data.day+'T16:0'+i+':00Z',meal:meal.id,code}))};
  const overview=await click('tab:overview');
  assert.match(overview,/Breakfast check failed.*8:01 AM.*OpenAI temporarily limited requests/);
  assert.doesNotMatch(overview,/checks failed for|limit reached|skipped|Missed Breakfast/);
  meal.ate=true;
  assert.doesNotMatch(await click('tab:overview'),/class="notice/);
  assert.match(await click('analysis'),/Failed checks.*\(1\).*temporarily limited requests.*Skipped checks.*\(4\)/);
});

test('only the owner gets failure reasons and untrusted reason codes render as neutral text',async()=>{
  for(const role of ['member','owner']) {
    const {click,data}=diary(role);
    data.meals[0].gap=true;
    data.analysis={mode:'auto',used:0,attempts:0,ready:true,failedChecks:[
      {meal:'breakfast',at:data.day+'T16:04:00Z',code:'credentials'}
    ]};
    const overview=await click('tab:overview');
    assert.match(overview,/Breakfast check failed/);
    if(role==='member') {
      assert.doesNotMatch(overview+await click('meal:breakfast'),/OpenAI|8:04 AM|credentials/);
    } else {
      assert.match(overview,/8:04 AM.*OpenAI authorization failed/);
      data.analysis.failedChecks[0].code='<script>secret';
      assert.doesNotMatch(await click('tab:overview'),/<script>|secret/);
    }
  }
});

test('both roles have the same Ring shortcut to the phone app or desktop site regardless of width',async()=>{
  for(const role of ['owner','member']) {
    const {click,navigator,window}=diary(role);
    window.innerWidth=390;
    navigator.userAgent='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15';
    const settings=await click('tab:settings');
    assert.match(settings,/Monitor\s1h · Grace\s30m/);
    assert.match(settings,/data-action="camera".*Ring camera.*Tuanz Cam.*<\/button><a class="ring-launch"/);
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
  }
});

function pullGesture() {
  const view=diary('owner');
  const {handlers,content}=view;
  const touch=(clientY,clientX=0)=>({target:{closest:()=>null},touches:[{clientX,clientY}],cancelable:true,
    preventDefault(){this.prevented=true}});
  const start=()=>handlers.touchstart(touch(0));
  const move=(y,x)=>{
    const e=touch(y,x);
    handlers.touchmove(e);
    return Boolean(e.prevented);
  };
  const end=()=>handlers.touchend();
  const settle=()=>content.spring?.onfinish();
  return {...view,start,move,end,settle};
}

test('pull to refresh ignores other gestures, reversing below the threshold and open dialogs',()=>{
  const {handlers,window,app,location,start,move,end,settle,content}=pullGesture();
  window.scrollY=80;
  start();window.scrollY=0;assert.equal(move(120),false);end();
  start();assert.equal(move(100,160),false);end();
  start();assert.equal(move(-20),false);move(100);end();
  start();move(120);handlers.touchcancel();end();settle();
  start();move(120);move(35);end();settle();
  start();move(120);handlers.touchstart({touches:[{},{}]});end();settle();
  app.open=true;start();assert.equal(move(120),false);end();
  assert.equal(content.style.transform,'');
  assert.equal(location.reloads,0);
});

test('the page follows a pull with increasing resistance and springs back before a single reload',async()=>{
  const {click,history,hint,meter,content,location,start,move,end,settle}=pullGesture();
  await click('tab:diary');
  await click('filter:water');
  await click('previous');
  const offset=()=>parseFloat(meter.style['--drop']);
  start();
  assert.equal(move(40),true);
  const first=offset();
  assert.ok(first>20 && first<40);
  assert.equal(hint.textContent,'Pull to refresh');
  assert.equal(meter.classList.has('ready'),false);
  move(80);
  const second=offset();
  assert.ok(second>first && second-first<first);
  assert.equal(meter.classList.has('ready'),true);
  assert.equal(hint.textContent,'Release to refresh');
  move(800);
  assert.ok(offset()>second && offset()<160);
  assert.equal(content.style.transform,'translate3d(0,'+meter.style['--drop']+',0)');
  move(80);
  assert.equal(offset(),second);
  assert.equal(location.reloads,0);
  end();end();
  assert.equal(location.reloads,0);
  assert.equal(content.spring.frames[0].transform,content.style.transform);
  assert.equal(content.spring.frames[1].transform,'translate3d(0,0,0)');
  assert.equal(meter.classList.has('visible'),false);
  settle();end();
  assert.equal(location.reloads,1);
  assert.equal(history.state.refreshView.section,'diary');
  assert.equal(history.state.refreshView.filter,'water');
  assert.equal(history.state.refreshView.day,'2026-12-30');
  assert.equal(content.style.transform,'');
  assert.equal(hint.textContent,'');
});

test('an interrupted spring cannot refresh a different view',async()=>{
  const {click,content,location,start,move,end}=pullGesture();
  start();move(90);end();
  const old=content.spring;
  await click('tab:settings');
  old.onfinish();
  assert.equal(content.style.transform,'');
  assert.equal(location.reloads,0);
});

test('reduced motion keeps the prompt and refresh gesture without displacement or delay',()=>{
  const {window,hint,content,location,start,move,end}=pullGesture();
  window.matchMedia=()=>({matches:true});
  start();move(79);
  assert.equal(hint.textContent,'Pull to refresh');
  end();
  assert.equal(location.reloads,0);
  start();move(80);
  assert.equal(content.style.transform,'');
  assert.equal(hint.textContent,'Release to refresh');
  end();
  assert.equal(location.reloads,1);
  assert.equal(content.spring,undefined);
});

test('owners see real Ring connection steps and never see recording checks from stale responses',async()=>{
  const {data,click,api,boot,app}=diary('owner');
  data.cameras=[];
  data.ringTest={linked:false};
  assert.match(await click('camera'),/>Ring camera<\/h2>.*Ring Appstore/);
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
      assert.equal(body.match(/<section class="panel/g).length,1);
      const rows=[...body.matchAll(/<b>([^<]+)<\/b>/g)].map(m=>m[1]);
      assert.deepEqual(rows,['Meal plan','Notifications','Ring camera',...(role==='owner'?['Meal watch']:[]),'AI settings','Household','About Telltail','Sign out']);
      assert.match(body,/class="ring-launch"/);
      for(const destination of ['preferences','notifications','camera','analysis','household','about','logout']) {
        const entry=body.match(new RegExp('<button[^>]*data-action="'+destination+'"[^>]*>'))[0];
        assert.doesNotMatch(entry,/disabled/);
      }
      assert.doesNotMatch(body,/Meal deadlines|data-action="connection"|What counts as eating/);
      assert.doesNotMatch(body,/Home Screen|data-action="install"|data-action="account"|Account and privacy|Profile|Meal diary|class="avatar"/);
      assert.match(html,/data-action="account".*aria-label="Account"/);
    }
    assert.match(await click('about'),/About Telltail.*<theme-player>/);
    assert.match(await click('account'),/Account &amp; privacy.*Sign out/);
    if(role==='owner') {
      api.household=async()=>({members:[],limit:8});
      const household=await click('household');
      assert.match(household,/read cat visits.*selected camera, AI usage and limits.*Other events stay private.*1 of 8.*Review access/);
      assert.doesNotMatch(household,/Tuanz|Stop sharing/);
    } else {
      api.household=async command=>{
        assert.equal(command,undefined);
        return {member:{email:'member@example.test'}};
      };
      const household=await click('household');
      assert.match(household,/Shared with.*member@example.test/);
      assert.doesNotMatch(household,/Stop sharing|Review access|data-form="share"/);
      assert.doesNotMatch(await click('account'),/edit its meal plan/);
    }
  }
});

test('the owner reviews the exact person selected in a full household and can refill a vacancy',async()=>{
  const {api,app,click,form,submit}=diary('owner');
  const members=Array.from({length:7},(_,i)=>({id:'id-'+i,email:'person'+i+'@gmail.com'}));
  const writes=[];
  api.household=async command=>{
    if(command) {
      writes.push({...command});
      if(command.action==='remove') members.splice(members.findIndex(m=>m.id===command.id),1);
      else members.push({id:'fresh',email:command.email});
    }
    return {members,limit:8};
  };
  const full=await click('household');
  assert.match(full,/8 of 8.*person0@gmail.com.*person6@gmail.com.*household is full/);
  assert.equal(full.match(/data-action="stopSharing:/g).length,7);
  assert.doesNotMatch(full,/Review access|Their Gmail address/);
  const row={closest:()=>({querySelector:()=>({textContent:members[3].email})})};
  const review=await click('stopSharing:id-3',row);
  assert.match(review,/person3@gmail.com.*name="id" value="id-3".*Remove access.*Cancel/);
  assert.doesNotMatch(review,/person0@gmail.com/);
  await click('household');
  assert.deepEqual(writes,[]);
  await click('stopSharing:id-3',row);
  app.open=true;
  form.dataset.form='household';
  form.fields={id:'id-3'};
  await submit();
  assert.match(app.innerHTML,/Access removed.*7 of 8.*Review access/);
  assert.doesNotMatch(app.innerHTML,/person3@gmail.com|household is full/);
  form.fields={email:'new@gmail.com'};
  form.dataset.form='share';
  await submit();
  assert.match(app.innerHTML,/Share this diary.*new@gmail.com.*Share diary/);
  assert.equal(writes.length,1);
  form.dataset.form='household';
  await submit();
  assert.match(app.innerHTML,/Diary shared.*8 of 8.*new@gmail.com/);
  assert.deepEqual(writes,[{action:'remove',id:'id-3'},{action:'share',email:'new@gmail.com'}]);
});

test('a stale sharing request refreshes the roster and never repeats the write',async()=>{
  const {api,app,form,submit}=diary('owner');
  const commands=[];
  api.household=async command=>{
    commands.push(command?.action);
    if(command) throw Object.assign(Error('This person already has access.'),{status:409});
    return {limit:8,members:[{id:'fresh',email:'person@gmail.com'}]};
  };
  app.open=true;
  form.dataset.form='household';
  form.fields={email:'person@gmail.com'};
  await submit();
  assert.deepEqual(commands,['share',undefined]);
  assert.match(app.innerHTML,/already has access.*2 of 8.*person@gmail.com.*Review access/);
});

test('everyone can opt in from a tap and only the owner sees the household switch and test button',async()=>{
  for(const role of ['owner','member']) {
    const {api,window,navigator,click,app}=diary(role);
    let reads=0,asks=0;
    api.notifications=async command=>{
      assert.equal(command,undefined);reads++;
      return {missedMeals:false,deviceCount:0,registered:false,householdAlerts:true};
    };
    window.Notification={permission:'default',requestPermission:async()=>{
      asks++;window.Notification.permission='denied';return 'denied';
    }};
    window.PushManager={};
    navigator.serviceWorker={};
    const body=await click('notifications');
    assert.equal(body.match(/role="switch"/g)?.length,role==='owner'?3:2);
    assert.equal(body.includes('Household alerts'),role==='owner');
    assert.match(body,/aria-label="Missed meals"[^>]*aria-checked="false" >/);
    assert.match(body,/aria-label="Camera connection"[^>]*aria-checked="false" >/);
    assert.doesNotMatch(body,/Only the household owner/);
    if(role==='owner') assert.match(body,/data-action="testNotification"[^>]*disabled>.*Send test notification/);
    else assert.doesNotMatch(body,/testNotification|send a test|Send test notification|test-result/);
    assert.equal(reads,1);
    assert.equal(asks,0);
    app.open=true;
    app.querySelector=()=>null;
    if(role==='member') await click('householdAlerts:off');
    await click('testNotification');
    await click('missed:on');
    assert.equal(asks,1);
    assert.match(app.innerHTML,/aria-checked="false" disabled.*Allow notifications/);
    assert.equal(reads,2);
  }
});

test('blocking OS notifications still lets an enrolled device release its slot',async()=>{
  const {api,window,navigator,app,click}=diary('member');
  const commands=[];
  api.notifications=async command=>{
    if(command) commands.push(command.action);
    return {registered:!command,missedMeals:!command,deviceCount:command?0:1};
  };
  window.Notification={permission:'denied',requestPermission:()=>assert.fail('unexpected prompt')};
  window.PushManager={};
  navigator.serviceWorker={getRegistration:async()=>undefined};
  app.open=true;
  app.querySelector=()=>null;
  const initial=await click('notifications');
  assert.match(initial,/aria-label="Missed meals"[^>]*aria-checked="true" >.*Allow notifications/);
  await click('missed:off');
  assert.match(app.innerHTML,/aria-checked="false" disabled/);
  await click('missed:on');
  assert.deepEqual(commands,['disable']);
});

test('an enrolled member sees the device toggle without test prompts, even when paused',async()=>{
  const {api,window,navigator,app,click,data}=diary('member');
  api.notifications=async command=>{
    assert.equal(command,undefined);
    return {missedMeals:true,registered:true,deviceCount:1,paused:false};
  };
  window.Notification={permission:'granted'};
  window.PushManager={};
  navigator.serviceWorker={getRegistration:async()=>({pushManager:{getSubscription:async()=>({})}})};
  app.open=true;
  for(const mode of ['off','auto']) {
    data.monitoring=mode;
    const html=await click('notifications');
    assert.match(html,/aria-label="Missed meals"[^>]*aria-checked="true"/);
    assert.doesNotMatch(html,/test|Household alerts|Enable on this device/i);
    await click('testNotification');
  }
});

test('one switch enrolls and removes only this browser for both owner and member',async()=>{
  for(const role of ['owner','member']) {
    const {api,window,navigator,click,app}=diary(role);
    // A pre-upgrade server may still report an account preference on a new device.
    const commands=[],prefs={missedMeals:true,registered:false,deviceCount:1,householdAlerts:true};
    api.notifications=async command=>{
      if(command) {
        commands.push(JSON.parse(JSON.stringify(command)));
        if(command.action==='prepare') return {publicKey:'AQI'};
        if(command.action==='enable') prefs.registered=true;
        if(command.action==='disable') prefs.registered=false;
        if(command.action==='household') prefs.householdAlerts=command.enabled;
      }
      return prefs;
    };
    let asks=0,subscribes=0,removals=0,sub=null;
    window.Notification={permission:'default',async requestPermission(){
      asks++;
      assert.deepEqual(commands,[]);
      return this.permission='granted';
    }};
    window.PushManager={};
    const pushManager={
      getSubscription:async()=>sub,
      async subscribe({userVisibleOnly,applicationServerKey}) {
        subscribes++;
        assert.equal(userVisibleOnly,true);
        assert.deepEqual([...applicationServerKey],[1,2]);
        return sub={options:{applicationServerKey},toJSON:()=>({endpoint:'synthetic'}),
          async unsubscribe(){removals++;sub=null}};
      }
    };
    navigator.serviceWorker={getRegistration:async()=>({active:{},pushManager})};
    const html=await click('notifications');
    assert.match(html,/Alert me on this device.*aria-label="Missed meals"[^>]*aria-checked="false"/);
    assert.doesNotMatch(html,/Enable on this device|Reconnect this device|Disconnect this device|personal:/);
    assert.equal(asks+subscribes+commands.length,0);
    app.open=true;
    app.querySelector=()=>null;
    await Promise.all([click('missed:on'),click('missed:on')]);
    assert.deepEqual(commands.splice(0),[{action:'prepare'},{action:'enable',topic:'missedMeals',publicKey:'AQI',subscription:{endpoint:'synthetic'}}]);
    assert.equal(asks,1);
    assert.equal(subscribes,1);
    assert.match(app.innerHTML,/aria-label="Missed meals"[^>]*aria-checked="true"/);
    assert.doesNotMatch(app.innerHTML,/Enable on this device|Reconnect this device|Disconnect this device/);
    assert.equal(app.innerHTML.includes('Send test notification'),role==='owner');
    if(role==='owner') {
      await click('householdAlerts:off');
      assert.deepEqual(commands.shift(),{action:'household',enabled:false});
      assert.match(app.innerHTML,/aria-label="Household alerts"[^>]*aria-checked="false".*aria-label="Missed meals"[^>]*aria-checked="true"/);
    }
    await click('missed:off');
    assert.match(app.innerHTML,/aria-label="Missed meals"[^>]*aria-checked="false"/);
    assert.deepEqual(commands.splice(0),[{action:'disable',topic:'missedMeals'}]);
    assert.equal(removals,1);
    assert.equal(sub,null);
    await click('missed:on');
    assert.equal(asks,1);
    assert.equal(subscribes,2);
    assert.match(app.innerHTML,/aria-label="Missed meals"[^>]*aria-checked="true"/);
    assert.equal(prefs.householdAlerts,role!=='owner');
  }
});

test('app startup and Notifications reconcile an existing push subscription without requesting permission',async()=>{
  for(const role of ['owner','member']) {
    const {api,window,navigator,click,app,boot}=diary(role);
    const commands=[];
    let removed=0,match=true,disconnect=false;
    api.notifications=async command=>{
      commands.push(command.action);
      assert.equal(command.subscription.endpoint,'synthetic');
      return {missedMeals:match,registered:match,deviceCount:Number(match),disconnect};
    };
    window.Notification={permission:'granted',requestPermission:()=>assert.fail('unexpected permission prompt')};
    window.PushManager={};
    navigator.serviceWorker={getRegistration:async()=>({pushManager:{
      subscribe:()=>assert.fail('unexpected enrollment'),getSubscription:async()=>({
        toJSON:()=>({endpoint:'synthetic'}),unsubscribe:async()=>{removed++}
      })
    }})};
    await boot();
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(commands,['sync']);
    assert.match(await click('notifications'),/aria-checked="true".*Manage devices/);
    assert.equal(removed,0);
    match=false;
    await click('notifications');
    assert.match(app.innerHTML,/aria-checked="false"/);
    assert.doesNotMatch(app.innerHTML,/Manage devices/);
    assert.equal(removed,0);
    disconnect=true;
    await click('notifications');
    assert.equal(removed,1);
    assert.ok(commands.every(action=>action==='sync'));
  }
});

test('an unsupported local push subscription does not block managing existing devices',async()=>{
  const {api,window,navigator,click}=diary('member');
  window.Notification={permission:'granted'};
  window.PushManager={};
  navigator.serviceWorker={getRegistration:async()=>({pushManager:{getSubscription:async()=>({
    toJSON:()=>({endpoint:'unsupported'})
  })}})};
  api.notifications=async command=>{
    if(!command) return {registered:false,deviceCount:2};
    assert.equal(command.action,'sync');
    throw Object.assign(Error('Unsupported'),{status:422});
  };
  assert.match(await click('notifications'),/aria-checked="false".*Manage devices<span>2/);
});

test('remote removal requires confirmation, handles stale lists and never unsubscribes this browser',async()=>{
  for(const role of ['owner','member']) {
    const {api,window,navigator,click,app}=diary(role);
    const commands=[],devices=[{label:'iPhone',current:true,id:'here',addedAt:Date.UTC(2026,11,31),missedMeals:false,cameraConnection:true},
      {label:'Mac',current:false,id:'away',addedAt:Date.UTC(2026,11,30)}];
    let removed=0;
    window.Notification={permission:'granted'};
    window.PushManager={};
    navigator.serviceWorker={getRegistration:async()=>({pushManager:{getSubscription:async()=>({
      unsubscribe:async()=>{removed++}
    })}})};
    api.notifications=async command=>{
      commands.push(command.action);
      if(command.action==='remove') {
        assert.equal(command.id,'away');
        if(devices.length===1) throw Object.assign(Error('List changed'),{status:409});
        devices.pop();
      }
      return {devices,limit:5,removedCurrent:false};
    };
    app.open=true;
    const view=await click('manageDevices');
    assert.match(view,/Manage devices.*2 of 5.*iPhone.*This device.*Camera connection.*Mac.*Missed meals.*reviewDevice:away/);
    const trigger={closest:()=>({querySelector:s=>s==='em'?null:{textContent:s==='b'?'Mac':'Added Dec 29'}})};
    assert.match(await click('reviewDevice:away',trigger),/Remove device\?.*Mac.*Remove device.*Cancel/);
    assert.deepEqual(commands,['devices']);
    assert.match(await click('removeDevice:away'),/Device removed.*1 of 5/);
    assert.doesNotMatch(app.innerHTML,/Mac/);
    assert.match(await click('removeDevice:away'),/List changed.*1 of 5/);
    assert.deepEqual(commands,['devices','remove','remove','devices']);
    assert.equal(removed,0);
  }
});

test('a missing local subscription can be repaired with the same switch and failed enrollment leaves it off',async()=>{
  const {api,window,navigator,click,app}=diary('member');
  let created=0,removed=0;
  const commands=[];
  api.notifications=async command=>{
    if(!command) return {registered:true,missedMeals:true};
    commands.push(command.action);
    if(command.action==='prepare') return {publicKey:'AQI'};
    throw Object.assign(Error('Turn off Missed meals on another device.'),{status:409});
  };
  window.Notification={permission:'granted',requestPermission:()=>assert.fail('already granted')};
  window.PushManager={};
  navigator.serviceWorker={getRegistration:async()=>({active:{},pushManager:{
    getSubscription:async()=>null,async subscribe(){
      created++;
      return {toJSON:()=>({endpoint:'synthetic'}),async unsubscribe(){removed++}};
    }
  }})};
  const html=await click('notifications');
  assert.match(html,/aria-label="Missed meals"[^>]*aria-checked="false".*Turn on Missed meals again/);
  assert.equal(commands.length+created,0);
  app.open=true;
  app.querySelector=()=>null;
  await click('missed:on');
  assert.deepEqual(commands,['prepare','enable']);
  assert.equal(created,1);
  assert.equal(removed,1);
  assert.match(app.textContent,/Turn off Missed meals on another device/);
  assert.match(app.innerHTML,/aria-checked="false"/);
});

test('a notification test upgrades the existing worker and checks the subscription before one explicit request',async()=>{
  const {api,window,navigator,app,click,location}=diary('owner');
  const label={},feedback={},error={},commands=[];
  const send={disabled:false,isConnected:true,querySelector:()=>label};
  app.querySelector=s=>s==='#error'?error:s==='#test-result'?feedback:send;
  window.Notification={permission:'granted',requestPermission:()=>assert.fail('must not prompt')};
  window.PushManager={};
  let upgrade=false,sub={},outcome='accepted',requests=0;
  const reg={
    active:{scriptURL:location.origin+'/sw.js',state:'activated'},
    pushManager:{getSubscription:async()=>sub}
  };
  navigator.serviceWorker={getRegistration:async()=>reg,async register(path,options){
    requests++;
    assert.equal(path,'/sw.js?push=camera-v2');
    assert.equal(options.scope,'/');
    assert.equal(options.updateViaCache,'none');
    if(!upgrade) throw Error('unavailable');
    reg.installing=new EventTarget();
    Object.assign(reg.installing,{state:'installing',scriptURL:location.origin+path});
    return reg;
  }};
  api.notifications=async command=>{
    if(!command) return {missedMeals:true,registered:outcome!=='expired',deviceCount:1,householdAlerts:true};
    commands.push(JSON.stringify(command));
    return {outcome};
  };
  const body=await click('notifications');
  assert.match(body,/data-action="testNotification"[^>]*>.*Send test notification.*Meal watch is paused/);
  assert.doesNotMatch(body,/disabled/);
  app.open=true;
  sub=null;
  await click('testNotification');
  assert.match(error.textContent,/No test was sent/);
  assert.equal(send.disabled,false);
  upgrade=true;
  const preparing=click('testNotification');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(send.disabled,true);
  assert.equal(label.textContent,'Preparing…');
  assert.deepEqual(commands,[]);
  reg.active=reg.installing;
  reg.installing=null;
  reg.active.state='activated';
  reg.active.dispatchEvent(new Event('statechange'));
  await preparing;
  assert.match(app.innerHTML,/aria-label="Missed meals"[^>]*aria-checked="false".*Turn on Missed meals again/);
  assert.deepEqual(commands,[]);
  sub={endpoint:'never-sent-by-client',async unsubscribe(){sub=null}};
  await click('notifications');
  await Promise.all([click('testNotification'),click('testNotification')]);
  assert.deepEqual(commands,['{"action":"test"}']);
  assert.match(feedback.textContent,/Test sent/);
  assert.equal(label.textContent,'Send test notification');
  assert.equal(send.disabled,false);
  const normal=api.notifications;
  api.notifications=async command=>{
    if(command) throw Object.assign(Error('Device expired'),{status:410});
    throw Error('offline');
  };
  await click('testNotification');
  assert.match(error.textContent,/Reopen Notifications/);
  assert.equal(send.disabled,false);
  api.notifications=normal;
  for(const [status,reason] of [['authorization',/sign-in/],['rejected',/rejected/],['unconfirmed',/confirm/],['expired',/expired/]]) {
    outcome=status;
    await click('testNotification');
    assert.match(error.textContent,reason);
    assert.equal(feedback.textContent,'');
  }
  assert.equal(sub,null);
  assert.equal(requests,2);
  assert.match(app.innerHTML,/aria-label="Missed meals"[^>]*aria-checked="false".*testNotification"[^>]*disabled/);
});

test('a delayed worker cannot send a test after timeout or after leaving Notifications',async()=>{
  for(const cancel of ['timeout','close']) {
    let timeout,read=0,sent=0;
    const {api,window,navigator,app,click,location}=diary('owner',undefined,{
      setTimeout(fn,ms){if(ms===8000) timeout=fn}
    });
    const send={disabled:false,isConnected:true,querySelector:()=>({})},error={};
    app.querySelector=s=>s==='#error'?error:s==='#test-result'?{}:send;
    window.Notification={permission:'granted'};
    window.PushManager={};
    const worker=Object.assign(new EventTarget(),{state:'installed',scriptURL:location.origin+'/sw.js?push=camera-v2'});
    const reg={active:{state:'activated',scriptURL:location.origin+'/sw.js'},waiting:worker,
      pushManager:{async getSubscription(){read++;return {}}}};
    navigator.serviceWorker={getRegistration:async()=>reg};
    api.notifications=async command=>{if(command)sent++;return {missedMeals:true,registered:true,deviceCount:1,householdAlerts:true}};
    await click('notifications');
    assert.equal(read,1);
    read=0;
    app.open=true;
    const preparing=click('testNotification');
    await new Promise(resolve=>setImmediate(resolve));
    if(cancel==='timeout') {
      timeout();
      await preparing;
      assert.match(error.textContent,/No test was sent/);
    } else app.open=false;
    reg.active=worker;
    worker.state='activated';
    worker.dispatchEvent(new Event('statechange'));
    await preparing;
    assert.equal(read,0);
    assert.equal(sent,0);
    assert.equal(send.disabled,false);
  }
});

test('members can inspect the selected Ring camera and sharing but cannot run a settings command',async()=>{
  const {click,data,api,form,submit}=diary('member');
  data.cameras.push({id:'option-2',name:'Example <Door>'});
  data.ringTest={linked:true,lastMotion:data.visits[0].start};
  data.analysis={ready:true,mode:'auto',attempts:0,used:0,limits:defaultLimits};
  const calls=[];
  for(const method of ['settings','confirmRing','cancelRing','refreshRing','limits','analysis','signOut'])
    api[method]=async()=>calls.push(method);
  api.household=async command=>{
    calls.push(command?'change-sharing':'read-sharing');
    return {member:{email:'member@example.test'}};
  };
  const camera=await click('camera');
  assert.match(camera,/Ring camera.*selected-camera.*Tuanz Cam/);
  assert.doesNotMatch(camera,/form|input|Example|None|Save selection|Manage access|Refresh shared|refreshRing|Last motion|Meal watch/);
  data.selectedCamera=null;
  const none=await click('camera');
  assert.match(none,/No camera selected/);
  assert.doesNotMatch(none,/Tuanz Cam|Example|Manage access|Refresh shared/);
  const shared=await click('household');
  assert.match(shared,/member@example.test/);
  assert.doesNotMatch(shared,/Stop sharing|Review access/);
  for(const action of ['confirmRing:forged','cancelRing','refreshRing','mode:auto','mode:off','stopSharing:forged'])
    await click(action);
  for(const name of ['preferences','limits','camera','share','household']) {
    form.dataset.form=name;
    await submit();
  }
  assert.deepEqual(calls,['read-sharing']);
  assert.match(await click('calendar'),/Choose a day.*View day/);
  await click('logout');
  assert.deepEqual(calls,['read-sharing','signOut']);
});

test('Meal plan preserves the existing name and the owner and member permission split',async()=>{
  for(const role of ['owner','member']) {
    const {click,data,api,form,submit}=diary(role);
    data.name='Saved profile';
    const html=await click('preferences');
    assert.match(html,/>Meal plan<\/h2>.*Breakfast.*Lunch.*Monitoring period.*Grace period/);
    assert.equal(html.match(/>Meal plan</g).length,1);
    assert.doesNotMatch(html,/Saved profile|Cat’s name|name="name"|Profile/);
    assert.match(html,/Home time zone.*name="timeZone".*America\/Los_Angeles/);
    if(role==='member') {
      assert.match(html,/<fieldset class="view-only" disabled>.*Home time zone.*View only.*schedule-preview.*<\/fieldset>/);
      assert.doesNotMatch(html,/schedule-note|Saving updates|Only the owner can edit|GPT costs|Save changes|Add meal|Remove meal/);
    } else {
      assert.doesNotMatch(html,/view-only/);
      assert.match(html,/schedule-note.*Saving updates.*GPT costs.*Save changes/);
    }
    let saved;
    api.settings=async(day,revision,command)=>{saved=structuredClone(command);return data};
    Object.assign(form.fields,{name:'Unwanted edit',timeZone:'UTC',mealTime:['08:00','14:15'],monitoring:'90',grace:'45'});
    submit();
    const schedule={meals:[{id:'breakfast',name:'Breakfast',start:480},{id:'lunch',name:'Lunch',start:855}],monitoring:90,grace:45};
    if(role==='member') assert.equal(saved,undefined);
    else {
      assert.deepEqual(saved,{action:'preferences',name:data.name,timeZone:'UTC',schedule});
      const d={...blank(),name:data.name};
      change(d,saved,12345);
      assert.equal(d.name,data.name);
      schedule.meals[1].since=12345;
      assert.deepEqual(d.schedule,schedule);
    }
  }
});

test('each serving has its own editable row and keeps monitoring separate from grace',async()=>{
  for(const role of ['owner','member']) {
    const {data,form,click,preview}=diary(role);
    Object.assign(data.schedule,{breakfast:360,monitoring:300,grace:60});
    Object.assign(form.fields,{mealTime:['06:00','13:00'],monitoring:'300',grace:'60'});
    const html=await click('preferences');
    assert.equal(html.match(/<li class="meal-edit">/g).length,2);
    assert.doesNotMatch(html,/<input name="mealName"/);
    const pickers=[...html.matchAll(/<select name="mealName"[^>]*>(.*?)<\/select>/g)];
    assert.equal(pickers.length,2);
    for(const [,choices] of pickers)
      assert.deepEqual([...choices.matchAll(/<option[^>]*>([^<]+)<\/option>/g)].map(m=>m[1]),['Breakfast','Lunch','Supper','Snack']);
    assert.match(html,/Meal type 1.*selected>Breakfast.*Meal time 1.*06:00.*selected>Lunch.*13:00/);
    if(role==='owner') assert.match(html,/Remove meal 1.*Remove meal 2.*Add meal/);
    assert.match(preview.innerHTML,/Breakfast.*6–11 AM.*7:00 AM.*Lunch.*1–6 PM.*2:00 PM/);
    if(role==='member') {
      assert.equal(form.input,undefined);
      assert.equal(form.save.disabled,undefined);
      await click('addMeal');
      await click('removeMeal:0');
      assert.equal(form.rows.innerHTML,undefined);
      continue;
    }
    form.fields.mealTime[1]='10:59';
    form.input();
    assert.match(preview.innerHTML,/overlap/);
    assert.equal(form.save.disabled,true);
    form.fields.mealTime[1]='11:00';
    form.input();
    assert.match(preview.innerHTML,/Lunch.*11 AM–4 PM/);
    assert.equal(form.save.disabled,false);
    form.fields.mealTime[0]='';
    form.input();
    assert.match(preview.innerHTML,/Choose a meal and a time/);
  }
});

test('adding, deleting and sorting meal rows preserves identity and sends only valid plans',async()=>{
  const {form,click,preview,api,submit}=diary('owner');
  let saved;
  api.settings=async(day,revision,command)=>{saved=structuredClone(command);return diary('owner').data};
  await click('preferences');
  await click('removeMeal:0');
  assert.match(form.rows.innerHTML,/Lunch.*Remove meal 1" disabled/);
  assert.doesNotMatch(form.rows.innerHTML,/selected>Breakfast/);
  await click('addMeal');
  assert.match(form.rows.innerHTML,/selected>Breakfast.*selected>Lunch.*Meal type 3.*selected>Supper.*Meal time 3/);
  form.fields.mealId.push('');
  form.fields.mealName.push('Snack');
  form.fields.mealTime.push('23:01');
  submit();
  assert.match(preview.innerHTML,/Snack.*midnight/);
  assert.equal(saved,undefined);
  form.fields.mealTime[2]='10:15';
  form.input();
  assert.match(preview.innerHTML,/Breakfast.*Snack.*10:15–11:15 AM.*10:45 AM.*Lunch/);
  submit();
  assert.deepEqual(saved.schedule.meals,[{id:'breakfast',name:'Breakfast',start:480},
    {name:'Snack',start:615},{id:'lunch',name:'Lunch',start:780}]);
});

test('Overview uses dynamic names and single times, counts all meals and keeps other events private',async()=>{
  const {data,click}=diary('owner');
  data.meals[0].ate=true;
  data.meals[1].ate=true;
  data.meals.push({...data.meals[0],id:'third',name:'Tea & <cake>',opens:data.day+'T23:15:00Z'},
    {...data.meals[1],id:'fourth',name:'Supper',ate:false,alert:true});
  const html=await click('tab:overview');
  assert.match(html,/Missed Supper.*<strong>3<\/strong> of 4.*Meal plan.*Breakfast.*>8 AM<.*>1 PM<.*Tea &amp; &lt;cake&gt;.*>3:15 PM<.*Supper.*visit-chart.*shape other/);
  assert.doesNotMatch(html.split('class="panel visit-chart"')[0],/8–9 AM/);
  assert.doesNotMatch(html,/<cake>|segments|food-source|Private|View diary|Cat passed/);
  assert.match(await click('meal:third'),/Tea &amp; &lt;cake&gt;.*Monitoring/);
  Object.assign(data.meals[2],{gap:true,ate:false});
  assert.match(await click('tab:overview'),/Tea &amp; &lt;cake&gt; check failed/);
  assert.match(await click('preferences'),/value="Tea &amp; &lt;cake&gt;"/);
  data.meals[2].name='Snack';
  const updated=await click('tab:overview');
  const icons=[...updated.matchAll(/class="meal-row"[^>]*><span class="shape (\w+)" aria-hidden="true"><\/span><span class="meal-label"><b>([^<]+)/g)];
  assert.deepEqual(icons.map(([,icon,label])=>[icon,label]),
    [['sunrise','Breakfast'],['sun','Lunch'],['treat','Snack'],['moon','Supper']]);
});

test('a skipped clock-change serving stays in the editable plan without counting as missed',async()=>{
  const {data,click}=diary('owner');
  data.skippedMeals=[{id:'early',name:'Before dawn'}];
  data.schedule.early=150;
  const html=await click('tab:overview');
  assert.match(html,/clock change skipped Before dawn.*Meals observed.*of 2/);
  assert.doesNotMatch(html,/Missed Before dawn/);
  assert.match(await click('preferences'),/Before dawn.*02:30.*Breakfast.*Lunch/);
});

test('AI settings explains both ways to count a dry meal using the current rule, even when paused',async()=>{
  const {click,data}=diary('owner');
  for(const [mode,rule] of [['auto',headDownRule],['off',{seconds:15,windowSeconds:45}]]) {
    data.monitoring=mode;
    data.analysis={mode,used:0,attempts:0,ready:true};
    data.headDownRule=rule;
    const html=await click('analysis');
    assert.match(html,/<details class="analysis-info"><summary>What counts as eating\?<\/summary>.*meal window.*PETKIT tray.*bites or licks of dry food.*two different seconds/);
    assert.ok(html.includes('<b>'+rule.seconds+' seconds</b> total'));
    assert.ok(html.includes('within any <b>'+rule.windowSeconds+' seconds</b> of one visit'));
    assert.match(html,/look up between dips.*Pauses and drinking don’t count.*<\/details><details.*Costs and privacy/);
  }
  delete data.headDownRule;
  const fallback=await click('analysis');
  assert.match(fallback,/What counts as eating.*bites or licks of dry food/);
  assert.doesNotMatch(fallback,/undefined|head down/);
});

test('each meal still shows the missed-meal check and pending status for both roles',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    data.meals[0].alert=true;
    assert.match(await click('tab:overview'),/Missed Breakfast.*by 8:30 AM/);
    data.meals[0].pending=true;
    const overview=await click('tab:overview');
    assert.doesNotMatch(overview,/notice|Missed|push|Ring connection test|<small><\/small>/i);
    assert.match(await click('meal:breakfast'),/Missed-meal check at 8:30 AM.*recording is still being checked/);
  }
});

test('last result labels only a validated event type, handles previous records and keeps private details out of Settings',async()=>{
  const {click,data}=diary('owner');
  const last={at:Date.parse(data.visits[0].start),count:1,cost:60000,complete:true};
  data.analysis={mode:'off',ready:true,attempts:1,used:60000,last};
  assert.match(await click('analysis'),/1 cat visit · \$0\.06/);
  for(const [type,label] of [['HUMAN','Human'],['OBJECT','Object'],['OTHER','Other']]) {
    Object.assign(last,{eventType:type,count:0,complete:true});
    const result=await click('analysis');
    assert.ok(result.includes('0 cat visits · '+label+' · $0.06'));
    assert.doesNotMatch(result,/Private|<tag>/);
  }
  last.complete=false;
  assert.match(await click('analysis'),/Failed.*Couldn’t verify the recording/);
  assert.doesNotMatch(await click('analysis'),/Partial|0 cat visits/);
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
    assert.doesNotMatch(await member.click(action),/Last result|Human|Other events|project permissions|Failed checks/);
  }
});

test('the last result distinguishes local skips from provider failures and keeps the recorded cost',async()=>{
  const {click,data}=diary('owner');
  const last={at:Date.parse(data.visits[0].start),status:'failed',code:'duration',cost:0};
  data.analysis={mode:'auto',ready:true,attempts:1,used:60000,last};
  for(const [code,expected,label='Failed'] of [['duration','Recording too long'],['incomplete','Some seconds'],
      ['burst','4-hour limit reached','Skipped'],
      ['daily','Daily check limit reached','Skipped'],['budget','Spending limit reached','Skipped'],
      ['paused','Skipped when Meal watch paused','Skipped'],['quota','usage or rate limit']]) {
    last.code=code;
    const panel=await click('analysis');
    assert.match(panel,new RegExp(label+'.*'+expected+'.*\\$0.00'));
    assert.doesNotMatch(panel,/undefined|Partial/i);
    assert.doesNotMatch(panel.match(/class="last-result">([\s\S]*?)<\/small>/)[1],/cat visit/i);
  }
  last.at-=86400000;
  assert.doesNotMatch(await click('analysis'),/Last result|Failed/);
  data.otherEvents[0].complete=false;
  await click('tab:diary');
  assert.doesNotMatch(await click('journal:events'),/partial/i);
});

test('the shipped icon sheet contains exactly the illustrations used by the PWA',async()=>{
  const {click,data,api,boot,app}=diary('owner');
  data.ringTest={linked:true};
  data.analysis={mode:'off',used:0,attempts:0};
  data.meals[0].alert=true;
  const pages=[];
  for(const action of ['tab:overview','tab:diary','journal:events','tab:settings','preferences','camera']) pages.push(await click(action));
  data.meals[0].ate=true;
  pages.push(await click('tab:overview'));
  data.meals[0].ate=false;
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

test('camera and missed-meal switches share one subscription until the final opt-out',async()=>{
  const {api,window,navigator,app,click,location}=diary('owner');
  const prefs={registered:false,missedMeals:false,cameraConnection:false,householdAlerts:true};
  let count=0,sub=null,removed=0;
  api.notifications=async command=>{
    if(command?.action==='prepare') return {publicKey:'AQI'};
    if(command) {
      prefs[command.topic]=command.action==='enable';
      prefs.registered=prefs.missedMeals || prefs.cameraConnection;
    }
    return prefs;
  };
  window.Notification={permission:'granted'};
  window.PushManager={};
  const reg={active:{scriptURL:location.origin+'/sw.js?push=camera-v2',state:'activated'},
    pushManager:{getSubscription:async()=>sub,async subscribe({applicationServerKey}) {
      count++;
      return sub={options:{applicationServerKey},toJSON:()=>({endpoint:'synthetic'}),unsubscribe(){removed++;sub=null}};
    }}};
  navigator.serviceWorker={getRegistration:async()=>reg};
  app.open=true;
  app.querySelector=()=>null;
  await click('notifications');
  await click('cameraConnection:on');
  assert.match(app.innerHTML,/aria-label="Missed meals"[^>]*aria-checked="false".*aria-label="Camera connection"[^>]*aria-checked="true"/);
  assert.doesNotMatch(app.innerHTML,/testNotification"[^>]*disabled/);
  await click('missed:on');
  assert.equal(count,1);
  assert.equal(prefs.missedMeals && prefs.cameraConnection,true);
  await click('missed:off');
  assert.equal(removed,0);
  assert.equal(prefs.cameraConnection,true);
  await click('cameraConnection:off');
  assert.equal(removed,1);
  assert.equal(prefs.registered,false);
});

test('a stale worker cannot mistakenly display camera alerts as missed meals',async()=>{
  const {api,window,navigator,app,click,location}=diary('member');
  window.Notification={permission:'granted'};
  window.PushManager={};
  const reg={active:{scriptURL:location.origin+'/sw.js?push=test-v1',state:'activated'}};
  navigator.serviceWorker={getRegistration:async()=>reg,register:async()=>{throw Error()}};
  app.open=true;
  app.querySelector=()=>null;
  let changes=0;
  api.notifications=async command=>{
    if(command) changes++;
    return {registered:false,cameraConnection:false,missedMeals:false};
  };
  await click('notifications');
  await click('cameraConnection:on');
  assert.equal(changes,0);
  assert.match(app.innerHTML,/aria-label="Camera connection"[^>]*aria-checked="false"/);
});

test('camera failures are red for both roles and recovery keeps interrupted meals unverified',async()=>{
  for(const role of ['owner','member']) {
    const {click,data}=diary(role);
    data.analysis={mode:'auto',cameraIssue:'cameraOffline'};
    data.overview={hidden:['camera','pause','meal:breakfast'],actions:{system:'old','meal:breakfast':'old'}};
    Object.assign(data.meals[0],{gap:true,alert:true,cameraGap:true,checkFailed:true});
    let html=await click('tab:overview');
    assert.match(html,/role="alert".*class="notice missed camera-issue".*Camera offline.*Check its power and Wi-Fi/);
    assert.match(html,/Unverified/);
    assert.doesNotMatch(html,/notice gap|dismissWarning|Missed Breakfast|Breakfast check failed/);
    assert.match(await click('meal:breakfast'),/Camera access was interrupted.*won’t be marked missed/);
    data.analysis={cameraIssue:'cameraUnavailable',reason:'camera'};
    data.selectedCamera=null;
    data.overview=undefined;
    html=await click('tab:overview');
    assert.match(html,/Camera unavailable/);
    assert.doesNotMatch(html,/Camera offline|notice gap|dismissWarning/);
    data.analysis={mode:'auto'};
    data.selectedCamera='cam';
    html=await click('tab:overview');
    assert.doesNotMatch(html,/Camera unavailable|Camera offline|notice gap|dismissWarning|Missed Breakfast/);
    assert.match(html,/Unverified/);
    data.meals[0].ate=true;
    html=await click('tab:overview');
    assert.match(html,/status ate/);
    assert.doesNotMatch(html,/Unverified/);
  }
});
