// bmux web service worker — network-first shell cache with offline fallback.
// `bmux web` serves assets with Cache-Control: no-cache, so every reload gets
// the current binary's assets; the cache exists so an installed PWA launched
// while `bmux web` is down still boots to its Disconnected card instead of a
// blank screen.
const CACHE = 'bmux-shell-v1'
const SHELL = [
  '/',
  '/app.css',
  '/app.js',
  '/chrome.js',
  '/keymap.js',
  '/renderer.js',
  '/gl-renderer.js',
  '/theme.js',
  '/wire.js',
  '/manifest.webmanifest',
  '/icon.svg',
  '/icon-192.png',
  '/icon-512.png',
]

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (e) => {
  const req = e.request
  if (req.method !== 'GET' || !req.url.startsWith('http')) return
  const url = new URL(req.url)
  if (url.pathname === '/ws') return // WebSocket upgrade — never intercept

  e.respondWith((async () => {
    try {
      const resp = await fetch(req)
      if (resp.ok && SHELL.includes(url.pathname)) {
        const c = await caches.open(CACHE)
        c.put(req, resp.clone())
      }
      return resp
    } catch {
      // Offline: serve the precached shell; offline navigations get `/` so the
      // app boots to its Disconnected card.
      return (await caches.match(req)) || (await caches.match('/')) || Response.error()
    }
  })())
})
