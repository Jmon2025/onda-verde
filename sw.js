// Permite abrir la app sin conexión. Al publicar cambios, sube VERSION (los modelos solo si cambian).
const VERSION = 'app-1', HEAVY = 'modelos-1';
const SHELL = ['./', 'app.js', 'camera.js', 'core.js', 'cycle-worker.js', 'demo.js', 'session.js', 'store.js', 'style.css', 'vision-worker.js',
  'manifest.webmanifest', 'icons/icon-180.png', 'icons/icon-192.png', 'vendor/leaflet.js', 'vendor/leaflet.css'];

self.addEventListener('install', e => e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys()
  .then(k => Promise.all(k.filter(x => x !== VERSION && x !== HEAVY).map(x => caches.delete(x)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const hit = await caches.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    const r = await fetch(e.request);
    if (r.status === 200) { const copy = r.clone(); e.waitUntil(caches.open(/\/(models|vendor)\//.test(url.pathname) ? HEAVY : VERSION).then(c => c.put(e.request, copy)).catch(() => {})); }
    return r;
  })());
});
