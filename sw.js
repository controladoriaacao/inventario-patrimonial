const CACHE_NAME = 'inventario-pwa-20261204-0021';
const APP_SHELL = [
  './',
  './index.html',
  './app.js',
  './zxing.min.js',
  './catalog.json',
  './sesa_only.json',
  './manifest.webmanifest',
  './icon.svg'
];
const STATIC_DATA_PATHS = new Set(['/zxing.min.js', '/catalog.json', '/sesa_only.json', '/instrumentais.json']);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function isStaticDataRequest(url) {
  const path = url.pathname;
  return (
    path.endsWith('/zxing.min.js') ||
    path.endsWith('/catalog.json') ||
    path.endsWith('/sesa_only.json') ||
    path.endsWith('/instrumentais.json') ||
    STATIC_DATA_PATHS.has(path)
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Never intercept cross-origin requests (e.g. script.google.com / script.googleusercontent.com)
  if (url.origin !== self.location.origin) return;

  if (isStaticDataRequest(url)) {
    // Cache-First for large static assets (zxing.min.js + catalog.json)
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return res;
        });
      })
    );
    return;
  }

  // Network-First with cache fallback for HTML/JS/manifest/icon
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, copy));
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match('./index.html')))
  );
});
