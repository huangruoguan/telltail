// One-shot diagnostic, excluded from the web Lambda. No default transport,
// no playback, no analysis and no diary writes. Inspect MP4 track headers only.
import {hash,requireThat,RequestError} from './auth.mjs';
import {activeWindows,meals} from './monitoring.mjs';
import {withRingClip} from './video.mjs';

const check=ok=>requireThat(ok,422,'Cannot verify this recording.');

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
export async function checkRecording({store,receiptId,request,clock=Date.now}) {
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
  const matches=history.data.filter(item=>item?.type==='history-events' &&
    typeof item.id==='string' && hash(JSON.stringify([grant.account,deviceID,item.id]))===receiptId);
  check(matches.length===1);
  const {attributes,relationships}=matches[0];
  const source=relationships?.source?.data;
  check(source?.type==='devices' && source.id===deviceID && attributes?.event_type==='motion');
  const {start,end}=attributes;
  check(Number.isSafeInteger(start) && Number.isSafeInteger(end) && start<=receipt.at && receipt.at<end);
  const at=receipt.at;
  const limit=Math.min(end,window.monitoringEnds,at+5000);
  check(limit>at && limit<=clock());
  return withRingClip({ringToken:token,hardwareID,request},{deviceID,at},limit-at,selected,
    {opens:at,monitoringEnds:limit},bytes=>{
      check(selected());
      return {requestedMs:limit-at,...tracks(bytes)};
    });
}
