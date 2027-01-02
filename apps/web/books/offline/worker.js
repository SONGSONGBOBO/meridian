// Generated manifest contains immutable assets reachable from the offline
// reader only. Never record requests, API data, tokens or origin pages.
const bucket = 'meridian-books-shell-' + BUILD;
const index = '/books/offline/index.html';
const known = new Set(FILES);
self.addEventListener('install', (event) =>
  event.waitUntil(
    (async () => {
      const cache = await caches.open(bucket);
      try {
        await cache.addAll(FILES.map((path) => new Request(path, { cache: 'reload', credentials: 'omit' })));
      } catch (error) {
        await caches.delete(bucket);
        throw error;
      }
    })(),
  ),
);
self.addEventListener('activate', (event) =>
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith('meridian-books-shell-') && key !== bucket) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  ),
);
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;
  const path = u.pathname === '/books/offline/' ? index : u.pathname;
  if (!known.has(path)) return;
  event.respondWith(caches.open(bucket).then(async (cache) => (await cache.match(path)) || fetch(req)));
});
