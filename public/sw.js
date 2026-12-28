// Quality Superstores POS - Offline-First Service Worker
const CACHE_NAME = 'qs-pos-v5.3';
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/design-system.css',
  '/daily-summary.js',
  '/local-units.js',
  '/manifest.json',
  '/pos_icon.ico',
  '/pos_icon_192.png',
  '/pos_icon_512.png',
  'https://fonts.googleapis.com/css2?family=Barlow:wght@400;500;600;700;800&display=swap',
  'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css'
];

self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      return cache.addAll(PRECACHE_URLS).catch(err => {
        console.warn('PWA Precache warning (some assets will cache on demand):', err);
      });
    })
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))
      );
    }).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // 1. Bypass Service Worker cache for all backend API endpoints
  if (url.pathname.startsWith('/api/')) {
    return;
  }

  // 2. Pages, scripts and styles: Network-First with cache fallback for offline.
  // They must come from the same version, or a new page runs with old scripts after an update.
  if (event.request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html' || url.pathname.endsWith('.html') ||
      (url.origin === self.location.origin && /\.(js|css)$/.test(url.pathname))) {
    event.respondWith(
      fetch(event.request, event.request.mode === 'navigate' ? {} : { cache: 'no-cache' }).then(networkResponse => {
        if (networkResponse && networkResponse.status === 200) {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then(cache => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      }).catch(() => caches.match(event.request))
    );
    return;
  }

  // 3. Static assets: Cache-first with network background refresh
  event.respondWith(
    caches.match(event.request).then(cachedResponse => {
      const fetchPromise = fetch(event.request).then(networkResponse => {
        if (networkResponse && networkResponse.status === 200) {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then(cache => {
            cache.put(event.request, responseToCache);
          });
        }
        return networkResponse;
      }).catch(() => cachedResponse);

      return cachedResponse || fetchPromise;
    })
  );
});


