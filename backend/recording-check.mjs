// One-shot diagnostic. No playback, model calls or diary writes.
import {hash,requireThat,RequestError} from './auth.mjs';
import {activeWindows,meals} from './monitoring.mjs';
import {withRingClip} from './ring-clip.mjs';

const check=ok=>requireThat(ok,422,'Cannot verify this recording.');
const checkVersion=7;

// Only offer the latest signed motion for the selected camera. The browser
// cannot choose a device, timestamp, recording length or arbitrary URL.
function latest(store,clock,hostnameOnly=false) {
  const grant=store.getGrant(), {diary,revision}=store.read();
  const device=diary.link?.selected, now=clock();
  const home=store.loadHome();
  if(!device || !grant || grant.account!==diary.link.account) return;
  const spent=home.recordingCheckUsed===true && home.recordingDiagnosticsUsed===true;
  const version=home.recordingCheckVersion;
  const verified=spent && home.hostnameCheckUsed===true;
  const durationOnly=version===4 && verified;
  if(hostnameOnly) {
    if(version!==3 || !spent || home.hostnameCheckUsed!==undefined) return;
  } else if(version!==undefined || home.hostnameCheckUsed!==undefined) {
    // Version 6 spent its attempt under the old timing rules. A new owner
    // confirmation can authorize one more check. Version 7 is terminal.
    if(!verified || ![3,4,5,6].includes(version)) return;
  }
  // Preserve the old markers on rollback. A spent diagnostic can only be
  // followed up on the unique, selected feeding camera approved for this test.
  if(home.recordingCheckUsed!==undefined || home.recordingDiagnosticsUsed!==undefined) {
    const targets=diary.link.cameras.filter(c=>c.name==='Tuanz Cam');
    if(!spent || targets.length!==1 || targets[0].id!==device) return;
  }
  const source=hash(device);
  const receipt=grant.receipts.filter(r=>r.source===source && r.at>=grant.linkedAt && r.at>now-86400000)
    .sort((a,b)=>b.at-a.at)[0];
  if(!receipt || receipt.at+10000>now || !activeWindows(diary,device,receipt.at)
    .some(w=>meals.includes(w.id) && w.activity==='EATING_DRY')) return;
  const purpose=hostnameOnly?'ring-hostname-v1':durationOnly?'ring-duration-v1':'recording-diagnostics-v'+checkVersion;
  const challenge=hash(JSON.stringify([purpose,store.id,grant.linkedAt,revision,receipt.id,receipt.at]));
  return {receiptId:receipt.id,challenge,durationOnly,refresh:grant.creds.expiresAt<=now+30000};
}

export function recordingDiagnostic({store,clock,request,commit}) {
  function offer(hostnameOnly=false) {
    const event=latest(store,clock,hostnameOnly);
    if(!event) return;
    if(event.refresh) return {refresh:true};
    return event.durationOnly?{challenge:event.challenge,durationOnly:true}:{challenge:event.challenge};
  }
  async function run(command,authorized,hostnameOnly=false) {
    const event=latest(store,clock,hostnameOnly);
    requireThat(event && !event.refresh && command?.challenge===event.challenge &&
      Object.keys(command).length===1,409,'The recording check is unavailable. Reopen the camera settings.');
    const inspect=hostnameOnly?checkHostname:checkRecording;
    return inspect({store,clock,request,receiptId:event.receiptId,durationOnly:event.durationOnly,beforeDownload:async()=>{
      requireThat(authorized() && latest(store,clock,hostnameOnly)?.challenge===event.challenge,409,'Camera access changed.');
      // Spend the single attempt before making the media request. An unclear
      // network outcome or a lost response must not trigger a second download.
      // A hostname check performed on this release cannot rearm a download.
      const marker=hostnameOnly?{hostnameCheckUsed:true}:{recordingCheckUsed:true,recordingDiagnosticsUsed:true};
      store.updateHome({...store.loadHome(),...marker,recordingCheckVersion:checkVersion});
      await commit();
    }});
  }
  return {offer,run};
}

function tracks(bytes) {
  let boxes=0,video=0,audio=0;
  function visit(start,end,level) {
    for(let pos=start;pos<end;) {
      check(++boxes<=2048 && pos+8<=end);
      const type=bytes.toString('latin1',pos+4,pos+8);
      let size=bytes.readUInt32BE(pos),payload=pos+8;
      if(size===1) {
        check(pos+16<=end);
        size=Number(bytes.readBigUInt64BE(pos+8));
        payload+=8;
      } else if(!size) size=end-pos;
      check(Number.isSafeInteger(size) && pos+size<=end && pos+size>=payload);
      if(type===['moov','trak','mdia'][level]) visit(payload,pos+size,level+1);
      if(level===3 && type==='hdlr') {
        check(payload+12<=pos+size);
        const kind=bytes.toString('latin1',payload+8,payload+12);
        if(kind==='vide') video++;
        if(kind==='soun') audio++;
      }
      pos+=size;
    }
  }
  visit(0,bytes.length,0);
  check(video===1);
  return {videoTracks:video,audioTracks:audio};
}

// Resolve one stored receipt against the first page of device history. Do not
// guess from proximity, follow pagination links or fetch an adjacent event.
export async function resolveRecording({store,receiptId,request,clock=Date.now,beforeDownload,analysisSince}) {
  const grant=store.getGrant();
  const receipt=grant?.receipts.find(r=>r.id===receiptId);
  const {diary,revision}=store.read();
  const deviceID=diary.link?.selected;
  check(receipt && typeof request==='function' && grant.account===diary.link?.account &&
    typeof deviceID==='string' && deviceID && !/^(?:\.|\.\.)$|[\/\\?#\x00-\x1f]/.test(deviceID) &&
    receipt.source===hash(deviceID) && receipt.at>=grant.linkedAt && receipt.at<=clock() &&
    receipt.at>clock()-86400000 && grant.creds.expiresAt>clock());
  const window=activeWindows(diary,deviceID,receipt.at).find(w=>meals.includes(w.id) && w.activity==='EATING_DRY');
  check(window);
  const selected=()=>{
    const current=store.getGrant();
    return current?.account===grant.account && current.linkedAt===grant.linkedAt &&
      current.creds.token===grant.creds.token && current.creds.expiresAt>clock() &&
      current.receipts.some(r=>r.id===receiptId) && store.read().revision===revision;
  };
  const {token,hardwareID}=grant.creds;
  let history;
  try {
    const response=await request('https://api.amazonvision.com/v1/history/devices/'+encodeURIComponent(deviceID)+'/events?event_types=motion',{
      method:'GET',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(8000),
      headers:{Authorization:'Bearer '+token,Hardware_Id:hardwareID,'User-Agent':'Telltail/0.1'}
    });
    if(analysisSince!==undefined && [416,425,503].includes(response.status)) return {wait:true};
    check(response.status===200);
    history=await response.json();
  } catch {throw new RequestError(502,'Ring history unavailable.')}
  check(Array.isArray(history?.data));
  // The receipt identifies a signed notification. Several notifications can
  // belong to a single history event, whose opaque ID is independent. Ring
  // specifies device, event type and containment of the notification time.
  const at=receipt.at;
  const matches=history.data.filter(item=>{
    const source=item?.relationships?.source?.data;
    const {event_type,start,end}=item?.attributes??{};
    return item?.type==='history-events' && source?.type==='devices' && source.id===deviceID &&
      event_type==='motion' && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start>0 && start<=at && at<=end;
  });
  if(!matches.length && analysisSince!==undefined) return {wait:true};
  requireThat(matches.length>0,422,'No matching camera motion covered that time on the first history page. No clip was requested.');
  requireThat(matches.length===1,422,'Several recordings covered that time. No clip was requested.');
  const {id,attributes:{start,end}}=matches[0];
  check(typeof id==='string' && id.length>0);
  // The five-second request and the hard authorization bounds are distinct.
  const bounds={opens:Math.max(start,window.opens,window.since,grant.linkedAt),
    monitoringEnds:Math.min(end,window.monitoringEnds)};
  if(analysisSince!==undefined) {
    bounds.opens=Math.max(bounds.opens,analysisSince);
    // Leave room for independent start and duration rounding. Keep strict
    // history, consent and window bounds, even on a full-length request.
    const pad=bounds.monitoringEnds-bounds.opens>=10000?1000:0;
    const begin=bounds.opens+pad;
    const limit=Math.min(bounds.monitoringEnds-2*pad,begin+149000);
    check(bounds.monitoringEnds>at && at>=bounds.opens && selected());
    if(limit+5000>clock()) return {wait:true};
    check(clock()<=limit+120000);
    return {id,token,hardwareID,deviceID,at:begin,limit,bounds,
      truncated:limit<bounds.monitoringEnds-2*pad};
  }
  const limit=Math.min(bounds.monitoringEnds,at+5000);
  check(limit>at && limit+5000<=clock() && selected());
  await beforeDownload?.();
  return {token,hardwareID,request,clock,deviceID,at,limit,bounds,selected};
}

// Separate transport: never call the clip reader, follow Location, or consume
// a response body, even if the endpoint unexpectedly returns a direct MP4.
async function checkHostname(options) {
  const {token,hardwareID,request,deviceID,at,limit,selected}=await resolveRecording(options);
  check(selected());
  let response;
  try {
    const uri='https://api.amazonvision.com/v1/devices/'+encodeURIComponent(deviceID)+'/media/video/download';
    response=await request(uri,{method:'POST',redirect:'manual',cache:'no-store',signal:AbortSignal.timeout(8000),
      headers:{Authorization:'Bearer '+token,Hardware_Id:hardwareID,'Content-Type':'application/json','User-Agent':'Telltail/0.1'},
      body:JSON.stringify({timestamp:at,duration:Math.min(1000,limit-at),audio_options:{audio_enabled:false}})});
    if(response.status!==303) throw Error();
    const location=response.headers.get('location');
    if(!location || location.length>16384 || /[^\x21-\x7e]|[\\#,]/.test(location)) throw Error();
    const raw=/^https:\/\/([a-z0-9.-]+)(?::443)?\//i.exec(location);
    const hostname=URL.parse(location)?.hostname;
    if(!raw || !hostname || hostname!==raw[1].toLowerCase() || hostname.length>253 ||
      !/\.[a-z]{2,63}$/.test(hostname) || hostname.split('.').some(label=>
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw Error();
    return {hostname};
  } catch {
    throw new RequestError(502,'Ring did not provide a usable HTTPS redirect hostname.');
  } finally {
    try {await response?.body?.cancel()} catch { /* Never expose provider errors or the signed URL. */ }
  }
}

export async function checkRecording(options) {
  const {token,hardwareID,request,clock,deviceID,at,limit,bounds,selected}=await resolveRecording(options);
  return withRingClip({ringToken:token,hardwareID,request,clock,limit:16*1024*1024,timeoutMs:8000,
    diagnostic:options.durationOnly?'duration':'tracks'},
    {deviceID,at},limit-at,selected,bounds,(bytes,start,reportedMs)=>{
      check(selected());
      return {requestedMs:limit-at,...(reportedMs===null?{}:{reportedMs}),...tracks(bytes)};
    });
}
