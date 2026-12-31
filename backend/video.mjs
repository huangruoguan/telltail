import {format,instructions} from './analysis.mjs';
import {requireThat,RequestError} from './auth.mjs';

const api='https://api.openai.com/v1';
const maxSize=128*1024*1024;
const check=ok=>requireThat(ok,502,'Analysis unavailable.');
const timeout=ms=>AbortSignal.timeout(ms);
const options={redirect:'error',cache:'no-store'};

// No files, disk cache, object storage, request logs or user-facing media URLs.
// The only copy owned by the worker is a bounded, temporary buffer.
async function readMP4(response) {
  const reader=response.body?.getReader();
  const size=Number(response.headers.get('content-length'));
  const chunks=[];
  let total=0;
  try {
    check(reader && size<=maxSize && /^video\/mp4(?:;|$)/i.test(response.headers.get('content-type')??''));
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      chunks.push(value);
      total+=value.length;
      check(total<=maxSize);
    }
    check(total>12 && (!size || total===size));
    const bytes=Buffer.concat(chunks,total);
    if(bytes.toString('ascii',4,8)!=='ftyp') {bytes.fill(0);check(false)}
    return bytes;
  } finally {
    for(const chunk of chunks) chunk.fill(0);
    if(reader) await reader.cancel().catch(()=>{});
  }
}

async function upload(request,auth,bytes) {
  const form=new FormData();
  form.append('purpose','user_data');
  form.append('expires_after[anchor]','created_at');
  form.append('expires_after[seconds]','3600');
  form.append('file',new Blob([bytes],{type:'video/mp4'}),'observation.mp4');
  const response=await request(api+'/files',{...options,method:'POST',headers:auth,body:form,signal:timeout(90000)});
  check(response.ok);
  const {id}=await response.json();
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

async function inspect(request,auth,id,includeAudio) {
  const body={model:'gpt-6.3-astra',store:false,tools:[{type:'video_read',execution:'server'}],
    instructions,text:{format},input:[{role:'user',content:[
      {type:'input_video_reference',execution:'server',file_id:id},
      {type:'input_text',text:'Return the cat diary observations for this entire video. '+(includeAudio?
        'Request frames and audio together with video_read. If audio is unavailable use frames alone.':
        'This recording is silent. Read only frames and report no sound cues.')}
    ]}]};
  const result=await request(api+'/responses',{...options,method:'POST',headers:{...auth,'Content-Type':'application/json'},
    signal:timeout(180000),body:JSON.stringify(body)});
  check(result.ok);
  const response=await result.json();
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
  return {output:{visits:parsed.visits,inspected,audioRanges},metrics:{
    input:count(usage?.input_tokens),output:count(usage?.output_tokens),
    cached:count(usage?.input_tokens_details?.cached_tokens),
    cacheWrite:count(usage?.input_tokens_details?.cache_write_tokens),
    inspectedSeconds:inspected.size,
    ...(includeAudio?{audioReadRanges:audioRanges.length}:{})
  }};
}

// Take ownership of the MP4 buffer. Both the Ring worker and the
// one-shot local calibration tool use the same upload and cleanup path.
export async function analyzeClip(bytes,{apiKey,request=fetch,stillSelected=()=>true,includeAudio=false}) {
  const auth={Authorization:'Bearer '+apiKey};
  let id;
  try {
    try {
      check(apiKey && stillSelected() && bytes.length>12 && bytes.length<=maxSize &&
        bytes.toString('ascii',4,8)==='ftyp');
      id=await upload(request,auth,bytes);
    } finally {bytes.fill(0)}
    check(stillSelected());
    return await inspect(request,auth,id,includeAudio);
  } catch {
    // Provider errors can contain request bodies, URLs and credentials.
    throw new RequestError(502,'Analysis unavailable.');
  } finally {
    if(id) await erase(request,auth,id);
  }
}

// A temporary download can be checked without an API key or any GPT request.
// The consumer only borrows the buffer until its promise settles.
export async function withRingClip({ringToken,hardwareID,request},event,durationMs,stillSelected,window,consume) {
  const {deviceID,at}=event;
  check(ringToken && hardwareID && typeof request==='function');
  check(Number.isSafeInteger(durationMs) && durationMs>0 && durationMs<=900000 &&
    Number.isSafeInteger(at) && at>0 && at<=Date.now() && stillSelected());
  // Ring's opaque IDs can include dots. Keep the selected ID in one path segment.
  check(typeof deviceID==='string' && deviceID.length>0 && !/^(?:\.|\.\.)$|[\/\\?#\x00-\x1f]/.test(deviceID));
  const uri='https://api.amazonvision.com/v1/devices/'+encodeURIComponent(deviceID)+'/media/video/download';
  let start,bytes;
  try {
    const response=await request(uri,{...options,method:'POST',signal:timeout(90000),
      headers:{Authorization:'Bearer '+ringToken,Hardware_Id:hardwareID,'Content-Type':'application/json','User-Agent':'Telltail/0.1'},
      body:JSON.stringify({timestamp:at,duration:durationMs,audio_options:{audio_enabled:true}})});
    start=Number(response.headers.get('x-media-timestamp'));
    if(response.status!==200 || !Number.isSafeInteger(start) || start<=0 || Math.abs(start-at)>1000 ||
        (window && (start<window.opens || start+durationMs>window.monitoringEnds))) {
      await response.body?.cancel();
      check(false);
    }
    bytes=await readMP4(response);
  } catch {
    throw new RequestError(502,'Analysis unavailable.');
  }
  try {
    return await consume(bytes,start);
  } finally {bytes.fill(0)}
}

// Invoked only by a trusted worker with the verified event's recording range.
// No browser route or environment switch enables paid calls in the local app.
export function videoReader({ringToken,hardwareID,apiKey,request=fetch}) {
  check(ringToken && hardwareID && apiKey);
  return (event,durationMs,stillSelected,window)=>
    withRingClip({ringToken,hardwareID,request},event,durationMs,stillSelected,window,async(bytes,start)=>{
      const {output}=await analyzeClip(bytes,{apiKey,request,stillSelected:()=>stillSelected(start),includeAudio:true});
      return {start,durationMs,output};
    });
}
