// One-shot diagnostic. No playback, model calls or diary writes.
import {hash,requireThat,RequestError} from './auth.mjs';
import {activeWindows,meals} from './monitoring.mjs';
import {withRingClip} from './ring-clip.mjs';

const check=ok=>requireThat(ok,422,'Cannot verify this recording.');

// Only offer the latest signed motion for the selected camera. The browser
// cannot choose a device, timestamp, recording length or arbitrary URL.
function latest(store,clock) {
  const grant=store.getGrant(), {diary,revision}=store.read();
  const device=diary.link?.selected, now=clock();
  const home=store.loadHome();
  if(!device || !grant || grant.account!==diary.link.account || home.recordingCheckVersion!==undefined) return;
  // Preserve the old markers on rollback. A spent diagnostic can only be
  // followed up on the unique, selected feeding camera approved for this test.
  if(home.recordingCheckUsed!==undefined || home.recordingDiagnosticsUsed!==undefined) {
    const targets=diary.link.cameras.filter(c=>c.name==='Tuanz Cam');
    if(home.recordingCheckUsed!==true || home.recordingDiagnosticsUsed!==true ||
      targets.length!==1 || targets[0].id!==device) return;
  }
  const source=hash(device);
  const receipt=grant.receipts.filter(r=>r.source===source && r.at>=grant.linkedAt && r.at>now-86400000)
    .sort((a,b)=>b.at-a.at)[0];
  if(!receipt || receipt.at+10000>now || !activeWindows(diary,device,receipt.at)
    .some(w=>meals.includes(w.id) && w.activity==='EATING_DRY')) return;
  const challenge=hash(JSON.stringify(['recording-diagnostics-v3',store.id,grant.linkedAt,revision,receipt.id,receipt.at]));
  return {receiptId:receipt.id,challenge,refresh:grant.creds.expiresAt<=now+30000};
}

export function recordingDiagnostic({store,clock,request,commit}) {
  function offer() {
    const event=latest(store,clock);
    if(event) return event.refresh?{refresh:true}:{challenge:event.challenge};
  }
  async function run(command,authorized) {
    const event=latest(store,clock);
    requireThat(event && !event.refresh && command?.challenge===event.challenge &&
      Object.keys(command).length===1,409,'The recording check is unavailable. Reopen the camera settings.');
    return checkRecording({store,clock,request,receiptId:event.receiptId,beforeDownload:async()=>{
      requireThat(authorized() && latest(store,clock)?.challenge===event.challenge,409,'Camera access changed.');
      // Spend the single attempt before making the media request. An unclear
      // network outcome or a lost response must not trigger a second download.
      store.updateHome({...store.loadHome(),recordingCheckUsed:true,recordingDiagnosticsUsed:true,recordingCheckVersion:3});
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
export async function checkRecording({store,receiptId,request,clock=Date.now,beforeDownload}) {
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
  requireThat(matches.length>0,422,'No matching camera motion covered that time on the first history page. No clip was requested.');
  requireThat(matches.length===1,422,'Several recordings covered that time. No clip was requested.');
  const {id,attributes:{end}}=matches[0];
  check(typeof id==='string' && id.length>0);
  const limit=Math.min(end,window.monitoringEnds,at+5000);
  check(limit>at && limit+5000<=clock() && selected());
  await beforeDownload?.();
  return withRingClip({ringToken:token,hardwareID,request,clock,limit:16*1024*1024,timeoutMs:8000,diagnostic:true},
    {deviceID,at},limit-at,selected,
    {opens:at,monitoringEnds:limit},bytes=>{
      check(selected());
      return {requestedMs:limit-at,...tracks(bytes)};
    });
}
