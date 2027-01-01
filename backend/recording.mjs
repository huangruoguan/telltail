import {hash,requireThat,RequestError} from './auth.mjs';
import {activeMeal} from './monitoring.mjs';

const check=ok=>requireThat(ok,422,'Cannot verify this recording.');

// Resolve one stored receipt against the first page of device history. Do not
// guess from proximity, follow pagination links or fetch an adjacent event.
export async function resolveRecording({store,receiptId,request,clock=Date.now,analysisSince,analysisUntil=Infinity}) {
  const grant=store.getGrant();
  const receipt=grant?.receipts.find(r=>r.id===receiptId);
  const {diary,revision}=store.read();
  const deviceID=diary.link?.selected;
  check(receipt && typeof request==='function' && grant.account===diary.link?.account &&
    typeof deviceID==='string' && deviceID && !/^(?:\.|\.\.)$|[\/\\?#\x00-\x1f]/.test(deviceID) &&
    Number.isSafeInteger(analysisSince) && receipt.at>=analysisSince &&
    receipt.source===hash(deviceID) && receipt.at>=grant.linkedAt && receipt.at<=clock() &&
    receipt.at>clock()-86400000 && grant.creds.expiresAt>clock());
  const window=activeMeal(diary,deviceID,receipt.at);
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
    if(response.status===503) return {wait:true,unavailable:true};
    if([416,425].includes(response.status)) return {wait:true};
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
  if(!matches.length) return {wait:true};
  requireThat(matches.length===1,422,'Several recordings covered that time. No clip was requested.');
  const {id,attributes:{start,end}}=matches[0];
  check(typeof id==='string' && id.length>0);
  const bounds={opens:Math.max(start,window.opens,window.since,grant.linkedAt,analysisSince),
    monitoringEnds:Math.min(end,window.monitoringEnds,analysisUntil)};
  // Leave room for Ring's independent start and duration rounding. Never
  // shorten an eligible recording to fit the spending safeguard.
  const pad=bounds.monitoringEnds-bounds.opens>=10000?1000:0;
  const begin=bounds.opens+pad;
  const limit=bounds.monitoringEnds-2*pad;
  check(bounds.monitoringEnds>at && at>=bounds.opens && selected());
  // Allow one second of duration rounding inside the worker's 150 s limit.
  if(limit-begin>149000) return {failure:'duration'};
  // Wait for Ring to finalize the recording before requesting a download.
  if(limit+5000>clock()) return {wait:true};
  check(clock()<=limit+120000);
  return {id,token,hardwareID,deviceID,at:begin,limit,bounds};
}
