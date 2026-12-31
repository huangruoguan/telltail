import {RequestError} from './auth.mjs';

export const maxSize=128*1024*1024;
// Only errors constructed here may reach the owner. Upstream exceptions can
// contain signed URLs, authorization headers, or parts of a response body.
class ClipFailure extends RequestError {}
function check(ok,message='Recording unavailable.') {
  if(!ok) throw new ClipFailure(502,message);
}
function statusMessage(status) {
  if(!Number.isInteger(status) || status<100 || status>599) return 'Unexpected Ring response.';
  if(status>=300 && status<400) return 'Ring returned HTTP '+status+'. No redirect was followed.';
  if(status===206) return 'Ring returned only part of the requested recording (HTTP 206).';
  return 'Ring’s media endpoint returned HTTP '+status+'.';
}

// No files, disk cache, object storage, request logs or user-facing media URLs.
// Clear both the stream chunks and the consumer's temporary copy.
async function readMP4(response,limit) {
  const reader=response.body?.getReader();
  const size=Number(response.headers.get('content-length'));
  const chunks=[];
  let total=0;
  try {
    check(reader && /^video\/mp4(?:;|$)/i.test(response.headers.get('content-type')??''),
      'Ring did not return an MP4 video stream.');
    check(Number.isSafeInteger(size) && size>=0 && size<=limit,'Invalid or excessive recording size.');
    while(true) {
      const {done,value}=await reader.read();
      if(done) break;
      chunks.push(value);
      total+=value.length;
      check(total<=limit,'The recording exceeded the in-memory size limit.');
    }
    check(total>12 && (!size || total===size),'The MP4 download was empty or incomplete.');
    const bytes=Buffer.concat(chunks,total);
    if(bytes.toString('ascii',4,8)!=='ftyp') {bytes.fill(0);check(false,'Unrecognized MP4 header.')}
    return bytes;
  } finally {
    for(const chunk of chunks) chunk.fill(0);
    if(reader) await reader.cancel().catch(()=>{});
  }
}

// A temporary download can be checked without an API key or any GPT request.
// The consumer only borrows the buffer until its promise settles.
export async function withRingClip({ringToken,hardwareID,request,clock=Date.now,
  limit=maxSize,timeoutMs=90000,diagnostic=false},event,durationMs,stillSelected,window,consume) {
  const {deviceID,at}=event;
  check(ringToken && hardwareID && typeof request==='function' && limit>0 && limit<=maxSize);
  check(Number.isSafeInteger(durationMs) && durationMs>0 && durationMs<=900000 &&
    Number.isSafeInteger(at) && at>0 && at<=clock() && stillSelected());
  // Ring's opaque IDs can include dots. Keep the selected ID in one path segment.
  check(typeof deviceID==='string' && deviceID.length>0 && !/^(?:\.|\.\.)$|[\/\\?#\x00-\x1f]/.test(deviceID));
  const uri='https://api.amazonvision.com/v1/devices/'+encodeURIComponent(deviceID)+'/media/video/download';
  let start,bytes,response;
  const signal=AbortSignal.timeout(timeoutMs);
  try {
    // In the diagnostic inspect the status without following a redirect or
    // reading its Location. Never forward the access token to another host.
    response=await request(uri,{redirect:diagnostic?'manual':'error',cache:'no-store',method:'POST',signal,
      headers:{Authorization:'Bearer '+ringToken,Hardware_Id:hardwareID,'Content-Type':'application/json','User-Agent':'Telltail/0.1'},
      body:JSON.stringify({timestamp:at,duration:durationMs,audio_options:{audio_enabled:true}})});
    check(response.status===200,statusMessage(response.status));
    start=Number(response.headers.get('x-media-timestamp'));
    const length=response.headers.get('x-media-length');
    check(length===null || Number(length)===durationMs,'Ring returned a different clip duration.');
    check(Number.isSafeInteger(start) && start>0,'Ring did not supply a valid clip start time.');
    const offset=start-at;
    check(Math.abs(offset)<=1000,'The returned recording started over one second outside the requested start time.');
    check(!window || (start>=window.opens && start+durationMs<=window.monitoringEnds),
      'The recording was outside the approved time range. It started '+Math.abs(offset)+' ms '+
      (offset<0?'early.':'late.'));
    bytes=await readMP4(response,limit);
  } catch(e) {
    if(response?.body && !response.body.locked) await response.body.cancel().catch(()=>{});
    if(diagnostic) {
      if(e instanceof ClipFailure) throw e;
      throw new RequestError(502,signal.aborted?'Ring media request timed out.':
        response?'Reading the recording stream failed.':'Ring media request failed before a response arrived.');
    }
    throw new RequestError(502,'Recording unavailable.');
  }
  try {
    return await consume(bytes,start);
  } finally {bytes.fill(0)}
}
