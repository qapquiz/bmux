// bmux web service worker — placeholder passthrough.
// Phase 1.2 replaces this with full shell precaching + offline reconnect view.
self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()))
self.addEventListener('fetch', (e) => e.respondWith(fetch(e.request)))
