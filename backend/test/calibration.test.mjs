import {test} from 'node:test';
import assert from 'node:assert/strict';
import {run} from '../../Tools/test-meals.mjs';

function trial({deleteStatus=200,frames=[2,4],reported={},duration=10000,audioReads=[]}={}) {
  const logs=[],paths=[],calls=[],buffers=[];
  function load(path) {
    paths.push(path);
    const data=Buffer.from('00000000ftyp0000SYNTHETIC');
    data.writeUInt32BE(duration);
    buffers.push(data);
    return data;
  }
  async function send(url,options) {
    const endpoint=url.split('/').pop();
    calls.push(options.method+' '+endpoint);
    if(endpoint==='files') {
      assert.equal(options.body.get('file').name,'observation.mp4');
      return Response.json({id:'file-synthetic'});
    }
    if(options.method==='DELETE') return Response.json({deleted:deleteStatus===200},{status:deleteStatus});
    assert.equal(endpoint,'responses');
    assert.doesNotMatch(options.body,/RingVideo_|2026-12-|breakfast|lunch|dinner|20270704|expectedStation/);
    const request=JSON.parse(options.body);
    assert.ok(request.text.format.schema.properties.visits.items.required.includes('headDown'));
    assert.ok(request.text.format.schema.properties.visits.items.required.includes('soundSeconds'));
    assert.match(request.instructions,/20 seconds TOTAL head-down within any 60 seconds/);
    assert.doesNotMatch(options.body,/EATING_WET|wet_mouth/);
    const visit={activity:'EATING_DRY',station:'dispenser',
      clearIntake:true,from:1,to:8,intakeSeconds:[2,4],headDown:[],summary:'She ate at the tray.',
      ...(typeof reported==='function'?reported(paths.length):reported)};
    return Response.json({status:'completed',usage:{input_tokens:9165,output_tokens:627},output:[
      {type:'video_read_call',call_id:'one'},
      {type:'video_read_call_output',call_id:'one',output:{frames:frames.map(timestamp_seconds=>({timestamp_seconds}))}},
      ...audioReads,
      {type:'message',content:[{type:'output_text',text:JSON.stringify({visits:[visit]})}]}
    ]});
  }
  return {logs,paths,calls,buffers,options:{load,send,apiKey:'local-test-key',report:s=>logs.push(s)},
    results:()=>logs.filter(s=>s.startsWith('{')).map(s=>JSON.parse(s))};
}

test('sound must coincide with inspected food posture and returned audio, and cannot replace video',async()=>{
  const frames=Array.from({length:30},(_,i)=>i);
  const audioReads=[
    {type:'video_read_call',call_id:'two',start_seconds:0,end_seconds:25,modalities:['audio']},
    {type:'video_read_call_output',call_id:'two',output:{audio:{start_seconds:2,audio_url:'DO-NOT-SAVE'}}},
    {type:'video_read_call_output',call_id:'unmatched',output:{audio:{start_seconds:0,end_seconds:30}}}
  ];
  const posture={from:0,to:30,clearIntake:false,intakeSeconds:[],sound:'dry_clicks',
    soundSeconds:[0,2,2,12,22,25],headDown:[{from:0,to:12},{from:22,to:30}]};
  for(const [patch,expected] of [[{},[2,22]],[{sound:'none'},[]],
    [{station:'water',activity:'DRINKING',sound:'none'},[]],[{headDown:[{from:0,to:12}]},[]]]){
    const t=trial({duration:30000,frames,reported:{...posture,...patch},audioReads});
    await run('--live','breakfast',{...t.options,includeAudio:true});
    const [r]=t.results();
    assert.equal(r.audioReadRanges,1);
    assert.deepEqual(r.visits[0].matchingFoodSoundSeconds,expected);
    assert.equal(r.visits[0].summary.includes('Clicks'),expected.length>=2);
    assert.equal(r.result,patch.station || patch.headDown?'Hasn’t eaten':'Ate');
    assert.doesNotMatch(t.logs.join(' '),/DO-NOT-SAVE/);
  }
  const t=trial({duration:30000,frames:[],reported:posture,audioReads});
  await assert.rejects(run('--live','breakfast',{...t.options,includeAudio:true}),/analysis/);
  assert.equal(t.calls.at(-1),'DELETE file-synthetic');
});

test('dry clicks support a dispenser visit, and silent or audio-missing runs retain the visual rule',async()=>{
  const frames=Array.from({length:20},(_,i)=>i);
  const reported={from:0,to:20,clearIntake:false,intakeSeconds:[],sound:'dry_clicks',
    soundSeconds:[3,5],headDown:[{from:0,to:20}]};
  for(const [includeAudio,returned] of [[false,true],[true,false],[true,true]]){
    const audioReads=[
      {type:'video_read_call',call_id:'two',start_seconds:0,end_seconds:20},
      {type:'video_read_call_output',call_id:'two',output:returned?{audio:{start_seconds:0}}:'unavailable'}
    ];
    const t=trial({duration:20000,frames,reported,audioReads});
    await run('--live','lunch',{...t.options,includeAudio});
    const [r]=t.results();
    assert.equal(r.basis,'headDown');
    assert.equal(r.visits[0].summary.includes('Clicks'),includeAudio && returned);
    assert.deepEqual(r.visits[0].intakeSeconds,[]);
  }
});

test('all-four retest accepts short bouts in one stay, skips water and refuses unsampled time',async()=>{
  const frames=Array.from({length:40},(_,i)=>i);
  const posture={from:0,to:40,clearIntake:false,intakeSeconds:[],
    headDown:[{from:0,to:12},{from:22,to:30}],summary:'She lowered her head twice.'};
  const t=trial({frames,duration:40000,reported:posture});
  await run('--live','all-four',t.options);
  const results=t.results();
  assert.deepEqual(results.map(r=>r.clip),['breakfast','lunch']);
  assert.deepEqual(results.map(r=>r.result),['Ate','Ate']);
  assert.equal(results[1].basis,'headDown');
  assert.equal(results[1].visits[0].bestHeadDownSeconds,20);
  assert.deepEqual(results[1].visits[0].intakeSeconds,[]);
  assert.match(t.logs.at(-1),/Calibration summary — 2\/2 matched/);
  assert.equal(t.paths.length,2);
  assert.equal(t.calls.length,6);
  assert.ok(t.buffers.every(b=>b.every(x=>x===0)));
  const sparse=trial({frames:[...frames.slice(1),2,2,2],duration:40000,reported:posture});
  await run('--live','breakfast',sparse.options);
  assert.equal(sparse.results()[0].visits[0].bestHeadDownSeconds,19);
  assert.equal(sparse.results()[0].result,'Hasn’t eaten');
});

test('shareable results exclude incidental drinking from meal matches and omit private details',async()=>{
  const audioReads=[
    {type:'video_read_call',call_id:'two',start_seconds:0,end_seconds:10},
    {type:'video_read_call_output',call_id:'two',output:{audio:{start_seconds:0}}}
  ];
  for(const water of ['PASSING_BY','EATING_DRY','DRINKING']) {
    const t=trial({audioReads,reported:i=>({
      summary:'Private details.',headDown:[{from:2,to:6}],
      sound:'dry_clicks',soundSeconds:[2,4],
      ...(i===2 && water!=='EATING_DRY'?{activity:water,station:'water',intakeSeconds:[],
        clearIntake:false,sound:'none',headDown:[]}: {})
    })});
    await run('--live','all-four',{...t.options,includeAudio:true});
    const summary=t.logs.at(-1);
    assert.ok(summary.includes(water==='EATING_DRY'?'2/2 matched':'1/2 matched'));
    assert.match(summary,/breakfast .*audio returned .*dry_clicks/);
    assert.match(summary,/lunch .*audio returned/);
    assert.match(summary,/Estimated total for 2 clips \$0.19680/);
    assert.doesNotMatch(summary,/Private details|local-test-key|file-synthetic|RingVideo_/);
  }
  const noAudio=trial();
  await run('--live','all-four',{...noAudio.options,includeAudio:true});
  assert.match(noAudio.logs.at(-1),/audio unverified/);
});

test('calibration processes only breakfast and lunch separately with no water retest or disclosure of meal labels',async()=>{
  const t=trial();
  await run('--live','all',t.options);
  assert.deepEqual(t.calls,Array(2).fill(['POST files','POST responses','DELETE file-synthetic']).flat());
  assert.deepEqual(t.results().map(r=>r.clip),['breakfast','lunch']);
  assert.ok(t.results().every(r=>r.result==='Ate' && r.estimatedStandardUSD===0.0984));
  assert.deepEqual(t.results()[1].visits[0].intakeSeconds,[2,4]);
  assert.ok(t.buffers.every(data=>data.every(b=>b===0)));
  assert.doesNotMatch(t.logs.join(' '),/local-test-key|file-synthetic/);
});

test('wrong meal or a single inspected bite fails the eating check',async()=>{
  for(const [name,config] of [['breakfast',{reported:{station:'middle'}}],['lunch',{frames:[2]}]]) {
    const t=trial(config);
    await run('--live',name,t.options);
    assert.equal(t.results()[0].result,'Hasn’t eaten');
    const [result]=t.results();
    assert.match(result.reason,/intake rule/);
    assert.equal(result.visits[0].inspectedIntakeCount,name==='breakfast'?2:1);
    assert.equal(t.paths.length,1);
  }
});

test('reported station is visible locally and occlusion cannot prove a meal',async()=>{
  const t=trial({reported:{station:'obscured'}});
  await run('--live','lunch',t.options);
  const [result]=t.results();
  assert.equal(result.expectedStation,'dispenser');
  assert.equal(result.visits[0].reportedStation,'obscured');
  assert.equal(result.visits[0].reportedActivity,'EATING_DRY');
  assert.equal(result.visits[0].activity,'INVESTIGATING');
  assert.equal(result.result,'Hasn’t eaten');
});

test('paid calibration skips out-of-window exports and refuses to upload across the cutoff',async()=>{
  for(const time of ['130000','135950','135951','140000','181000','080000']){
    const file='/private/test clips/RingVideo_20270704_'+time+'.mp4';
    const t=trial();
    await run('--live','lunch',{...t.options,file});
    const eligible=['130000','135950'].includes(time);
    assert.deepEqual(t.paths,time.startsWith('13')?[file]:[]);
    assert.equal(t.calls.length,eligible?3:0);
    if(eligible) assert.equal(t.results()[0].result,'Ate');
    else assert.match(t.logs.join(' '),/No upload/);
    assert.ok(t.buffers.every(b=>b.every(x=>x===0)));
    assert.doesNotMatch(t.logs.join(' '),/20270704|private/);
  }
  const t=trial();
  for(const name of ['water','dinner']) await run('--live',name,t.options);
  await assert.rejects(run('--live','all',{...t.options,file:'RingVideo_20270704_131000.mp4'}));
  await assert.rejects(run('--live','lunch',{...t.options,file:'RingVideo_20270704_991000.mp4'}));
  await assert.rejects(run('--live','breakfast',{...t.options,file:'unrelated.mp4'}));
  assert.deepEqual(t.paths,[]);
  assert.deepEqual(t.calls,[]);
});

test('an unconfirmed deletion prevents any further clip uploads',async()=>{
  const t=trial({deleteStatus:404});
  await assert.rejects(run('--live','all',t.options),/cleanup/);
  assert.equal(t.paths.length,1);
  assert.match(t.logs.join(' '),/Deletion unconfirmed/);
  assert.equal(t.results().length,0);
});

test('offline checks and rejected arguments cannot initiate API calls',async()=>{
  const t=trial();
  await run('--check','water',t.options);
  assert.match(t.paths[0],/20261229_150119/);
  await run('--check','all',t.options);
  await assert.rejects(run('--live','../other',t.options));
  await assert.rejects(run('--live','all',{...t.options,apiKey:''}));
  assert.equal(t.paths.length,3);
  assert.deepEqual(t.calls,[]);
});
