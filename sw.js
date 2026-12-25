// Offline cache for the app shell. Cache first: the app boots with no network (or a hanging one).
// Every deploy bumps CACHE, so the browser installs the new shell in the background; it shows on the next launch.
const CACHE = 'vn-reader-v19';
const SHELL = ['./', 'index.html', 'css/app.css', 'manifest.webmanifest', 'js/main.js', 'js/settings.js', 'js/dim.js', 'js/stats.js', 'js/audio.js', 'js/wake.js',
  'js/core/zip.js', 'js/core/inflate.js', 'js/core/splitter.js', 'js/core/epub.js', 'js/core/assets.js', 'js/store/db.js', 'js/store/library.js', 'js/ui/reader.js', 'js/sync/notion.js',
  'sfx/blip_high.ogg', 'icons/icon-192.png', 'icons/icon-512.png', 'fonts/CourierPrime-Regular.ttf', 'fonts/CourierPrime-Bold.ttf',
  'fonts/CourierPrime-Italic.ttf', 'fonts/Monocraft.ttf', 'fonts/VT323-Regular.ttf', 'fonts/Monocraft-Bold.ttf',
  'fonts/PressStart2P-Regular.ttf', 'fonts/Creepster-Regular.ttf'];

// cache: 'reload' skips the HTTP cache, so a new CACHE never stores files from the previous deploy.
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE)
  .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || !e.request.url.startsWith(self.location.origin)) return;
  const key = e.request.mode === 'navigate' ? 'index.html' : e.request;   // any page of the app = the shell
  e.respondWith(caches.match(key, { ignoreSearch: true }).then(hit => hit || fetch(e.request).then(r => {
    if (r.ok) { const c = r.clone(); caches.open(CACHE).then(cache => cache.put(e.request, c)); }
    return r;
  })));
});
