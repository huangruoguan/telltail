import {requireThat,RequestError} from './auth.mjs';

export const maxSize=128*1024*1024;
const check=ok=>requireThat(ok,502,'Recording unavailable.');
const options={redirect:'error',cache:'no-store'};

// No files, disk cache, object storage, request logs or user-facing media URLs.
// Clear both the stream chunks and the consumer's temporary copy.
async function readMP4(response,limit) {
  const reader=response.body?.getReader();
  const size=Number(response.headers.get('content-length'));
  const chunks=[];
  let total=0;
  try {
    check(reader && Number.isSafeInteger(size) && size>=0 && size<=limit &&
      /^video\/mp4(?:;|$)/i.test(response.headers.get('content-type')??''));
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      chunks.push(value);
      total+=value.length;
      check(total<=limit);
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

// A temporary download can be checked without an API key or any GPT request.
// The consumer only borrows the buffer until its promise settles.
export async function withRingClip({ringToken,hardwareID,request,clock=Date.now,
  limit=maxSize,timeoutMs=90000},event,durationMs,stillSelected,window,consume) {
  const {deviceID,at}=event;
  check(ringToken && hardwareID && typeof request==='function' && limit>0 && limit<=maxSize);
  check(Number.isSafeInteger(durationMs) && durationMs>0 && durationMs<=900000 &&
    Number.isSafeInteger(at) && at>0 && at<=clock() && stillSelected());
  // Ring's opaque IDs can include dots. Keep the selected ID in one path segment.
  check(typeof deviceID==='string' && deviceID.length>0 && !/^(?:\.|\.\.)$|[\/\\?#\x00-\x1f]/.test(deviceID));
  const uri='https://api.amazonvision.com/v1/devices/'+encodeURIComponent(deviceID)+'/media/video/download';
  let start,bytes;
  try {
    const response=await request(uri,{...options,method:'POST',signal:AbortSignal.timeout(timeoutMs),
      headers:{Authorization:'Bearer '+ringToken,Hardware_Id:hardwareID,'Content-Type':'application/json','User-Agent':'Telltail/0.1'},
      body:JSON.stringify({timestamp:at,duration:durationMs,audio_options:{audio_enabled:true}})});
    start=Number(response.headers.get('x-media-timestamp'));
    const length=response.headers.get('x-media-length');
    if(response.status!==200 || (length!==null && Number(length)!==durationMs) ||
        !Number.isSafeInteger(start) || start<=0 || Math.abs(start-at)>1000 ||
        (window && (start<window.opens || start+durationMs>window.monitoringEnds))) {
      await response.body?.cancel();
      check(false);
    }
    bytes=await readMP4(response,limit);
  } catch {
    throw new RequestError(502,'Recording unavailable.');
  }
  try {
    return await consume(bytes,start);
  } finally {bytes.fill(0)}
}
