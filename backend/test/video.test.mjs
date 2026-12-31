import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {accounts,blank,snapshot} from '../diary.mjs';
import {observations} from '../analysis.mjs';
import {processMotion,ingest} from '../motion.mjs';
import {analyzeClip,videoReader} from '../video.mjs';

const at=Date.parse('2025-12-30T16:01:00Z'), length=30000;
const seconds=ms=>Array.from({length:Math.ceil(ms/1000)},(_,i)=>i);
const completeEmpty=ms=>({visits:[],inspected:new Set(seconds(ms))});
const diary=()=>({...blank(),trackingSince:'2025-12-30T00:00:00Z',
  link:{account:'sample',selected:'kitchen',cameras:[{id:'kitchen'},{id:'yard'}]}});
function deliver(device='kitchen',timestamp=at) {
  const key='local-test-secret';
  const raw=Buffer.from(JSON.stringify({meta:{account_id:'sample',request_id:randomUUID()},
    data:{id:randomUUID(),type:'motion_detected',attributes:{timestamp,source:device}}}));
  return {key,raw,signature:createHmac('sha256',key).update(raw).digest('hex')};
}
const eating={from:1,to:19,station:'dispenser',activity:'EATING_DRY',clearIntake:true,
  intakeSeconds:[3,11],summary:'She took several bites of dry food.'};
const passing={from:21,to:27,station:'elsewhere',activity:'PASSING_BY',clearIntake:false,
  intakeSeconds:[],summary:'She returned briefly and walked past the bowls.'};
const morning=d=>snapshot(d,1,'2025-12-30',at+3600000,false).meals[0];

test('signed motion time limits paid processing to the two local hours, including on delayed delivery',async()=>{
  const d=diary(),calls=[];
  const read=async(event,durationMs,selected,window)=>{
    assert.ok(selected());
    calls.push([window.id,durationMs]);
    return {start:event.at,durationMs,output:completeEmpty(durationMs)};
  };
  const hour=3600000;
  const breakfast=at-60000, lunch=breakfast+5*hour;
  for(const t of [breakfast-1,breakfast+hour,lunch-1,lunch+hour,lunch+2*hour,breakfast+10*hour]) {
    assert.deepEqual(await processMotion(d,deliver('kitchen',t),undefined,read),{result:'ignored'});
  }
  assert.deepEqual(calls,[]);
  for(const t of [breakfast,breakfast+hour-1,lunch,lunch+hour-10000]) {
    assert.equal((await processMotion(d,deliver('kitchen',t),length,read)).result,'empty');
  }
  assert.deepEqual(calls,[['breakfast',length],['breakfast',1],['lunch',length],['lunch',10000]]);
  assert.deepEqual(d.gaps,[]);
  assert.deepEqual(d.visits,[]);
});

test('out-of-window events never call Ring or GPT, save entries or record monitoring gaps',async()=>{
  const d=diary(), {reader,calls}=stub();
  for(const time of ['15:59:59.999','17:00:00','20:59:59','22:00:00','23:01:19']) {
    const event=deliver('kitchen',Date.parse('2025-12-30T'+time+'Z'));
    assert.equal((await processMotion(d,event,length,reader)).result,'ignored');
  }
  const dinner=deliver('kitchen',Date.parse('2025-12-31T02:02:41Z'));
  assert.equal((await processMotion(d,dinner,length,reader)).result,'ignored');
  await assert.rejects(processMotion(d,{...dinner,signature:'bad'},length,reader),{status:401});
  assert.deepEqual(calls,[]);
  assert.deepEqual(d,diary());
});

test('the paid worker clips only at monitoring end, regardless of the grace period',async()=>{
  const d=diary(),reads=[];
  const start=at-60000, minute=60000;
  const read=async(event,durationMs,selected)=>{
    assert.ok(selected());
    reads.push(durationMs);
    return {start:event.at,durationMs,output:completeEmpty(durationMs)};
  };
  d.schedule={...d.schedule,monitoring:30,grace:90};
  const late=deliver('kitchen',start+70*minute);
  assert.equal((await processMotion(d,late,length,read)).result,'ignored');
  assert.equal((await processMotion(d,deliver('kitchen',start+30*minute-5000),length,read)).result,'empty');
  d.schedule={...d.schedule,monitoring:90,grace:30};
  assert.equal((await processMotion(d,late,length,read)).result,'empty');
  assert.equal((await processMotion(d,deliver('kitchen',start+30*minute-5000),length,read)).result,'empty');
  assert.deepEqual(reads,[5000,length,length]);
});

test('an edit mid-download only cancels a clip if it loses monitoring coverage',async()=>{
  for(const [patch,permitted] of [[{grace:1},true],[{monitoring:2},true],[{monitoring:1},false]]) {
    const d=diary(), {request,calls}=stub();
    const reader=videoReader({apiKey:'openai',ringToken:'ring',hardwareID:'test',request:async(url,opts)=>{
      const response=await request(url,opts);
      if(url.endsWith('/download')) Object.assign(d.schedule,patch);
      return response;
    }});
    const result=await processMotion(d,deliver(),length,reader);
    assert.equal(result.result,permitted?'visits':'ignored');
    assert.equal(calls.includes('POST files'),permitted);
    assert.equal(calls.includes('POST responses'),permitted);
    assert.deepEqual(d.gaps,[]);
  }
});

test('the worker accepts normal Ring timing variations and uses the reported interval for coverage',async()=>{
  for(const extra of [-1000,50,1000,1001]) {
    const d=diary(),{request,calls}=stub();
    const reader=videoReader({apiKey:'openai',ringToken:'ring',hardwareID:'test',request:async(url,opts)=>{
      const response=await request(url,opts);
      if(url.endsWith('/download')) {
        response.headers.set('x-media-timestamp',String(at+13));
        response.headers.set('x-media-duration',String(length+extra));
      }
      return response;
    }});
    const result=await processMotion(d,deliver(),length,reader);
    if(extra>1000) {
      assert.equal(result.result,'interrupted');
      assert.deepEqual(calls,['POST download']);
    } else {
      assert.equal(result.result,'visits');
      assert.equal(Date.parse(d.visits[0].start),at+13+eating.from*1000);
      // The synthetic model inspects the first 30 seconds.
      if(extra>0) assert.equal(Date.parse(d.gaps[0].end),at+13+length+extra);
      else assert.deepEqual(d.gaps,[]);
    }
  }
});

test('the worker shortens the download and rejects time drift or a schedule change before upload',async()=>{
  const end=Date.parse('2025-12-30T22:00:00Z'), timestamp=end-12000;
  for(const mode of ['ok','drift','rescheduled']) {
    const d=diary(),calls=[];
    const request=async(url,opts)=>{
      const endpoint=url.split('/').pop();
      calls.push(endpoint);
      if(endpoint==='download') {
        assert.deepEqual(JSON.parse(opts.body),{timestamp,duration:12000,audio_options:{audio_enabled:true}});
        if(mode==='rescheduled') d.schedule.lunch+=60;
        return new Response(Buffer.from('0000ftyp0000FAKE-MEDIA'),{headers:{
          'content-type':'video/mp4','x-media-timestamp':String(timestamp+(mode==='drift'?1:0))}});
      }
      if(endpoint==='files') return Response.json({id:'file-test'});
      if(endpoint==='responses') return Response.json({status:'completed',output:[
        {type:'video_read_call',call_id:'r'},
        {type:'video_read_call_output',call_id:'r',output:{frames:seconds(12000).map(timestamp_seconds=>({timestamp_seconds}))}},
        {type:'message',content:[{type:'output_text',text:'{"visits":[]}'}]}]});
      return Response.json({deleted:true});
    };
    const reader=videoReader({apiKey:'openai',ringToken:'ring',hardwareID:'test',request});
    const result=await processMotion(d,deliver('kitchen',timestamp),length,reader);
    assert.equal(result.result,{ok:'empty',drift:'interrupted',rescheduled:'ignored'}[mode]);
    assert.deepEqual(calls,mode==='ok'?['download','files','responses','file-test']:['download']);
    if(mode==='drift') assert.equal(Date.parse(d.gaps[0].end),end);
    else assert.deepEqual(d.gaps,[]);
  }
});

test('weak, repeated, contradictory or wrong-station observations cannot mark a meal as eaten',()=>{
  for (const patch of [{clearIntake:false},{intakeSeconds:[]},{intakeSeconds:[3,3]},{station:'water'},
    {station:'middle'},{activity:'SNIFFING'}]) {
    const d=diary();
    d.visits=observations({visits:[{...eating,...patch}]},at,length,()=>randomUUID());
    assert.equal(morning(d).ate,false);
    assert.equal(d.visits[0].activity,'INVESTIGATING');
    assert.doesNotMatch(d.visits[0].summary,/bites/);
  }
  const d=diary();
  d.visits=observations({visits:[eating,passing]},at,length,()=>randomUUID());
  assert.equal(morning(d).ate,true);
  assert.equal(d.visits.length,2);
  for(const patch of [{from:2},{to:40},{intakeSeconds:[55]},{summary:'https://private.invalid/'},{activity:'blah'},{activity:'EATING_WET'}])
    assert.throws(()=>observations({visits:[eating,{...passing,...patch}]},at,length,()=>randomUUID()),{status:422});
});

function stub(mode='success') {
  const calls=[];
  const request=async (url,opts)=>{
    calls.push(opts.method+' '+url.split('/').at(-1));
    if(url==='https://api.amazonvision.com/v1/devices/kitchen/media/video/download') {
      assert.equal(opts.redirect,'manual');
      assert.equal(opts.headers.Authorization,'Bearer ring');
      assert.deepEqual(JSON.parse(opts.body),{timestamp:at,duration:length,audio_options:{audio_enabled:true}});
      return new Response(Buffer.from('0000ftyp0000FAKE-MEDIA'),{status:mode==='partial'?206:200,
        headers:{'content-type':'video/mp4','x-media-timestamp':String(at)}});
    }
    assert.equal(opts.redirect,'error');
    assert.equal(opts.headers.Authorization,'Bearer openai');
    if(url==='https://api.openai.com/v1/files') {
      assert.equal(opts.body.get('purpose'),'user_data');
      assert.equal(opts.body.get('expires_after[seconds]'),'3600');
      assert.equal(opts.body.get('expires_after[anchor]'),'created_at');
      assert.equal(opts.body.get('file').name,'observation.mp4');
      assert.equal(await opts.body.get('file').text(),'0000ftyp0000FAKE-MEDIA');
      return Response.json({id:'file-testonly'});
    }
    if(url==='https://api.openai.com/v1/responses') {
      const body=JSON.parse(opts.body);
      assert.equal(body.store,false);
      assert.equal(body.text.format.strict,true);
      assert.equal(body.input[0].content[0].file_id,'file-testonly');
      assert.equal(body.tools[0].type,'video_read');
      assert.doesNotMatch(opts.body,/kitchen|FAKE-MEDIA/);
      if(mode==='timeout') throw new Error('secret timeout data');
      const frames=(mode==='oneFrame'?[3]:seconds(length)).map(timestamp_seconds=>({timestamp_seconds}));
    return Response.json({status:'completed',usage:{input_tokens:1700,output_tokens:125,
      input_tokens_details:{cached_tokens:100,cache_write_tokens:20},extra:'private'},output:[
        {type:'video_read_call',call_id:'r'},
        {type:'video_read_call_output',call_id:'r',output:{frames:mode==='noFrames'?[]:frames}},
        {type:'message',content:[{type:'output_text',text:mode==='badJSON'?'oops':
          JSON.stringify({visits:[eating,passing],url:'DO-NOT-SAVE'})}]}
      ]});
    }
    assert.equal(url,'https://api.openai.com/v1/files/file-testonly');
    assert.equal(opts.method,'DELETE');
    return Response.json({deleted:mode!=='deleteFail'});
  };
  return {calls,request,reader:videoReader({apiKey:'openai',ringToken:'ring',hardwareID:'test-hardware',request})};
}

test('one-clip calibration bypasses Ring, clears the buffer and exposes only numeric usage',async()=>{
  for(const mode of ['success','timeout','deleteFail']){
    const {request,calls}=stub(mode);
    const bytes=Buffer.from('0000ftyp0000FAKE-MEDIA');
    const result=analyzeClip(bytes,{apiKey:'openai',request});
    if(mode==='success'){
      const {metrics}=await result;
      assert.deepEqual(metrics,{input:1700,output:125,cached:100,cacheWrite:20,inspectedSeconds:30});
    }else{
      await assert.rejects(result,error=>error.status===502 && !error.message.includes('secret'));
    }
    assert.ok(bytes.every(b=>b===0));
    assert.deepEqual(calls,['POST files','POST responses',
      ...Array(mode==='deleteFail'?3:1).fill('DELETE file-testonly')]);
  }
});

test('no API key means no upload or fallback credential',async()=>{
  const {request,calls}=stub();
  const bytes=Buffer.from('0000ftyp0000FAKE-MEDIA');
  await assert.rejects(analyzeClip(bytes,{request}),{status:502});
  assert.ok(bytes.every(b=>b===0));
  assert.deepEqual(calls,[]);
});

test('temporary MP4 goes to GPT once, is deleted, and only projected diary text and times remain',async()=>{
  const {calls,reader}=stub(),d=diary(),event=deliver();
  assert.equal((await processMotion(d,deliver('yard'),length,reader)).result,'ignored');
  assert.deepEqual(calls,[]);
  const job=processMotion(d,event,length,reader);
  assert.equal((await processMotion(d,event,length,reader)).result,'duplicate');
  assert.deepEqual(await job,{result:'visits',count:2});
  assert.equal((await processMotion(d,event,length,reader)).result,'duplicate');
  assert.deepEqual(calls,['POST download','POST files','POST responses','DELETE file-testonly']);
  assert.equal(morning(d).ate,true);
  assert.doesNotMatch(JSON.stringify(d),/file-testonly|FAKE-MEDIA|DO-NOT-SAVE|video_read|url|credentials|secret/);
});
test('provider errors, unreadable output and failed cleanup leave only a monitoring gap',async()=>{
  for (const failure of ['partial','timeout','noFrames','badJSON','deleteFail']) {
    const {calls,reader}=stub(failure),d=diary(),event=deliver();
    assert.equal((await processMotion(d,event,length,reader)).result,'interrupted');
    assert.equal(d.visits.length,0);
    assert.equal(morning(d).gap,true);
    assert.equal(morning(d).ate,false);
    if(failure==='partial') assert.deepEqual(calls,['POST download']);
    else assert.equal(calls.filter(c=>c.startsWith('DELETE')).length,failure==='deleteFail'?3:1);
    assert.equal((await processMotion(d,event,length,stub().reader)).result,'visits');
    assert.equal(morning(d).gap,false);
    assert.equal(morning(d).ate,true);
  }
});
test('two reported bites with only one observed timestamp do not pass',async()=>{
  const d=diary();
  await processMotion(d,deliver(),length,stub('oneFrame').reader);
  assert.equal(d.visits[0].activity,'INVESTIGATING');
  assert.equal(morning(d).ate,false);
  assert.equal(morning(d).gap,true);
  assert.equal(morning(d).alert,false);
});
test('selection changes before upload or analysis stop the operation and clean up if needed',async()=>{
  for(const changeAt of [2,3]) {
    const {reader,calls}=stub();
    let checks=0;
    await assert.rejects(()=>reader({deviceID:'kitchen',at},length,()=>++checks<changeAt));
    assert.deepEqual(calls,changeAt===2?['POST download']:['POST download','POST files','DELETE file-testonly']);
  }
});

import {DatabaseSync} from 'node:sqlite';
import {vault} from '../auth.mjs';

test('worker saves only the diary and rechecks persisted camera access during transfer',async()=>{
  const db=new DatabaseSync(':memory:');
  const keys=vault(randomBytes(32).toString('base64'));
  const store=accounts(db,keys),owner=keys.account('cat');
  store.save(owner,diary(),0);
  const options={store,owner,delivery:deliver(),durationMs:length};
  const {request,calls}=stub();
  const credentials={account:'sample',apiKey:'openai',ringToken:'ring',hardwareID:'test',request};
  await assert.rejects(()=>ingest({...options,credentials:{...credentials,account:'elsewhere'}}),{status:403});
  assert.equal(calls.length,0);
  assert.equal((await ingest({...options,credentials})).result,'visits');
  const record=db.prepare('SELECT * FROM diaries').get();
  const saved=keys.open(record.body,owner+':'+record.revision);
  assert.equal(saved.visits.length,2);
  assert.equal(morning(saved).ate,true);
  assert.doesNotMatch(JSON.stringify(saved),/file-testonly|FAKE-MEDIA|DO-NOT-SAVE|video_read|url|apiKey|eventID|token/i);
  assert.deepEqual(Object.keys(saved.visits[0]).sort(),['activity','end','id','intake','source','start','summary','watchers']);
  const before=calls.length;
  const switchCamera=async(url,opts)=>{
    const {diary,revision}=store.read(owner);
    diary.link.selected='yard';
    store.save(owner,diary,revision);
    return request(url,opts);
  };
  const job=await ingest({...options,delivery:deliver(),credentials:{...credentials,request:switchCamera}});
  assert.equal(job.result,'ignored');
  assert.deepEqual(calls.slice(before),['POST download']);
  assert.equal(store.read(owner).diary.visits.length,2);
  db.close();
});
