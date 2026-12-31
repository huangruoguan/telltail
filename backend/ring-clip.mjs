import {RequestError} from './auth.mjs';

export const maxSize=128*1024*1024;
// Ring may round the start and duration independently.
export const timingToleranceMs=1000;
// Only errors constructed here may reach the owner. Upstream exceptions can
// contain signed URLs, authorization headers, or parts of a response body.
class ClipFailure extends RequestError {}
function check(ok,message='Recording unavailable.') {
  if(!ok) throw new ClipFailure(502,message);
}
function statusMessage(status) {
  if(!Number.isInteger(status) || status<100 || status>599) return 'Unexpected Ring response.';
  if(status>=300 && status<400) return 'Ring returned HTTP '+status+'. This redirect was blocked.';
  if(status===206) return 'Ring returned only part of the requested recording (HTTP 206).';
  return 'Ring’s media endpoint returned HTTP '+status+'.';
}

// Only expose bounded, decimal milliseconds. Never reflect header text,
// including duplicate fields combined into a comma-separated value.
function reportedMs(value) {
  if(value===null) return null;
  if(!/^\d{1,6}(?:\.\d{1,6})?$/.test(value) || Number(value)>900000) return 'invalid';
  return Number(value);
}

function clipDuration(headers) {
  let duration=null;
  for(const header of ['x-media-length','x-media-duration']) {
    const value=reportedMs(headers.get(header));
    if(value===null) continue;
    check(Number.isSafeInteger(value) && value>0 && (duration===null || duration===value),
      'Ring returned an invalid or inconsistent clip duration.');
    duration=value;
  }
  return duration;
}

// This exception is the exact TLS-verified hostname returned by Ring.
// Do not expand it to other regions or to a suffix match on amazon.dev.
const verifiedDownloadHost='download-us-east-1.prod.phoenix.devices.amazon.dev';
// Ring supplies a temporary capability in Location.
// Reject ambiguous authorities and dot segments before URL normalization.
export function downloadTarget(location) {
  check(location && location.length<=16384 && !/[^\x21-\x7e]|[\\#,]/.test(location),
    'Ring returned a missing or malformed download redirect.');
  const match=/^https:\/\/([a-z0-9.-]+)(?::443)?(\/[^?]*)\?(.+)$/i.exec(location);
  check(match,'Ring returned an invalid HTTPS download redirect.');
  const url=URL.parse(location);
  check(url && url.protocol==='https:' && !url.port && !url.username && !url.password &&
    url.hostname===match[1].toLowerCase() &&
    (url.hostname===verifiedDownloadHost ||
      /^download-[a-z0-9]+(?:-[a-z0-9]+){0,5}(?:\.prod)?\.(?:ring|amazonvision)\.com$/.test(url.hostname)),
    'Ring redirected to a host outside the approved download services.');
  check(match[2]==='/v1/download' && url.pathname===match[2],
    'Ring redirected to an unrecognized download path.');
  check([...url.searchParams].some(([key,value])=>
    /^(?:security_token|x-amz-signature|signature)$/i.test(key) && value.length>0),
    'Ring returned a download link without a recognized signature or token.');
  // Do not rebuild the query. Its exact encoding can be part of the signature.
  return url.href;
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
  const trackCheck=diagnostic==='tracks';
  check(!trackCheck || (durationMs<=5000 && window && at>=window.opens && at+durationMs<=window.monitoringEnds));
  // Ring's opaque IDs can include dots. Keep the selected ID in one path segment.
  check(typeof deviceID==='string' && deviceID.length>0 && !/^(?:\.|\.\.)$|[\/\\?#\x00-\x1f]/.test(deviceID));
  const uri='https://api.amazonvision.com/v1/devices/'+encodeURIComponent(deviceID)+'/media/video/download';
  let start,reported,bytes,response,redirected=false;
  const signal=AbortSignal.timeout(timeoutMs);
  try {
    response=await request(uri,{redirect:'manual',cache:'no-store',method:'POST',signal,
      headers:{Authorization:'Bearer '+ringToken,Hardware_Id:hardwareID,'Content-Type':'application/json','User-Agent':'Telltail/0.1'},
      body:JSON.stringify({timestamp:at,duration:durationMs,audio_options:{audio_enabled:true}})});
    if(response.status===303) {
      const target=downloadTarget(response.headers.get('location'));
      await response.body?.cancel();
      response=undefined;
      check(stillSelected(),'Camera access changed before the download.');
      // One fresh GET, no POST headers or body, no cookies or referrer.
      // Both legs share the timeout. Never follow a second redirect.
      redirected=true;
      response=await request(target,{method:'GET',redirect:'manual',cache:'no-store',
        credentials:'omit',referrerPolicy:'no-referrer',signal});
      check(response.status<300 || response.status>=400,'Ring returned a second redirect. Download stopped.');
    }
    check(response.status===200,statusMessage(response.status));
    if(diagnostic==='duration') {
      // Reproduce the same request, but stop here even if the timing matches.
      // This path cannot approve a clip or hand its bytes to a consumer.
      await response.body?.cancel();
      check(stillSelected(),'Camera access changed during the check.');
      return {requestedMs:durationMs,
        mediaLengthMs:reportedMs(response.headers.get('x-media-length')),
        mediaDurationMs:reportedMs(response.headers.get('x-media-duration'))};
    }
    ({start,reported}=interval(response,at,durationMs,window));
    bytes=await readMP4(response,limit);
  } catch(e) {
    if(response?.body && !response.body.locked) await response.body.cancel().catch(()=>{});
    if(diagnostic) {
      if(e instanceof ClipFailure) throw e;
      throw new RequestError(502,signal.aborted?'Ring media request timed out.':
        response?'Reading the recording stream failed.':redirected?'The approved Ring download service did not respond.':
          'Ring media request failed before a response arrived.');
    }
    throw new RequestError(502,'Recording unavailable.');
  }
  try {
    return await consume(bytes,start,reported);
  } finally {bytes.fill(0)}
}

function interval(response,at,durationMs,window) {
  const timestamp=response.headers.get('x-media-timestamp');
  const start=Number(timestamp);
  check(/^\d+$/.test(timestamp) && Number.isSafeInteger(start) && start>0,'Ring did not supply a valid clip start time.');
  const reported=clipDuration(response.headers);
  const actualMs=reported??durationMs;
  check(Math.abs(actualMs-durationMs)<=timingToleranceMs,'Ring returned a different clip duration.');
  const offset=start-at;
  check(Math.abs(offset)<=timingToleranceMs,'The returned recording started over one second outside the requested start time.');
  // Check the returned interval against the actual boundaries, without padding them.
  check(!window || (start>=window.opens && start+actualMs<=window.monitoringEnds),
    'The recording was outside the approved time range.'+
    (offset?' It started '+Math.abs(offset)+' ms '+(offset<0?'early.':'late.'):''));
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
