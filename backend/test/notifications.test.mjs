import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {probeRing} from '../ring-coverage.mjs';

const at=Date.parse('2027-01-01T09:00:00Z');
const info={device:'cam',token:'private',hardwareID:'test',from:at};
const history='/v1/history/devices/cam/events';
const next=history+'?event_types=motion&page[key]=T1';
const motion={type:'history-events',id:'motion',attributes:{event_type:'motion',start:at,end:at+8000},
  relationships:{source:{data:{type:'devices',id:'cam'}}}};
function probe(pages) {
  const calls=[];
  return {calls,result:probeRing(info,async(url,options)=>{
    const {origin,pathname}=new URL(url);
    assert.equal(origin,'https://api.amazonvision.com');
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'error');
    calls.push(url);
    if(pathname==='/v1/devices/cam/status')
      return Response.json({data:{type:'device-status',attributes:{online:true}}});
    assert.equal(pathname,history);
    return Response.json(pages.shift());
  })};
}
test('coverage reads only bounded motion pages on the same device, with no media calls',async()=>{
  const {calls,result}=probe([{data:[motion],links:{next}},{data:[]}]);
  assert.deepEqual(await result,{online:true,events:[{id:'motion',start:at,end:at+8000}]});
  assert.equal(calls.length,3);
  assert.equal(new URL(calls[2]).searchParams.get('page[key]'),'T1');
  for(const bad of ['https://evil.invalid/private',next.replace('/cam/','/other/'),
    next.replace('motion','on_demand'),next+'&foo=test',next+'&page[key]=T2']) {
    const {calls,result}=probe([{data:[],links:{next:bad}}]);
    assert.equal((await result).events,undefined);
    assert.equal(calls.length,2);
  }
  for(const pages of [[{data:[{...motion,relationships:null}]}],[{data:null}],
    [{data:[],links:{next}},{data:[],links:{next}}],
    Array.from({length:5},(_,i)=>({data:[],links:{next:next+i}}))]) {
    const {calls,result}=probe(pages);
    assert.equal((await result).events,undefined);
    assert.ok(calls.length<=5);
  }
});

test('the service worker shows a private missed meal and only opens the same app',async()=>{
  const handlers={},alerts=[],opened=[],messages=[];
  let focused=0,existing=[];
  const self={location:{origin:'https://example.org'},addEventListener:(name,f)=>{handlers[name]=f},
    registration:{showNotification:(title,options)=>alerts.push({title,...options})},
    clients:{matchAll:()=>existing,openWindow:url=>opened.push(url)}};
  runInNewContext(readFileSync(new URL('../../web/sw.js',import.meta.url),'utf8'),{self,URL});
  async function event(name,extra) {
    let done;
    handlers[name]({...extra,waitUntil:p=>{done=p}});
    await done;
  }
  const tag='a'.repeat(32),day='2027-01-01';
  await event('push',{data:{json:()=>({meal:'Snack',day,tag,summary:'private diary',url:'https://evil.invalid'})}});
  assert.equal(alerts[0].tag,tag);
  assert.match(alerts[0].body,/snack/);
  assert.doesNotMatch(JSON.stringify(alerts),/private|https/);
  const notification={...alerts[0],close(){}};
  await event('notificationclick',{notification});
  assert.deepEqual(opened,['/#meal-'+day]);
  existing=[{url:'https://example.org/',focus:()=>focused++,postMessage:d=>messages.push(d)}];
  await event('notificationclick',{notification});
  assert.equal(focused,1);
  assert.equal(messages[0].day,day);
  existing=[];
  await event('push',{data:{json:()=>({meal:'Private text',day:'https://evil.invalid'})}});
  await event('notificationclick',{notification:{...alerts[1],close(){}}});
  assert.deepEqual(opened,['/#meal-'+day,'/']);
  assert.doesNotMatch(JSON.stringify(alerts),/Private text|evil/);
  const replies=[];
  handlers.message({data:{type:'can-test-notification'},ports:[{postMessage:value=>replies.push(value)}]});
  assert.deepEqual(replies,['ready']);
  await event('push',{data:{json:()=>({type:'test',tag,meal:'Snack',day,url:'https://evil.invalid'})}});
  assert.equal(alerts[2].title,'Telltail test');
  assert.equal(alerts[2].tag,tag);
  assert.match(alerts[2].body,/this device/);
  assert.doesNotMatch(JSON.stringify(alerts[2]),/snack|meal|https|2027/i);
  await event('notificationclick',{notification:{...alerts[2],close(){}}});
  assert.deepEqual(opened,['/#meal-'+day,'/','/']);
});
