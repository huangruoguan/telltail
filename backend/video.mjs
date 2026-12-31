import {withRingClip,maxSize} from './ring-clip.mjs';
import {format,instructions,eventFormat,eventInstructions,otherEvent} from './analysis.mjs';
import {requireThat,RequestError} from './auth.mjs';

const api='https://api.openai.com/v1';
const check=ok=>requireThat(ok,502,'Analysis unavailable.');
const timeout=ms=>AbortSignal.timeout(ms);
const options={redirect:'error',cache:'no-store'};

// The worker can grant one extra send only after an explicit rejection.
// Lost connections, timeouts, and invalid successful responses never loop.
async function submit(send,phase,guard) {
  for(let n=0;n<2;n++) {
    const response=await send();
    if(response.ok) return response.json();
    if(!guard || !await guard.rejected(response,phase)) break;
  }
  check(false);
}

async function upload(request,auth,bytes,guard) {
  const form=new FormData();
  form.append('purpose','user_data');
  form.append('expires_after[anchor]','created_at');
  form.append('expires_after[seconds]','3600');
  form.append('file',new Blob([bytes],{type:'video/mp4'}),'observation.mp4');
  const {id}=await submit(()=>request(api+'/files',{...options,method:'POST',headers:auth,body:form,
    signal:timeout(guard?45000:90000)}),'upload',guard);
  check(typeof id==='string' && /^file[-_][a-z0-9_-]+$/i.test(id));
  return id;
}

async function erase(request,auth,id) {
  for(let attempt=0;attempt<3;attempt++) {
    try {
      const r=await request(api+'/files/'+encodeURIComponent(id),{
        ...options,method:'DELETE',headers:auth,signal:timeout(10000)
      });
      if(r.status===404 || (r.ok && (await r.json()).deleted===true)) return;
    } catch { /* Never log provider errors or identifiers. */ }
  }
  throw new RequestError(502,'Temporary upload cleanup could not be verified.');
}

async function inspect(request,auth,id,includeAudio,guard,includeEvents) {
  const body={model:'gpt-6.3-astra',store:false,tools:[{type:'video_read',execution:'server'}],
    instructions:includeEvents?eventInstructions:instructions,
    text:{format:includeEvents?eventFormat:format},input:[{role:'user',content:[
      {type:'input_video_reference',execution:'server',file_id:id},
      {type:'input_text',text:(includeEvents?'Return cat visits and otherEvent for the entire video. ':
        'Return the cat diary observations for this entire video. ')+(includeAudio?
        'Request frames and audio together with video_read. If audio is unavailable use frames alone.':
        'This recording is silent. Read only frames and report no sound cues.')}
    ]}]};
  if(guard) {
    body.max_output_tokens=4096;
    body.max_tool_calls=6;
    body.service_tier='default';
    await guard.start();
  }
  // Reuse the same temporary file. Deletion runs once in the outer finally.
  const response=await submit(()=>request(api+'/responses',{...options,method:'POST',
    headers:{...auth,'Content-Type':'application/json'},signal:timeout(guard?120000:180000),
    body:JSON.stringify(body)}),'model',guard);
  guard?.usage(response.usage);
  check(response.status==='completed' && Array.isArray(response.output));
  const calls=new Map(response.output.filter(c=>c.type==='video_read_call' && c.call_id &&
    (!c.status || c.status==='completed')).map(c=>[c.call_id,c]));
  const inspected=new Set(), audioRanges=[];
  for(const read of response.output) {
    const call=calls.get(read.call_id);
    if(read.type!=='video_read_call_output' || !call || !read.output || typeof read.output!=='object') continue;
    // Hosted reads can return frames and audio in separate results. A request
    // for audio alone doesn't establish that the model received any.
    const audio=read.output.audio;
    if(includeAudio && Number.isFinite(audio?.start_seconds) && audio.start_seconds>=0) {
      const from=Math.max(audio.start_seconds,call.start_seconds??0);
      const to=Math.min(call.end_seconds??Infinity,audio.end_seconds??Infinity,
        Number.isFinite(audio.duration_seconds)?audio.start_seconds+audio.duration_seconds:Infinity);
      if(to>from && Number.isFinite(to)) audioRanges.push({from,to});
    }
    const frames=read.output.frames??[];
    check(Array.isArray(frames));
    for(const frame of frames) {
      check(Number.isFinite(frame.timestamp_seconds) && frame.timestamp_seconds>=0);
      inspected.add(Math.floor(frame.timestamp_seconds));
    }
  }
  check(inspected.size>0);
  const content=response.output.filter(o=>o.type==='message').flatMap(o=>o.content);
  check(content.length===1 && content[0].type==='output_text');
  const parsed=JSON.parse(content[0].text);
  // A reported bite cannot count in a second that GPT never inspected.
  for(const v of parsed.visits) v.intakeSeconds=v.intakeSeconds.filter(second=>inspected.has(second));
  // Only numeric usage data may leave the adapter alongside the observations.
  const usage=response.usage;
  const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
  return {output:{visits:parsed.visits,inspected,audioRanges,
    ...(includeEvents?{otherEvent:otherEvent(parsed.otherEvent,parsed.visits.length>0)}:{})},metrics:{
    input:count(usage?.input_tokens),output:count(usage?.output_tokens),
    cached:count(usage?.input_tokens_details?.cached_tokens),
    cacheWrite:count(usage?.input_tokens_details?.cache_write_tokens),
    inspectedSeconds:inspected.size,
    ...(includeAudio?{audioReadRanges:audioRanges.length}:{})
  }};
}

// Take ownership of the MP4 buffer. Both the Ring worker and the
// one-shot local calibration tool use the same upload and cleanup path.
export async function analyzeClip(bytes,{apiKey,request=fetch,stillSelected=()=>true,includeAudio=false,includeEvents=false,guard}) {
  const auth={Authorization:'Bearer '+apiKey};
  let id;
  try {
    try {
      check(apiKey && stillSelected() && bytes.length>12 && bytes.length<=maxSize &&
        bytes.toString('ascii',4,8)==='ftyp');
      id=await upload(request,auth,bytes,guard);
      guard?.uploaded();
    } finally {bytes.fill(0)}
    check(stillSelected());
    return await inspect(request,auth,id,includeAudio,guard,includeEvents);
  } catch(error) {
    if(id && error?.name==='TimeoutError') guard?.modelTimeout();
    // Provider errors can contain request bodies, URLs and credentials.
    throw new RequestError(502,'Analysis unavailable.');
  } finally {
    if(id) {
      try {await erase(request,auth,id)}
      catch(e) {guard?.cleanupFailed();throw e}
    }
  }
}

// Invoked only by a trusted worker with the verified event's recording range.
// No browser route or environment switch enables paid calls in the local app.
export function videoReader({ringToken,hardwareID,apiKey,request=fetch}) {
  check(ringToken && hardwareID && apiKey);
  return (event,durationMs,stillSelected,window)=>
    withRingClip({ringToken,hardwareID,request},event,durationMs,stillSelected,window,async(bytes,start,reportedMs)=>{
      const actualMs=reportedMs??durationMs;
      const {output}=await analyzeClip(bytes,{apiKey,request,stillSelected:()=>stillSelected(start,actualMs),includeAudio:true});
      return {start,durationMs:actualMs,output};
    });
}
