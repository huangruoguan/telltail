import {RequestError} from './auth.mjs';
import {downloadTarget,timingToleranceMs} from './ring-download.mjs';

export const maxSize=128*1024*1024;

function check(ok) {
  if(!ok) throw new RequestError(502,'Recording unavailable.');
}

function clipDuration(headers) {
  let duration=null;
  for(const header of ['x-media-length','x-media-duration']) {
    const raw=headers.get(header);
    if(raw===null) continue;
    const value=Number(raw);
    check(/^\d{1,6}(?:\.\d{1,6})?$/.test(raw) && Number.isSafeInteger(value) &&
      value>0 && value<=900000 && (duration===null || duration===value));
    duration=value;
  }
  return duration;
}

// No files, disk cache, object storage, request logs or user-facing media URLs.
// Clear both the stream chunks and the consumer's temporary copy.
async function readMP4(response,limit) {
  const reader=response.body?.getReader();
  const size=Number(response.headers.get('content-length'));
  const chunks=[];
  let total=0;
  try {
    check(reader && /^video\/mp4(?:;|$)/i.test(response.headers.get('content-type')??''));
    check(Number.isSafeInteger(size) && size>=0 && size<=limit);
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

// The standalone reader consumes a Ring recording without saving it.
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
  let start,reported,bytes,response;
  const signal=AbortSignal.timeout(timeoutMs);
  try {
    response=await request(uri,{redirect:'manual',cache:'no-store',method:'POST',signal,
      headers:{Authorization:'Bearer '+ringToken,Hardware_Id:hardwareID,'Content-Type':'application/json','User-Agent':'Telltail/0.1'},
      body:JSON.stringify({timestamp:at,duration:durationMs,audio_options:{audio_enabled:true}})});
    if(response.status===303) {
      const target=downloadTarget(response.headers.get('location'));
      await response.body?.cancel();
      response=undefined;
      check(stillSelected());
      // One fresh GET, no POST headers or body, no cookies or referrer.
      // Both legs share the timeout. Never follow a second redirect.
      response=await request(target,{method:'GET',redirect:'manual',cache:'no-store',
        credentials:'omit',referrerPolicy:'no-referrer',signal});
    }
    check(response.status===200);
    ({start,reported}=interval(response,at,durationMs,window));
    bytes=await readMP4(response,limit);
  } catch {
    if(response?.body && !response.body.locked) await response.body.cancel().catch(()=>{});
    throw new RequestError(502,'Recording unavailable.');
  }
  try {
    return await consume(bytes,start,reported);
  } finally {bytes.fill(0)}
}

function interval(response,at,durationMs,window) {
  const timestamp=response.headers.get('x-media-timestamp');
  const start=Number(timestamp);
  check(/^\d+$/.test(timestamp) && Number.isSafeInteger(start) && start>0);
  const reported=clipDuration(response.headers);
  const actualMs=reported??durationMs;
  check(Math.abs(actualMs-durationMs)<=timingToleranceMs);
  check(Math.abs(start-at)<=timingToleranceMs);
  // Rounding must never widen the authorization interval.
  check(!window || (start>=window.opens && start+actualMs<=window.monitoringEnds));
  return {start,reported};
}

// A worker receives a single short-lived capability, never a Ring bearer token.
export async function consumeDownload({target,at,durationMs,bounds},request,consume) {
  const response=await request(downloadTarget(target),{method:'GET',redirect:'error',
    credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(30000)});
  let bytes;
  try {
    check(response.status===200 && durationMs>0 && durationMs<=150000);
    const {start,reported}=interval(response,at,durationMs,bounds);
    // A complete HTTP 200 may omit the length. Partial 206 was rejected.
    const length=reported??durationMs;
    check(length<=150000);
    bytes=await readMP4(response,48*1024*1024);
    return await consume(bytes,start,length);
  } finally {
    bytes?.fill(0);
    if(!response.body?.locked) await response.body?.cancel().catch(()=>{});
  }
}
