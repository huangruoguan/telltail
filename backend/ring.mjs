import {createHmac, timingSafeEqual} from 'node:crypto';
import {requireThat} from './auth.mjs';

// Call with the linked owner's server-side Ring credentials only.
export async function sharedDevices({token,hardwareID}, request=fetch) {
  const response = await request('https://api.amazonvision.com/v1/devices?include=capabilities',{
    headers:{Authorization:'Bearer '+token, Hardware_Id:hardwareID,'User-Agent':'Telltail/0.1',
      'Content-Type':'application/json'},signal:AbortSignal.timeout(8000),redirect:'error'
  });
  requireThat(response.ok,response.status===401?401:502,'Could not load shared devices from Ring.');
  return response.json();
}
export function sharedCameras(resources) {
  requireThat(Array.isArray(resources?.data),502);
  const capabilities=new Map((resources.included??[]).filter(r=>r.type==='device-capabilities')
    .map(r=>[r.id,r.attributes]));
  const allowed=new Set();
  for(const d of resources.data) {
    const ref=d.relationships?.capabilities?.data;
    const caps=ref?.type==='device-capabilities' && capabilities.get(ref.id);
    if(d.type==='devices' && typeof d.id==='string' && d.id && typeof d.attributes?.name==='string' &&
      caps?.video && caps.motion_detection) allowed.add(d.id);
  }
  return cameraOptions(resources,allowed);
}
export function cameraOptions(resources,allowedIDs) {
  return resources.data.filter(device=>device.type==='devices' && allowedIDs.has(device.id))
    .map(device=>({id:device.id,name:device.attributes.name}));
}
export function chooseCamera(link,device) {
  requireThat(link && (device===null || link.cameras.some(c=>c.id===device)),403,'Camera unavailable.');
  link.selected=device;
}
export function matchesMotion(link,event,devices=[link?.selected]) {
  const source=event?.data?.attributes?.source;
  return Boolean(link?.account && source && devices.includes(source) &&
    link.cameras.some(c=>c.id===source) && link.account===event.meta?.account_id &&
    event.data.type==='motion_detected');
}

export function verifiedNotification(raw,signature,key) {
  requireThat(Buffer.isBuffer(raw) && typeof signature==='string' && typeof key==='string' && key.length>0,401);
  const hex=signature.replace(/^sha256=/,'');
  requireThat(/^[0-9a-f]{64}$/i.test(hex) && timingSafeEqual(Buffer.from(hex,'hex'),
    createHmac('sha256',key).update(raw).digest()),401);
  let event;
  try {event=JSON.parse(raw)} catch {requireThat(false)}
  requireThat(typeof event?.data?.type==='string' && typeof event.meta?.account_id==='string' &&
    event.meta.account_id.length>0);
  return event;
}
export function motionFrom(link,event,devices) {
  if (!matchesMotion(link,event,devices)) return null;
  const {meta,data}=event;
  requireThat(typeof meta.request_id==='string' && meta.request_id && typeof data.id==='string' &&
    data.id && Number.isSafeInteger(data.attributes.timestamp) && data.attributes.timestamp>0 &&
    Number.isFinite(new Date(data.attributes.timestamp).getTime()));
  return {requestID:meta.request_id,eventID:data.id,deviceID:data.attributes.source,at:data.attributes.timestamp};
}
export function motionFor(link,raw,signature,key,devices) {
  return motionFrom(link,verifiedNotification(raw,signature,key),devices);
}
