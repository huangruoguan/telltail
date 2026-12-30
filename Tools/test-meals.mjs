// Local calibration. No access to a saved diary or the Ring account.
import {spawnSync} from 'node:child_process';
import {basename} from 'node:path';
import {apiFailure} from './api-failure.mjs';
import {analyzeClip} from '../backend/video.mjs';
import {observations,matchingSounds} from '../backend/analysis.mjs';
import {bestHeadDownSeconds,headDownRule} from '../backend/feeding.mjs';
import {blank,dryWindowAt,instant,localDay,snapshot} from '../backend/diary.mjs';

// The recording name, local time and meal under test stay on the Mac.
const clips={
  breakfast:'20261228_080105',
  lunch:'20261229_130019',
  dinner:'20261229_180241',
  water:'20261229_150119'
};

function recordingStart(file) {
  const match=/^RingVideo_(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.mp4$/.exec(basename(file));
  if(!match || +match[4]>23 || +match[5]>59 || +match[6]>59)
    throw new Error('Expected a RingVideo_YYYYMMDD_HHMMSS.mp4 export. No upload.');
  const [,year,month,day,hour,minute,second]=match;
  return instant(`${year}-${month}-${day}`,60*Number(hour)+Number(minute),blank().timeZone)+1000*Number(second);
}

// Standard GPT-6.3 Astra prices per million tokens, 30-minute cache writes.
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
function estimatedUSD({input,output,cached,cacheWrite}) {
  if(input===null || output===null) return null;
  const hits=cached??0, writes=cacheWrite??0;
  if(hits+writes>input) return null;
  const [read,hit,write,out]=input>272000?[16,0.8,20,60]:[8,0.4,10,40];
  return ((input-hits-writes)*read+hits*hit+writes*write+output*out)/1e6;
}

function prepareClip(clip,includeAudio) {
  const {stdout:data,status}=spawnSync('.build/calibration-clip',[clip,includeAudio?'--audio':'--silent'],{
    env:{},timeout:60000,maxBuffer:128*1024*1024,stdio:['ignore','pipe','ignore']
  });
  if(status!==0 || !data || data.length<16 || data.toString('ascii',8,12)!=='ftyp') {
    throw new Error('The requested tracks could not be verified. No upload for this clip.');
  }
  return data;
}

function verdict(name,visits,start,now) {
  // Run the same food and time-window checks as the PWA, in memory only.
  const diary={...blank(),visits};
  const day=snapshot(diary,0,localDay(start,diary.timeZone),now,false);
  const meal=day.meals.find(m=>m.id===name);
  const result=meal.ate?'Ate':'Hasn’t eaten';
  const reason=meal.basis==='headDown'?'Sustained head-down feeding at the PETKIT tray.':
    meal.ate?'Visible bites matched the food and meal window.':'No visit passed the dry food intake rule.';
  return {result,matched:meal.ate,expectedStation:'dispenser',reason,basis:meal.basis};
}

// Calibration labels are checked locally, after the response. Keep this
// copyable summary free of paths, IDs, free-form text and household details.
function summaryLine(name,decision,visits,metrics) {
  const details=[decision.result,decision.basis??decision.reason];
  const stations=[...new Set(visits.map(v=>v.reportedStation))];
  if(stations.length) details.push(stations.join('/'));
  if(metrics.audioReadRanges!==undefined) {
    details.push(metrics.audioReadRanges?'audio returned':'audio unverified');
    const sounds=[...new Set(visits.filter(v=>v.matchingFoodSoundSeconds.length>=2)
      .map(v=>v.reportedSound))];
    if(sounds.length) details.push(sounds.join('/'));
  }
  return [name,...details].filter(Boolean).join(' | ');
}

async function analyze(name,mode,{apiKey,load,send,report,file,includeAudio}) {
  const path=file??`Local/Clips/RingVideo_${clips[name]}.mp4`;
  const start=recordingStart(path);
  const window=dryWindowAt(blank(),start);
  if(mode==='--live' && window?.id!==name) {
    report(`Skipping ${name}. Outside its dry food window. No upload.`);
    return;
  }
  const data=load(path,includeAudio);
  const duration=data.readUInt32BE(0);
  report(`Verified ${name} clip, ${duration/1000}s, one video track, ${includeAudio?'one AAC audio track':'no audio'}.`);
  // Local exports cannot be trimmed by the Ring download request.
  if(window?.id!==name || start+duration>window.monitoringEnds) {
    data.fill(0);
    report(`Skipping ${name}. Recording extends outside the dry food window. No upload.`);
    return;
  }
  if(mode==='--check') {
    data.fill(0);
    return;
  }

  const began=performance.now();
  let upload=false,deleted=false,stage='upload',failed;
  const request=async (url,options)=>{
    const phase=options.method==='DELETE'?'cleanup':url.endsWith('/responses')?'analysis':'upload';
    stage=phase;
    const response=await send(url,options);
    if(!response.ok && !failed) failed=await apiFailure(phase,response);
    if(phase==='upload' && response.ok) upload=true;
    if(phase==='cleanup' && response.ok) deleted=(await response.clone().json()).deleted===true;
    return response;
  };
  try {
    const {output,metrics}=await analyzeClip(data.subarray(4),{apiKey,request,includeAudio});
    if(!deleted) throw new Error('Deletion unconfirmed.');
    stage='diary validation';
    const visits=observations(output,start,duration,i=>i);
    const cost=estimatedUSD(metrics);
    const seconds=iso=>(Date.parse(iso)-start)/1000;
    const {matched,...decision}=verdict(name,visits,start,start+duration);
    // Show only validated enums and counts for calibration. Never store them
    // in the diary or tell the model which answer the owner expects.
    const details=visits.map((v,i)=>({
        reportedStation:output.visits[i].station,reportedActivity:output.visits[i].activity,
        clearIntake:output.visits[i].clearIntake,
        inspectedIntakeCount:new Set(output.visits[i].intakeSeconds).size,
        ...(includeAudio?{reportedSound:output.visits[i].sound,
          matchingFoodSoundSeconds:matchingSounds(output.visits[i],v,start,output.audioRanges)}:{}),
        bestHeadDownSeconds:bestHeadDownSeconds(v.headDown),
        headDown:(v.headDown??[]).map(t=>[seconds(t.start),seconds(t.end)]),
        activity:v.activity,summary:v.summary,from:seconds(v.start),to:seconds(v.end),
        intakeSeconds:v.intake.map(seconds)
      }));
    report(JSON.stringify({clip:name,...decision,headDownRule,visits:details,
      secondsElapsed:Math.round((performance.now()-began)/100)/10,
      ...metrics,estimatedStandardUSD:cost===null?null:Number(cost.toFixed(5))},null,2));
    return {cost,matched,line:summaryLine(name,decision,details,metrics)};
  } catch {
    throw new Error(failed??
      `Could not complete ${stage==='cleanup' && deleted?'analysis':stage}.`);
  } finally {
    data.fill(0);
    if(deleted) report('OpenAI confirmed deletion of the uploaded file.');
    else if(upload) report('Deletion unconfirmed. The upload requested a one-hour expiry.');
  }
}

export async function run(mode,selection,{apiKey,load=prepareClip,send=fetch,report=console.log,file,includeAudio=false}={}) {
  const names=selection==='all-four'?Object.keys(clips):selection==='all'?['breakfast','lunch']:[selection];
  if(!['--check','--live'].includes(mode) || !names.every(k=>Object.hasOwn(clips,k))) {
    throw new Error('Use Tools/test-meals --check or Tools/test-meals --live.');
  }
  if(file!==undefined && names.length!==1) throw new Error('Choose one meal per custom recording.');
  if(mode==='--live' && !apiKey) throw new Error('No Telltail key. No upload.');
  const results=[];
  for(const name of names) {
    // Do not start the next upload until the previous deletion is confirmed.
    const result=await analyze(name,mode,{apiKey,load,send,report,file,includeAudio});
    if(result) results.push(result);
  }
  if(mode==='--check') report('Offline check complete. No upload or model call.');
  else if(results.length>1) {
    const costs=results.map(r=>r.cost);
    const total=costs.every(Number.isFinite)?
      `Estimated total for ${results.length} clips $${costs.reduce((a,b)=>a+b,0).toFixed(5)}`:'Cost unavailable';
    report([`Calibration summary — ${results.filter(r=>r.matched).length}/${results.length} matched`,
      ...results.map(r=>r.line),total,'All temporary upload deletions confirmed.'].join('\n'));
  }
}

if(import.meta.main) {
  const apiKey=process.env.OPENAI_API_KEY_TELLTAIL_LOCAL?.trim();
  delete process.env.OPENAI_API_KEY_TELLTAIL_LOCAL;
  try {
    if(![5,6].includes(process.argv.length) || !['--audio','--silent'].includes(process.argv[3]))
      throw new Error('Use the Tools/test-meals launcher.');
    await run(process.argv[2],process.argv[4],{apiKey,includeAudio:process.argv[3]==='--audio',file:process.argv[5]});
  } catch(error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
