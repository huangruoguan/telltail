import {requireThat} from './auth.mjs';

// Both the web broker and the worker validate the same one-use URL and timing.
export const timingToleranceMs=1000;
const check=(ok,message)=>requireThat(ok,502,message);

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
