// Cache only the public UI. Never intercept login redirects, API calls or media.
const version = 'telltail-shell-__TELLTAIL_BUILD__';
let warming;
self.addEventListener('message',event=>{
  // Keep tabs from the previous release working during a rolling update.
  if(event.data?.type==='can-test-notification') event.ports[0]?.postMessage('ready');
  if(event.data?.type==='cache-shell') event.waitUntil(warming??=warmShell().catch(()=>{}));
});
// A push never carries a URL, camera name, diary text or account identity.
self.addEventListener('push',event=>event.waitUntil((async()=>{
  let payload;
  try {payload=event.data?.json()} catch { /* show a generic visible notification */ }
  const tag=/^[\w-]{32}$/.test(payload?.tag)?payload.tag:undefined;
  if(payload?.type==='test') return self.registration.showNotification('Telltail test',{
    body:'Notifications are working on this device.',icon:'/assets/icon-192.png',tag
  });
  const cameraMessages={
    cameraOffline:['Camera offline','Ring reports the camera is offline. Meal watch may miss activity.'],
    cameraUnavailable:['Camera unavailable','Telltail can’t access the Ring camera. Check the connection in Ring.'],
    cameraRestored:['Camera connection restored','Telltail can reach the Ring camera again.']
  };
  if(Object.hasOwn(cameraMessages,payload?.type)) {
    const [title,body]=cameraMessages[payload.type];
    return self.registration.showNotification(title,{body,icon:'/assets/icon-192.png',tag,data:{camera:true}});
  }
  const label=['Breakfast','Lunch','Supper','Snack'].includes(payload?.meal)?payload.meal.toLowerCase():'this meal';
  const day=/^20\d\d-\d\d-\d\d$/.test(payload?.day)?payload.day:null;
  await self.registration.showNotification('Missed meal',{
    body:'No eating was detected for '+label+' by the deadline.',icon:'/assets/icon-192.png',tag,data:{day}
  });
})()));
self.addEventListener('notificationclick',event=>{
  event.notification.close();
  event.waitUntil((async()=>{
    const day=event.notification.data?.day;
    const valid=/^20\d\d-\d\d-\d\d$/.test(day);
    const windows=await self.clients.matchAll({type:'window'});
    const app=windows.find(w=>new URL(w.url).origin===self.location.origin && new URL(w.url).pathname==='/');
    if(app) {
      if(event.notification.data?.camera) app.postMessage({type:'open-camera'});
      else if(valid) app.postMessage({type:'open-meal',day});
      await app.focus();
    } else await self.clients.openWindow(valid?'/#meal-'+day:'/');
  })());
});
const assets = ['/', '/styles.css', '/app.js', '/client.js', '/theme.js', '/manifest.webmanifest',
  '/assets/portrait.webp', '/assets/wordmark.webp', '/assets/paper.webp', '/assets/mealtime.webp',
  '/assets/journal.webp', '/assets/meal-icons.png', '/assets/icons.svg', '/assets/ring.jpg', '/assets/icon-180.png',
  '/assets/icon-192.png', '/assets/icon-512.png'];
// Push must work even when an icon is unavailable or storage is full.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
async function warmShell() {
  // Only after activation, reuse the page's downloads and avoid a request burst.
  const cache=await caches.open(version);
  for (const path of assets) {
    try { await cache.add(new Request(path,{cache:'force-cache',redirect:'error'})); }
    catch { /* Cache other public assets independently. */ }
  }
  for (const key of await caches.keys()) {
    if (key.startsWith('telltail-shell-') && key !== version) await caches.delete(key);
  }
}
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search || !assets.includes(url.pathname)) return;
  event.respondWith((async () => {
    let result;
    try { result=await fetch(event.request); }
    catch { return await caches.match(event.request,{cacheName:version}) || Response.error(); }
    if (result.ok && !result.redirected) {
      try { await (await caches.open(version)).put(event.request,result.clone()); }
      catch { /* The network response is still usable without offline storage. */ }
    }
    return result;
  })());
});
