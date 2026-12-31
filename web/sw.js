// Cache only the public UI. Never intercept login redirects, API calls or media.
const version = 'telltail-shell-__TELLTAIL_BUILD__';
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
