/* Offline app-shell service worker (generated into dist/sw.js at build time).
 * Precaches only the application's own static files. Transferred files never pass
 * through fetch() (they are created in memory as Blobs), so they are never cached. */
const CACHE = 'afx-legacy-v1-shell-9b1dfc7bc76e';
const ASSETS = ["./","assets/decoder.worker-WrA26zd_.js","assets/index-ClIN8PRd.js","assets/index-ix0Ffh_2.css","capture-worklet.js","index.html","manifest.webmanifest"];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('afx-legacy-v1-shell-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (req.mode === 'navigate') {
    // Network first for the page so updates arrive; fall back to the cached shell offline.
    event.respondWith(fetch(req).catch(() => caches.match('./', { ignoreSearch: true }).then((r) => r || caches.match('index.html'))));
    return;
  }
  event.respondWith(caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req)));
});
