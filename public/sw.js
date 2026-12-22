// NovaWallet service worker — enables app install + fast repeat loads.
// Strategy: navigations are network-first (a new deploy is never masked by a
// stale page), hashed /assets/ files are cache-first (they are immutable).
const CACHE = 'novawallet-pwa-v104'
const INDEX = new URL('index.html', self.registration.scope)

// Precache the app shell on install so a first offline open (or a slow
// repeat load) still boots: index + manifest + icons, scope-relative so
// any base path works. Each file is added independently — one missing
// icon must never fail the whole install/update. Hashed /assets/ stay
// cache-first at fetch time (below), navigations stay network-first.
const SHELL = ['index.html', 'manifest.webmanifest', 'favicon.png', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png']
self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => {}))))
      .catch(() => {})
      .then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
      // Tell open tabs a new version took over so the app can offer a
      // reload instead of silently running the old bundle.
      .then(() => self.clients.matchAll({ type: 'window' }))
      .then(list => list.forEach(c => c.postMessage({ type: 'SW_UPDATED', cache: CACHE })))
  )
})

self.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'SKIP_WAITING') self.skipWaiting()
})

// Web Push: show the notification the Worker sent (money received,
// approvals, support replies) even while the app is closed.
self.addEventListener('push', (e) => {
  let d = {}
  try { d = e.data ? e.data.json() : {} } catch { /* empty payload */ }
  const title = d.title || 'NovaWallet'
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || '',
    icon: 'icons/icon-192.png',
    badge: 'icons/icon-192.png',
    data: { link: d.link || '/' },
  }))
})

self.addEventListener('notificationclick', (e) => {
  e.notification.close()
  const link = (e.notification.data && (e.notification.data.link || e.notification.data.url)) || '/'
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
      for (const c of list) { if ('focus' in c) { c.navigate(link).catch(() => {}); return c.focus() } }
      return self.clients.openWindow(link)
    })
  )
})

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url)
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request)
        .then(r => {
          // Never cache an error response as the offline index fallback —
          // a transient 500/404 would poison every later offline load.
          if (r.ok) {
            const copy = r.clone()
            caches.open(CACHE).then(c => c.put(INDEX, copy))
          }
          return r
        })
        .catch(() => caches.match(INDEX))
    )
    return
  }
  if (url.pathname.includes('/assets/')) {
    e.respondWith(
      caches.match(e.request).then(hit => hit || fetch(e.request).then(r => {
        if (r.ok) {
          const copy = r.clone()
          caches.open(CACHE).then(c => c.put(e.request, copy))
        }
        return r
      }))
    )
  }
})
