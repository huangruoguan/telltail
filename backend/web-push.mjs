import {ECDH} from 'node:crypto';
import {requireThat} from './auth.mjs';

// Treat a subscription as untrusted network input, even from the owner.
// Only known browser push services, canonical HTTPS URLs and no redirects.
export function subscription(input) {
  const {endpoint,keys}=input??{};
  const check=ok=>requireThat(ok,422,'Couldn’t verify this device’s notification subscription.');
  check(typeof endpoint==='string' && endpoint.length<=2048 && URL.canParse(endpoint));
  const url=new URL(endpoint);
  const host=url.hostname;
  check(url.href===endpoint && url.protocol==='https:' && !url.username && !url.password &&
    !url.port && !url.search && !url.hash && url.pathname.length>1 &&
    (host==='web.push.apple.com' ||
     (host==='fcm.googleapis.com' && /^\/(fcm\/send|wp)\//.test(url.pathname)) ||
     (host==='updates.push.services.mozilla.com' && url.pathname.startsWith('/wpush/'))));
  const {p256dh,auth}=keys??{};
  for(const [s,length] of [[p256dh,65],[auth,16]])
    check(typeof s==='string' && Buffer.from(s,'base64url').length===length &&
      Buffer.from(s,'base64url').toString('base64url')===s);
  try {check(ECDH.convertKey(p256dh,'prime256v1','base64url','base64url','uncompressed')===p256dh)}
  catch {check(false)}
  return {endpoint,keys:{p256dh,auth}};
}

// The library handles RFC 8291 encryption and VAPID signing. Do not use its
// automatic transport or log a response that could contain endpoint details.
export function webPush({generateVAPIDKeys,generateRequestDetails},request=fetch) {
  return {
    keys:generateVAPIDKeys,
    async send(origin,pair,recipient,message) {
      const device=subscription(recipient);
      const {method,headers,body}=generateRequestDetails(device,JSON.stringify(message),{
        vapidDetails:{...pair,subject:origin},contentEncoding:'aes128gcm',
        TTL:300,topic:message.tag,urgency:'normal',
      });
      const result=await request(device.endpoint,{method,headers,body,redirect:'error',cache:'no-store',
        signal:AbortSignal.timeout(4000)});
      await result.body?.cancel();
      return result.status;
    },
  };
}
