import {hash} from './auth.mjs';

const origin='https://api.amazonvision.com';
const minute=60000;

// Read status, motion history and (only after a failed configuration read)
// camera settings. Use one device and token. Never fetch media or follow links.
export async function probeRing({device,token,hardwareID,from,configuration},request=fetch) {
  if(!token || !hardwareID || typeof device!=='string' || !device ||
    /^(?:\.|\.\.)$|[\/\\?#\x00-\x1f]/.test(device)) return {};
  const id=encodeURIComponent(device);
  const signal=AbortSignal.timeout(4800);
  async function get(path) {
    const r=await request(origin+path,{method:'GET',redirect:'error',cache:'no-store',signal,
      headers:{Authorization:'Bearer '+token,Hardware_Id:hardwareID,'User-Agent':'Telltail/0.1'}});
    if(r.status!==200 || Number(r.headers.get('content-length'))>1024*1024) throw Error();
    return r.json();
  }
  let online,reading;
  try {
    const {data}=await get('/v1/devices/'+id+'/status');
    if(data?.type!=='device-status' || typeof data.attributes?.online!=='boolean') return {};
    online=data.attributes.online;
    if(!online) return {online};
    if(configuration) {
      reading='configuration';
      const config=await get('/v1/devices/'+id+'/configurations');
      if(config.data?.type!=='device-configurations') return {online,unavailable:reading};
    }
    if(from===undefined) return {online};
    reading='history';
    const path='/v1/history/devices/'+id+'/events';
    const events=[],cursors=new Set();
    let cursor,oldest=Infinity;
    for(let page=0;page<4;page++) {
      const query=new URLSearchParams({event_types:'motion'});
      if(cursor) query.set('page[key]',cursor);
      const history=await get(path+'?'+query);
      if(!Array.isArray(history?.data) || history.data.length>250) return {online};
      for(const item of history.data) {
        const source=item?.relationships?.source?.data;
        const {event_type,start,end}=item?.attributes??{};
        if(item?.type!=='history-events' || typeof item.id!=='string' || !item.id ||
          source?.type!=='devices' || source.id!==device || event_type!=='motion' ||
          !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start<=0 || end<=start ||
          start>oldest) return {online};
        oldest=start;
        if(end>from) events.push({id:item.id,start,end});
      }
      const next=history.links?.next;
      // Include a recording that began before the window. An ambiguous page
      // boundary or a malformed link cannot count as evidence of an empty day.
      if(next==null || oldest<from-5*minute) return {online,events};
      if(typeof next!=='string' || !next.startsWith(path+'?') || next.length>2048) return {online};
      const params=new URL(next,origin).searchParams;
      cursor=params.get('page[key]');
      if(!cursor || cursors.has(cursor) || params.getAll('page[key]').length!==1 ||
        params.getAll('event_types').some(type=>type!=='motion') ||
        [...params.keys()].some(k=>!['event_types','page[key]'].includes(k))) return {online};
      cursors.add(cursor);
    }
  } catch {
    // Distinguish a failed Ring request from an ambiguous history page.
    // Never forward provider error messages, identifiers or credentials.
    return {online,unavailable:reading};
  }
  return {online};
}

export function coverageFailure({w,cutoff,record,step},result,grant,watch) {
  if(record.online===false || result.online===false ||
    grant.offline?.some(item=>item.source===hash(w.camera) && w.opens<=item.at && item.at<cutoff))
    return 'cameraOffline';
  // Also honor legacy signed outages above until they expire. New outages
  // persist in the diary and are applied even while waiting for longer grace.
  if(step==='deliver' && record.verified===cutoff) return;
  if(!record.online || !result.online || !result.events) return 'coverageUnknown';
  // History IDs are different from webhook IDs. Match the same recording
  // digest used by the analysis worker, plus a signed receipt in its range.
  const seen=new Map(watch.seen.map(s=>[s.key,s]));
  const receipts=grant.receipts.filter(r=>r.source===hash(w.camera) && w.opens<=r.at && r.at<cutoff);
  const events=result.events.filter(e=>e.start<cutoff && e.end>w.opens);
  const contains=(e,r)=>e.start<=r.at && r.at<=e.end;
  for(const e of events) {
    const entry=seen.get(hash(JSON.stringify([w.source,e.id])));
    if(!entry || !receipts.some(r=>contains(e,r))) return 'motionMissing';
    // An edit can expose more of a recording than the original check was
    // allowed to review. Its deduplication key alone cannot cover that time.
    const {bounds}=entry;
    if(!bounds && watch.since>w.opens) return 'coverageUnknown';
    if(bounds && (bounds.opens>Math.max(w.opens,e.start) ||
        bounds.monitoringEnds<Math.min(cutoff,e.end))) return 'incomplete';
  }
  if(receipts.some(r=>!events.some(e=>contains(e,r)))) return 'coverageUnknown';
}
