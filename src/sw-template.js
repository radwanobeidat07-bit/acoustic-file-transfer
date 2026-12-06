/* Offline app-shell service worker (generated into dist/sw.js at build time).
 * Precaches only the application's own static files. Transferred files never pass
 * through fetch() (they are created in memory as Blobs), so they are never cached.
 *
 * V9.2 update rule: a new version installs in the background and then WAITS. It takes over
 * only when the page asks (the user pressed "Reload to update" while no transfer was active)
 * or when every page of the old version has been closed. Until then the old version's cache
 * stays intact, so a page that is still open keeps loading its own (hashed) decoder worker and
 * lazy chunks. Up to V9.1 the new worker activated at once and deleted the old cache under open
 * pages: an old page that then started listening asked the server for its old decoder worker,
 * which the new deployment no longer has. */
const CACHE = 'afx-shell-__CACHE_VERSION__';
const ASSETS = __ASSETS__;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)));
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('afx-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // Build identity of the deployed version: always from the network, never cached.
  if (url.pathname.endsWith('/version.json')) return;
  if (req.mode === 'navigate') {
    // Network first for the page so updates arrive; fall back to the cached shell offline.
    event.respondWith(fetch(req).catch(() => caches.match('./', { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
    return;
  }
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
});
