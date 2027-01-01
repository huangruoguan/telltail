// Cache only the public UI. Never intercept login redirects, API calls or media.
const version = 'telltail-shell-__TELLTAIL_BUILD__';
// Older workers treat every push as a missed meal. The page checks for
// support before requesting a test during a rolling app update.
self.addEventListener('message',event=>{
  if(event.data?.type==='can-test-notification') event.ports[0]?.postMessage('ready');
});
// A push never carries a URL, camera name, diary text or account identity.
self.addEventListener('push',event=>event.waitUntil((async()=>{
  let payload;
  try {payload=event.data?.json()} catch { /* show a generic visible notification */ }
  const tag=/^[\w-]{32}$/.test(payload?.tag)?payload.tag:undefined;
  if(payload?.type==='test') return self.registration.showNotification('Telltail test',{
    body:'Notifications are working on this device.',icon:'/assets/icon-192.png',tag
  });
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
      if(valid) app.postMessage({type:'open-meal',day});
      await app.focus();
    } else await self.clients.openWindow(valid?'/#meal-'+day:'/');
  })());
});
const assets = ['/', '/styles.css', '/app.js', '/client.js', '/manifest.webmanifest',
  '/assets/portrait.webp', '/assets/wordmark.webp', '/assets/paper.webp', '/assets/mealtime.webp',
  '/assets/journal.webp', '/assets/meal-icons.png', '/assets/icons.svg', '/assets/ring.jpg', '/assets/icon-180.png',
  '/assets/icon-192.png', '/assets/icon-512.png'];
self.addEventListener('install', event => event.waitUntil(
  caches.open(version).then(cache => cache.addAll(assets)).then(() => self.skipWaiting())
));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const key of await caches.keys()) {
    if (key.startsWith('telltail-shell-') && key !== version) await caches.delete(key);
  }
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.search || !assets.includes(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(version);
    try {
      const result = await fetch(event.request);
      if (result.ok && !result.redirected) await cache.put(event.request, result.clone());
      return result;
    } catch { return cache.match(event.request); }
  })());
});
