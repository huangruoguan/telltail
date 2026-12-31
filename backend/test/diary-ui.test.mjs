import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {runInNewContext} from 'node:vm';

// Exercise the real renderer and navigation without a session or network.
function diary(access) {
  const source=readFileSync(new URL('../../web/app.js',import.meta.url),'utf8');
  const app={close(){},addEventListener(){}};
  const today='2026-12-31';
  const data={access,day:today,today,timeZone:'America/Los_Angeles',monitoring:'off',
    visits:[{activity:'PASSING_BY',start:today+'T16:00:00Z',end:today+'T16:00:10Z',summary:'Cat passed.'}],
    otherEvents:['OTHER','OBJECT','HUMAN'].map((type,i)=>({
      type,at:today+'T16:0'+i+':00Z',complete:true,summary:'Private '+type+' <tag>'
    }))};
  const {act}=runInNewContext(source.slice(source.indexOf('const app ='),source.lastIndexOf('boot();'))+
    '\nstate=data; ({act})',{
    document:{querySelector:()=>app,addEventListener(){}},window:{addEventListener(){},scrollTo(){}},
    api:{read:async day=>({...data,day,otherEvents:day===today?data.otherEvents:[]})},
    location:{},data,navigator:{},clearTimeout(){},setTimeout(){},setInterval(){}
  });
  return async action=>{await act(action);return app.innerHTML};
}

test('owner switches diaries, filters private events and stays in that view across dates',async()=>{
  const click=diary('owner');
  const cat=await click('tab:diary');
  assert.match(cat,/Cat visits.*Other events.*All visits.*Food.*Water.*Other.*Cat passed/);
  assert.doesNotMatch(cat,/Private/);
  const events=await click('journal:events');
  assert.match(events,/All events.*Human.*Object.*Other.*Only you/);
  assert.match(events,/Private HUMAN &lt;tag&gt;.*Private OBJECT.*Private OTHER/);
  assert.doesNotMatch(events,/<tag>|Cat passed/);
  for(const type of ['HUMAN','OBJECT','OTHER']) {
    const filtered=await click('filter:'+type);
    assert.deepEqual(filtered.match(/Private \w+/g),['Private '+type]);
    assert.match(filtered,new RegExp('#event-'+type.toLowerCase()));
  }
  assert.match(await click('previous'),/Only you.*No matching events/);
  assert.match(await click('today'),/Only you.*Private OTHER/);
  assert.match(await click('journal:visits'),/All visits.*Cat passed/);
});

test('the member UI never exposes private navigation, even with unexpected data',async()=>{
  const click=diary('member');
  for(const action of ['tab:diary','journal:events','filter:other']) {
    const html=await click(action);
    assert.match(html,/Visit diary.*All visits.*Food.*Water.*Other.*Cat passed/);
    assert.doesNotMatch(html,/Private|Only you|journal:|Other events|All events|lock-keyhole/);
  }
});
