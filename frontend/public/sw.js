const CACHE_VERSION = 'v2'

// Clear old caches on activation
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  )
})

// Take control immediately on install
self.addEventListener('install', () => self.skipWaiting())

// Network-first for navigation (HTML), so index.html is always fresh.
// GET only: a form POST is also a navigation, and re-fetching one here
// swallows the server's redirect (the OAuth consent form posts and expects
// a 302 to the assistant's callback), so POST navigations go straight to
// the network untouched.
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate' && event.request.method === 'GET') {
    event.respondWith(
      fetch(event.request).catch(() => caches.match('/index.html'))
    )
  }
})

// Push notifications
self.addEventListener('push', (event) => {
  const data = event.data ? event.data.json() : { title: 'Equity Tracker', body: 'You have events today' }
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: data.data,
    })
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const urlPath = event.notification.data?.url || '/'
  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes(self.location.origin) && 'focus' in client) {
          client.navigate(self.location.origin + urlPath)
          return client.focus()
        }
      }
      return clients.openWindow(urlPath)
    })
  )
})
