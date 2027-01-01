// bmux web service worker — precaches the PWA shell so the installed app
// launches cleanly even when `bmux web` is not running (the page then shows
// its Disconnected card with reconnect polling). Static assets themselves are
// served with Cache-Control: no-cache; this cache is the freshness layer.
const CACHE = 'bmux-shell-v1'
const SHELL = [
  '/',
  '/app.css',
  '/app.js',
  '/theme.js',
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
    if (req.mode === 'navigate') {
      // Network-first for the document; offline launches fall back to the
      // cached shell (which renders its own Disconnected card).
      try {
        return await fetch(req)
      } catch {
        return (await caches.match('/')) || Response.error()
      }
    }
    const cached = await caches.match(req)
    if (cached) return cached
    try {
      const resp = await fetch(req)
      if (resp.ok && SHELL.includes(url.pathname)) {
        const c = await caches.open(CACHE)
        c.put(req, resp.clone())
      }
      return resp
    } catch {
      return Response.error()
    }
  })())
})
