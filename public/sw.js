/*
 * Service worker for the installable app.
 *
 * - Pages: network first, caching only valid HTML responses in SHELL and
 *   falling back to the saved app shell on a weak or missing connection.
 * - App manifest and icons: stale-while-revalidate from SHELL.
 * - Built files under /assets/ (their names change on every build): cache first.
 * - Background location queue: persists `{ apiUrl, token, points }` synced from
 *   an active field shift (`SYNC_LOCATION` / `CLEAR_LOCATION`) in IndexedDB
 *   (with Cache storage fallback) and flushes batches to `POST /tracking/points`
 *   on `sync` and `periodicsync` (`flush-location-queue`) while backgrounded.
 * - Anything from another site (map tiles, fonts, a future API) is never
 *   cached here, so live data is never served stale.
 *
 * Bump VERSION to drop old caches after a release.
 */
const VERSION = 'v3'
const SHELL = `shell-${VERSION}`
const ASSETS = `assets-${VERSION}`
const SYNC_CACHE = 'tracking-sync'
const SYNC_CACHE_URL = 'https://workrecords.online/__tracking_sync__'
const IDB_NAME = 'workforce-tracking-sw'
const IDB_STORE = 'location_sync'
const IDB_KEY = 'active'
const SYNC_TAG = 'flush-location-queue'
const MAX_BATCH = 100

const PRECACHE = [
  '/',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
]

function isHtmlResponse(res) {
  return Boolean(res && res.ok && (res.headers.get('content-type') || '').includes('text/html'))
}

function hasIndexedDb() {
  return typeof indexedDB !== 'undefined' && Boolean(indexedDB) && typeof indexedDB.open === 'function'
}

function openSyncDb() {
  return new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE)
        }
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    } catch (err) {
      reject(err)
    }
  })
}

async function saveSyncFallback(record) {
  const raw = JSON.stringify(record)
  const cache = await caches.open(SYNC_CACHE)
  const stored = typeof Response === 'function'
    ? new Response(raw, { headers: { 'content-type': 'application/json' } })
    : {
        ok: true,
        status: 200,
        body: raw,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => JSON.parse(raw),
        text: async () => raw,
        clone() { return this },
      }
  await cache.put(SYNC_CACHE_URL, stored)
}

async function loadSyncFallback() {
  const cache = await caches.open(SYNC_CACHE)
  const hit = await cache.match(SYNC_CACHE_URL)
  if (!hit) return null
  if (typeof hit.json === 'function') return hit.json()
  if (typeof hit.text === 'function') return JSON.parse(await hit.text())
  if (typeof hit.body === 'string') return JSON.parse(hit.body)
  return null
}

async function saveSyncState(record) {
  if (hasIndexedDb()) {
    try {
      const db = await openSyncDb()
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite')
        tx.objectStore(IDB_STORE).put(record, IDB_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      db.close()
      return
    } catch {
      // Fall through to Cache storage if IndexedDB fails in private mode
    }
  }
  await saveSyncFallback(record)
}

async function loadSyncState() {
  if (hasIndexedDb()) {
    try {
      const db = await openSyncDb()
      const record = await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly')
        const req = tx.objectStore(IDB_STORE).get(IDB_KEY)
        req.onsuccess = () => resolve(req.result || null)
        req.onerror = () => reject(req.error)
      })
      db.close()
      if (record) return record
    } catch {
      // Fall through to Cache storage
    }
  }
  return loadSyncFallback()
}

async function clearSyncState() {
  if (hasIndexedDb()) {
    try {
      const db = await openSyncDb()
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite')
        tx.objectStore(IDB_STORE).delete(IDB_KEY)
        tx.oncomplete = () => resolve()
        tx.onerror = () => reject(tx.error)
      })
      db.close()
    } catch { /* ignore */ }
  }
  await caches.delete(SYNC_CACHE).catch(() => {})
}

async function notifyWindowClients(message) {
  if (!self.clients || typeof self.clients.matchAll !== 'function') return
  try {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of list) {
      if (client && typeof client.postMessage === 'function') {
        client.postMessage(message)
      }
    }
  } catch { /* ignore */ }
}

async function flushSyncedLocationQueue() {
  const state = await loadSyncState()
  if (!state || !state.token || !Array.isArray(state.points) || state.points.length === 0) {
    return
  }

  const base = String(state.apiUrl || '/functions/v1/api').replace(/\/$/, '')
  let remaining = state.points.slice()
  const flushedAt = []

  while (remaining.length > 0) {
    const batch = remaining.slice(0, MAX_BATCH)
    let res
    try {
      res = await fetch(`${base}/tracking/points`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${state.token}`,
        },
        body: JSON.stringify({ points: batch }),
      })
    } catch (err) {
      await saveSyncState({ apiUrl: base, token: state.token, points: remaining })
      if (flushedAt.length) await notifyWindowClients({ type: 'LOCATION_QUEUE_FLUSHED', flushedAt })
      throw err
    }

    if (res.status === 401 || res.status === 409) {
      await clearSyncState()
      await notifyWindowClients({ type: 'LOCATION_SESSION_CLOSED' })
      return
    }

    if (!res.ok) {
      await saveSyncState({ apiUrl: base, token: state.token, points: remaining })
      if (flushedAt.length) await notifyWindowClients({ type: 'LOCATION_QUEUE_FLUSHED', flushedAt })
      throw new Error(`Background location flush failed with status ${res.status}`)
    }

    for (const pt of batch) {
      if (pt && pt.recordedAt) flushedAt.push(pt.recordedAt)
    }
    remaining = remaining.slice(batch.length)
    await saveSyncState({ apiUrl: base, token: state.token, points: remaining })
  }

  if (flushedAt.length) {
    await notifyWindowClients({ type: 'LOCATION_QUEUE_FLUSHED', flushedAt })
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((k) => k !== SHELL && k !== ASSETS && k !== SYNC_CACHE)
          .map((k) => caches.delete(k)),
      ))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('message', (event) => {
  const data = event && event.data
  if (!data || typeof data !== 'object') return

  if (data.type === 'SYNC_LOCATION') {
    const token = data.token || (data.session && data.session.token) || ''
    const apiUrl = data.apiUrl || '/functions/v1/api'
    const points = Array.isArray(data.points)
      ? data.points
      : Array.isArray(data.queue)
        ? data.queue
        : []
    const task = token
      ? saveSyncState({ apiUrl, token, points })
      : clearSyncState()
    if (typeof event.waitUntil === 'function') event.waitUntil(task)
    return
  }

  if (data.type === 'CLEAR_LOCATION') {
    const task = clearSyncState()
    if (typeof event.waitUntil === 'function') event.waitUntil(task)
    return
  }

  if (data.type === 'NOTIFY_LOCATION_OFF' && self.registration && typeof self.registration.showNotification === 'function') {
    const task = self.registration.showNotification(data.title || 'Turn Location Back On', {
      body: data.body || 'Your field shift is still active. Turn Location (GPS) back on to continue live tracking.',
      tag: data.tag || 'workforce-location-off',
      renotify: true,
      data: data.data || { url: '/attendance' },
    })
    if (typeof event.waitUntil === 'function') event.waitUntil(task)
  }
})

self.addEventListener('sync', (event) => {
  if (event && event.tag === SYNC_TAG) {
    event.waitUntil(flushSyncedLocationQueue())
  }
})

self.addEventListener('periodicsync', (event) => {
  if (event && event.tag === SYNC_TAG) {
    event.waitUntil(flushSyncedLocationQueue())
  }
})

self.addEventListener('notificationclick', (event) => {
  if (event && event.notification && typeof event.notification.close === 'function') {
    event.notification.close()
  }
  const targetUrl = (event && event.notification && event.notification.data && event.notification.data.url) || '/attendance'
  if (!self.clients) return
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client && 'focus' in client) {
          return client.focus()
        }
      }
      if (typeof self.clients.openWindow === 'function') {
        return self.clients.openWindow(targetUrl)
      }
      return undefined
    }),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  if (req.method !== 'GET') return
  if (req.headers && typeof req.headers.has === 'function' && req.headers.has('range')) return
  const url = new URL(req.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/media/')) return

  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (isHtmlResponse(res)) {
            const copy = res.clone()
            caches.open(SHELL).then((c) => c.put('/', copy))
          }
          return res
        })
        .catch(() => caches.match('/').then((hit) => hit || Response.error())),
    )
    return
  }

  if (url.pathname === '/manifest.webmanifest' || url.pathname.startsWith('/icons/')) {
    event.respondWith(
      caches.open(SHELL).then((cache) =>
        cache.match(req).then((cached) => {
          const revalidate = fetch(req)
            .then((res) => {
              if (res.ok && !isHtmlResponse(res)) {
                cache.put(req, res.clone())
              }
              return res
            })
            .catch(() => cached || Response.error())
          if (cached) {
            event.waitUntil(revalidate)
            return cached
          }
          return revalidate
        }),
      ),
    )
    return
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(ASSETS).then((cache) =>
        cache.match(req).then((hit) => hit || fetch(req).then((res) => {
          if (res.ok && !isHtmlResponse(res)) {
            cache.put(req, res.clone())
          }
          return res
        })),
      ),
    )
  }
})
