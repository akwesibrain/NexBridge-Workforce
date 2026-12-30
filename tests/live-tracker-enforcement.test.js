import { readFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import vm from 'node:vm'
import { createElement } from 'react'
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function createStorage() {
  const map = new Map()
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
  }
}

function renderAsync(element) {
  return new Promise((resolve, reject) => {
    let html = ''
    const writable = new Writable({
      write(chunk, _encoding, cb) {
        html += chunk.toString()
        cb()
      },
    })
    const { pipe } = renderToPipeableStream(element, {
      onAllReady() {
        pipe(writable)
      },
      onError(err) {
        reject(err)
      },
    })
    writable.on('finish', () => resolve(html))
    writable.on('error', reject)
  })
}

const localStore = createStorage()
const sessionStore = createStorage()
const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

function createEventTarget() {
  const listeners = new Map()
  return {
    listeners,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      const set = listeners.get(type)
      if (!set) return
      if (fn) set.delete(fn)
      else set.clear()
      if (set.size === 0) listeners.delete(type)
    },
    dispatchEvent(event) {
      const set = listeners.get(event.type)
      if (!set) return true
      for (const fn of [...set]) fn(event)
      return !event.defaultPrevented
    },
  }
}

function setupEnv({
  pathname = '/attendance',
  search = '',
  standalone = false,
  visibilityState = 'visible',
  geolocation = undefined,
  wakeLock = undefined,
  serviceWorker = undefined,
  permissions = undefined,
  notificationPermission = 'default',
} = {}) {
  const winTarget = createEventTarget()
  const docTarget = createEventTarget()

  const nav = {
    onLine: true,
    standalone,
    userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    maxTouchPoints: 5,
    ...(geolocation !== undefined ? { geolocation } : {}),
    ...(wakeLock !== undefined ? { wakeLock } : {}),
    ...(serviceWorker !== undefined ? { serviceWorker } : {}),
    ...(permissions !== undefined ? { permissions } : {}),
  }

  const win = {
    ...winTarget,
    location: {
      origin: 'https://workrecords.online',
      pathname,
      search,
      href: `https://workrecords.online${pathname}${search}`,
      reload: vi.fn(),
    },
    navigator: nav,
    localStorage: localStore,
    sessionStorage: sessionStore,
    matchMedia: (query) => ({
      matches: query === '(display-mode: standalone)' ? standalone : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    history: {
      length: 1,
      pushState(_s, _t, url) {
        const parsed = new URL(url, 'https://workrecords.online')
        win.location.pathname = parsed.pathname
        win.location.search = parsed.search
        win.location.href = parsed.href
      },
      replaceState(_s, _t, url) {
        const parsed = new URL(url, 'https://workrecords.online')
        win.location.pathname = parsed.pathname
        win.location.search = parsed.search
        win.location.href = parsed.href
      },
      back: vi.fn(),
    },
    scrollTo: () => {},
  }

  const doc = {
    ...docTarget,
    visibilityState,
  }

  const NotificationMock = Object.assign(
    vi.fn(),
    {
      permission: notificationPermission,
      requestPermission: vi.fn(async () => 'granted'),
    },
  )

  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)
  vi.stubGlobal('localStorage', localStore)
  vi.stubGlobal('sessionStorage', sessionStore)
  vi.stubGlobal('navigator', nav)
  vi.stubGlobal('Notification', NotificationMock)

  return { win, doc, nav, NotificationMock }
}

const { saveTrackingSession, clearTrackingSession, trackingSession } = await import('../src/services/visitService.js')
const {
  QUEUE_KEY,
  SYNC_TAG,
  clearLocationQueue,
  flushLocationQueue,
  handleTrackingBeforeUnload,
  markInternalNavigation,
  queueLocationPoint,
  readLocationQueue,
  startLocationSharing,
} = await import('../src/services/locationTrackingService.js')

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
const future = () => new Date(Date.now() + 4 * 3_600_000).toISOString()

beforeEach(() => {
  localStore.clear()
  sessionStore.clear()
  clearLocationQueue()
  fetchMock.mockReset()
  setupEnv()
})

describe('1. LocationGateModal & Mid-Shift / Check-In Location Enforcement', () => {
  it('renders un-dismissible full-screen LocationGateModal with Android Chrome & iPhone Safari instructions in both modes', async () => {
    const { default: LocationGateModal } = await import('../src/components/tracking/LocationGateModal.jsx')

    const closedHtml = renderToStaticMarkup(createElement(LocationGateModal, { open: false }))
    expect(closedHtml).toBe('')

    const midShiftHtml = renderToStaticMarkup(
      createElement(LocationGateModal, {
        open: true,
        mode: 'mid-shift',
        status: 'denied',
        staffName: 'Sales Rep',
        staffId: 'OPS-0001',
      }),
    )
    expect(midShiftHtml).toContain('role="alertdialog"')
    expect(midShiftHtml).toContain('aria-modal="true"')
    expect(midShiftHtml).toContain('OPS-0001')
    expect(midShiftHtml).toContain('Android (Chrome)')
    expect(midShiftHtml).toContain('iPhone (Safari)')
    expect(midShiftHtml).toContain('I Turned Location On — Retry Now')

    const checkInHtml = renderToStaticMarkup(
      createElement(LocationGateModal, {
        open: true,
        mode: 'check-in',
        status: 'unavailable',
        staffId: 'OPS-0001',
      }),
    )
    expect(checkInHtml).toContain('Turn On Your Location to Clock In')
    expect(checkInHtml).toContain('Turn On Location / Try Again')
    expect(checkInHtml).toContain('Android (Chrome)')
    expect(checkInHtml).toContain('iPhone (Safari)')

    const css = readFileSync(new URL('../src/components/tracking/location-sharing.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.loc-gate-backdrop\s*\{[^}]*z-index:\s*9999/)
    expect(css).toContain('env(safe-area-inset-top')
    expect(css).toContain('min-height: 52px')
    const checkInSrc = readFileSync(new URL('../src/pages/AttendanceCheckIn.jsx', import.meta.url), 'utf8')
    expect(checkInSrc).toContain('LocationGateModal')
    expect(checkInSrc).toContain('mode="check-in"')
    expect(checkInSrc).toContain('requestLiveLocationFix')
    expect(checkInSrc).toContain('enableHighAccuracy: true')
    expect(checkInSrc).toContain('maximumAge: 0')
    expect(checkInSrc).toContain('timeout: 12000')
  })

  it('activates mid-shift LocationGateModal in LocationSharingBar when GPS becomes denied, unavailable, or unsupported and recovers via Retry / permission change / focus', async () => {
    let watchErrorCb = null
    const watchPosition = vi.fn((_ok, errCb) => {
      watchErrorCb = errCb
      return 77
    })
    const clearWatch = vi.fn()
    const getCurrentPosition = vi.fn()
    let permChangeCb = null
    const permObj = {
      state: 'denied',
      addEventListener: (_ev, cb) => { permChangeCb = cb },
      removeEventListener: () => { permChangeCb = null },
    }

    setupEnv({
      pathname: '/visit',
      geolocation: { watchPosition, clearWatch, getCurrentPosition },
      permissions: { query: vi.fn(async () => permObj) },
    })

    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      fullName: 'Sales Rep',
      trackingToken: 'tok-ops-1',
      trackingClosesAt: future(),
      canRecordVisits: true,
    })

    const states = []
    const stop = startLocationSharing((s) => states.push(s))

    // Simulate user revoking permission / turning off phone GPS mid-shift
    watchErrorCb?.({ code: 1 })
    expect(states[states.length - 1]).toEqual({ status: 'denied' })

    watchErrorCb?.({ code: 2 })
    expect(states[states.length - 1]).toMatchObject({ status: 'unavailable' })

    // Simulate permission flipping back to granted -> automatic recovery via permissions change
    fetchMock.mockResolvedValue(reply(200, { accepted: 1, rejected: 0, sessionOpen: true }))
    getCurrentPosition.mockImplementationOnce((ok) => {
      ok({ coords: { latitude: 5.6037, longitude: -0.187, accuracy: 9 }, timestamp: Date.now() })
    })
    await vi.waitFor(() => expect(permChangeCb).toBeTypeOf('function'))
    permObj.state = 'granted'
    permChangeCb()

    await vi.waitFor(() => expect(states.some((s) => s.status === 'sharing')).toBe(true))
    expect(getCurrentPosition).toHaveBeenCalled()
    stop()
  })
})

describe('2. Active Field Shift Dashboard & Tab-Close Warning on /attendance', () => {
  it('renders Active Field Shift card instead of idle Staff ID screen when trackingSession() is open (!site?.pass)', async () => {
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')

    setupEnv({ pathname: '/attendance', standalone: false, notificationPermission: 'default' })
    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      fullName: 'Sales Rep',
      position: 'Sales rep',
      trackingToken: 'tok-ops-shift',
      trackingClosesAt: future(),
      canRecordVisits: true,
    })

    const html = renderToStaticMarkup(createElement(AttendanceCheckIn, {}))
    expect(html).toContain('Active Field Shift')
    expect(html).toContain('OPS-0001')
    expect(html).toContain('Live location active')
    expect(html).toContain('Keep this app open in the background during your shift')
    expect(html).toContain('href="/visit"')
    expect(html).toContain('Record a Shop Visit')
    expect(html).toContain('href="/shop-location"')
    expect(html).toContain('Set Shop GPS')
    expect(html).toContain('Clock Out')
    expect(html).toContain('Someone else clocking in on this phone?')
    expect(html).toContain('Install App / Add to Home Screen')
    expect(html).toContain('Enable Shift Alerts')
    expect(html).not.toContain('Enter your Staff ID')
  })

  it('hides non-standalone Install prompt when running as installed standalone PWA, and bypasses Active Field Shift when Workplace Display site?.pass is present', async () => {
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')

    // Standalone PWA hides the Install App banner
    setupEnv({ pathname: '/attendance', standalone: true, notificationPermission: 'granted' })
    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      fullName: 'Sales Rep',
      trackingToken: 'tok-standalone',
      trackingClosesAt: future(),
      canRecordVisits: true,
    })
    const standaloneHtml = renderToStaticMarkup(createElement(AttendanceCheckIn, { kiosk: true }))
    expect(standaloneHtml).toContain('Active Field Shift')
    expect(standaloneHtml).not.toContain('Install App / Add to Home Screen')

    // Stationary Workplace Display QR pass (`site?.pass`) must NOT show Active Field Shift mode
    sessionStore.setItem('workforce:site-pass', JSON.stringify({
      pass: 'site-pass-token',
      siteName: 'Spintex HQ Display',
      companyId: 'operations',
      companyName: 'Operations',
      expiresAt: future(),
    }))
    const sitePassHtml = renderToStaticMarkup(createElement(AttendanceCheckIn, {}))
    expect(sitePassHtml).toContain('Enter your Staff ID')
    expect(sitePassHtml).toContain('Spintex HQ Display')
    expect(sitePassHtml).not.toContain('Active Field Shift')
  })

  it('warns on beforeunload while trackingSession() is open, but suppresses warning during internal link navigation', () => {
    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      trackingToken: 'tok-unload',
      trackingClosesAt: future(),
    })

    const closeEvent = {
      defaultPrevented: false,
      returnValue: undefined,
      preventDefault() { this.defaultPrevented = true },
    }
    handleTrackingBeforeUnload(closeEvent)
    expect(closeEvent.defaultPrevented).toBe(true)
    expect(closeEvent.returnValue).toBe('')

    // Clicking an internal link (`/visit`, `/shop-location`) must not trigger tab-close prompt
    markInternalNavigation(1500)
    const navEvent = {
      defaultPrevented: false,
      returnValue: undefined,
      preventDefault() { this.defaultPrevented = true },
    }
    handleTrackingBeforeUnload(navEvent)
    expect(navEvent.defaultPrevented).toBe(false)

    // No warning once session is closed
    clearTrackingSession()
    const afterClockOut = {
      defaultPrevented: false,
      returnValue: undefined,
      preventDefault() { this.defaultPrevented = true },
    }
    handleTrackingBeforeUnload(afterClockOut)
    expect(afterClockOut.defaultPrevented).toBe(false)
  })
})

describe('3. Out-of-Page / Background Resilience (keepalive, WakeLock, Lifecycle Hooks)', () => {
  it('passes keepalive: true on fetch in doFlush() and splits backgrounded flushes to <= 100 points (< 60 KB)', async () => {
    const { doc } = setupEnv({ visibilityState: 'hidden' })
    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      trackingToken: 'tok-bg-flush',
      trackingClosesAt: future(),
    })

    const baseMs = Date.parse('2026-11-14T10:31:12Z')
    const points = Array.from({ length: 240 }, (_, i) => ({
      latitude: 5.6037 + i * 0.0002,
      longitude: -0.187,
      accuracy: 10,
      recordedAt: new Date(baseMs + i * 25_000).toISOString(),
    }))
    localStore.setItem(QUEUE_KEY, JSON.stringify(points))

    const batchSizes = []
    fetchMock.mockImplementation(async (_url, init) => {
      expect(init.keepalive).toBe(true)
      expect(init.body.length).toBeLessThan(60_000)
      const parsed = JSON.parse(init.body)
      batchSizes.push(parsed.points.length)
      return reply(200, { accepted: parsed.points.length, rejected: 0, sessionOpen: true })
    })

    const res = await flushLocationQueue()
    expect(res.ok).toBe(true)
    expect(res.sent).toBe(240)
    expect(batchSizes).toEqual([100, 100, 40])
    expect(readLocationQueue()).toEqual([])

    doc.visibilityState = 'visible'
  })

  it('acquires Screen WakeLock on start, re-acquires on visibilitychange -> visible, and releases on stop()', async () => {
    const releaseFirst = vi.fn(async () => {})
    const releaseSecond = vi.fn(async () => {})
    let releaseHandler1 = null
    const sentinel1 = {
      released: false,
      release: releaseFirst,
      addEventListener: (ev, cb) => { if (ev === 'release') releaseHandler1 = cb },
    }
    const sentinel2 = {
      released: false,
      release: releaseSecond,
      addEventListener: () => {},
    }
    const requestWakeLock = vi.fn()
      .mockResolvedValueOnce(sentinel1)
      .mockResolvedValueOnce(sentinel2)

    const { doc } = setupEnv({
      visibilityState: 'visible',
      geolocation: {
        watchPosition: vi.fn(() => 1),
        clearWatch: vi.fn(),
        getCurrentPosition: vi.fn(),
      },
      wakeLock: { request: requestWakeLock },
    })

    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      trackingToken: 'tok-wakelock',
      trackingClosesAt: future(),
    })

    const stop = startLocationSharing(() => {})
    await vi.waitFor(() => expect(requestWakeLock).toHaveBeenCalledWith('screen'))
    expect(requestWakeLock).toHaveBeenCalledTimes(1)

    // Simulate OS releasing wake lock when tab hides, then re-acquiring on visible
    doc.visibilityState = 'hidden'
    sentinel1.released = true
    releaseHandler1?.()
    doc.dispatchEvent({ type: 'visibilitychange' })

    doc.visibilityState = 'visible'
    doc.dispatchEvent({ type: 'visibilitychange' })
    await vi.waitFor(() => expect(requestWakeLock).toHaveBeenCalledTimes(2))

    stop()
    expect(releaseSecond).toHaveBeenCalledTimes(1)
  })

  it('syncs queue to Service Worker, registers Background Sync, flushes with keepalive, and notifies on hidden/pagehide; fetches fresh GPS on visible/focus/pageshow/online', async () => {
    const swPostMessage = vi.fn()
    const syncRegister = vi.fn(async () => {})
    const periodicRegister = vi.fn(async () => {})
    const showNotification = vi.fn(async () => {})
    const registration = {
      active: { postMessage: swPostMessage },
      sync: { register: syncRegister },
      periodicSync: { register: periodicRegister },
      showNotification,
    }

    let watchErrCb = null
    const watchPosition = vi.fn((_ok, errCb) => {
      watchErrCb = errCb
      return 11
    })
    const clearWatch = vi.fn()
    const getCurrentPosition = vi.fn()

    const { win, doc } = setupEnv({
      visibilityState: 'visible',
      notificationPermission: 'granted',
      geolocation: { watchPosition, clearWatch, getCurrentPosition },
      serviceWorker: {
        controller: { postMessage: swPostMessage },
        ready: Promise.resolve(registration),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    })

    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      trackingToken: 'tok-lifecycle',
      trackingClosesAt: future(),
    })

    let nowMs = Date.parse('2026-11-14T10:31:12Z')
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs)
    try {
      const stop = startLocationSharing(() => {})
      await vi.waitFor(() => expect(periodicRegister).toHaveBeenCalledWith(SYNC_TAG, expect.any(Object)))

      // Queue a point and simulate GPS becoming unavailable right before phone locks
      queueLocationPoint({ latitude: 5.6037, longitude: -0.187, accuracy: 11 }, new Date(nowMs))
      watchErrCb?.({ code: 2 })

      fetchMock.mockResolvedValueOnce(reply(200, { accepted: 1, rejected: 0, sessionOpen: true }))
      doc.visibilityState = 'hidden'
      doc.dispatchEvent({ type: 'visibilitychange' })

      await vi.waitFor(() => expect(syncRegister).toHaveBeenCalledWith('flush-location-queue'))
      expect(swPostMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'SYNC_LOCATION',
        token: 'tok-lifecycle',
      }))
      await vi.waitFor(() => expect(showNotification).toHaveBeenCalled())
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/tracking\/points$/),
        expect.objectContaining({ keepalive: true }),
      )

      // Advance > 20s and wake via pageshow / focus -> restarts watch and requests fresh getCurrentPosition
      nowMs += 25_000
      doc.visibilityState = 'visible'
      getCurrentPosition.mockClear()
      win.dispatchEvent({ type: 'pageshow' })
      expect(getCurrentPosition).toHaveBeenCalledWith(
        expect.any(Function),
        expect.any(Function),
        expect.objectContaining({ enableHighAccuracy: true, maximumAge: 0, timeout: 10000 }),
      )
      expect(watchPosition).toHaveBeenCalledTimes(2)

      getCurrentPosition.mockClear()
      win.dispatchEvent({ type: 'focus' })
      expect(getCurrentPosition).toHaveBeenCalledTimes(1)

      // pagehide also triggers background sync
      syncRegister.mockClear()
      win.dispatchEvent({ type: 'pagehide' })
      await vi.waitFor(() => expect(syncRegister).toHaveBeenCalledWith('flush-location-queue'))

      stop()
    } finally {
      nowSpy.mockRestore()
    }
  })
})

describe('4. Service Worker v3 Background Sync & IndexedDB / Cache Queue Persistence', () => {
  function bootSwV3(fetchImpl, { withIndexedDb = true } = {}) {
    const swCode = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
    const handlers = {}
    const buckets = new Map()
    const clientMessages = []
    const idbData = new Map()

    const indexedDBMock = {
      open() {
        const req = {
          result: {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => {},
            transaction() {
              const tx = {
                oncomplete: null,
                onerror: null,
                objectStore() {
                  return {
                    put(val, key) {
                      idbData.set(key, val)
                      Promise.resolve().then(() => tx.oncomplete?.())
                    },
                    get(key) {
                      const r = { onsuccess: null, onerror: null, result: idbData.get(key) }
                      Promise.resolve().then(() => r.onsuccess?.())
                      return r
                    },
                    delete(key) {
                      idbData.delete(key)
                      Promise.resolve().then(() => tx.oncomplete?.())
                    },
                  }
                },
              }
              return tx
            },
            close: () => {},
          },
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
        }
        Promise.resolve().then(() => req.onsuccess?.())
        return req
      },
    }

    const keyOf = (req) => (typeof req === 'string' ? req : req.url)
    const caches = {
      async open(name) {
        if (!buckets.has(name)) buckets.set(name, new Map())
        const b = buckets.get(name)
        return {
          async addAll() {},
          async put(req, res) { b.set(keyOf(req), res) },
          async match(req) { return b.get(keyOf(req)) },
        }
      },
      async keys() { return [...buckets.keys()] },
      async delete(name) { return buckets.delete(name) },
      async match() { return undefined },
    }

    const self = {
      location: { origin: 'https://workrecords.online' },
      skipWaiting: vi.fn(),
      clients: {
        claim: vi.fn(),
        matchAll: async () => [{ postMessage: (msg) => clientMessages.push(msg), focus: vi.fn() }],
      },
      addEventListener(type, fn) {
        handlers[type] = fn
      },
    }

    vm.runInNewContext(swCode, {
      self,
      caches,
      fetch: fetchImpl,
      URL,
      Headers,
      Response: { error: () => ({ ok: false, status: 0 }) },
      ...(withIndexedDb ? { indexedDB: indexedDBMock } : {}),
    })

    return { handlers, idbData, buckets, clientMessages }
  }

  it('persists SYNC_LOCATION in IndexedDB, POSTs to /tracking/points on sync & periodicsync, and clears on CLEAR_LOCATION or 409', async () => {
    const sentRequests = []
    let nextStatus = 200
    const { handlers, idbData, clientMessages } = bootSwV3(async (url, init) => {
      sentRequests.push({ url, init })
      return { ok: nextStatus < 400, status: nextStatus }
    })

    const samplePoints = [
      { latitude: 5.6037, longitude: -0.187, accuracy: 8, recordedAt: '2026-11-14T10:35:00.000Z' },
      { latitude: 5.605, longitude: -0.188, accuracy: 9, recordedAt: '2026-11-14T10:36:00.000Z' },
    ]

    let msgTask
    handlers.message({
      data: {
        type: 'SYNC_LOCATION',
        apiUrl: 'https://aiiglvsvrbtahihttwge.supabase.co/functions/v1/api',
        token: 'sw-tok-123',
        points: samplePoints,
      },
      waitUntil: (p) => { msgTask = p },
    })
    await msgTask
    expect(idbData.get('active')?.points).toHaveLength(2)

    let syncTask
    handlers.sync({
      tag: 'flush-location-queue',
      waitUntil: (p) => { syncTask = p },
    })
    await syncTask

    expect(sentRequests).toHaveLength(1)
    expect(sentRequests[0].url).toBe('https://aiiglvsvrbtahihttwge.supabase.co/functions/v1/api/tracking/points')
    expect(sentRequests[0].init.headers.authorization).toBe('Bearer sw-tok-123')
    expect(JSON.parse(sentRequests[0].init.body).points).toEqual(samplePoints)
    expect(idbData.get('active')?.points).toEqual([])
    expect(clientMessages).toContainEqual({
      type: 'LOCATION_QUEUE_FLUSHED',
      flushedAt: ['2026-11-14T10:35:00.000Z', '2026-11-14T10:36:00.000Z'],
    })

    // Re-seed and test periodicsync + 409 session_closed cleanup
    handlers.message({
      data: {
        type: 'SYNC_LOCATION',
        apiUrl: 'https://aiiglvsvrbtahihttwge.supabase.co/functions/v1/api',
        token: 'sw-tok-closed',
        points: [samplePoints[0]],
      },
      waitUntil: (p) => { msgTask = p },
    })
    await msgTask
    nextStatus = 409

    let periodicTask
    handlers.periodicsync({
      tag: 'flush-location-queue',
      waitUntil: (p) => { periodicTask = p },
    })
    await periodicTask
    expect(idbData.has('active')).toBe(false)
    expect(clientMessages).toContainEqual({ type: 'LOCATION_SESSION_CLOSED' })

    // Explicit CLEAR_LOCATION clears IndexedDB state
    handlers.message({
      data: { type: 'SYNC_LOCATION', token: 'sw-tok-clear', points: [samplePoints[0]] },
      waitUntil: (p) => { msgTask = p },
    })
    await msgTask
    expect(idbData.has('active')).toBe(true)

    handlers.message({
      data: { type: 'CLEAR_LOCATION' },
      waitUntil: (p) => { msgTask = p },
    })
    await msgTask
    expect(idbData.has('active')).toBe(false)
  })

  it('falls back cleanly to Cache storage in sw.js v3 when IndexedDB is unavailable', async () => {
    const sentRequests = []
    const { handlers } = bootSwV3(async (url, init) => {
      sentRequests.push({ url, init })
      return { ok: true, status: 200 }
    }, { withIndexedDb: false })

    let msgTask
    handlers.message({
      data: {
        type: 'SYNC_LOCATION',
        apiUrl: 'https://aiiglvsvrbtahihttwge.supabase.co/functions/v1/api',
        session: { token: 'sw-cache-fallback-tok' },
        queue: [{ latitude: 5.61, longitude: -0.19, accuracy: 12, recordedAt: '2026-11-14T11:00:00.000Z' }],
      },
      waitUntil: (p) => { msgTask = p },
    })
    await msgTask

    let syncTask
    handlers.sync({
      tag: 'flush-location-queue',
      waitUntil: (p) => { syncTask = p },
    })
    await syncTask

    expect(sentRequests).toHaveLength(1)
    expect(sentRequests[0].init.headers.authorization).toBe('Bearer sw-cache-fallback-tok')
  })
})

describe('5. /verify/:token Tracking Bar & GPS Bridge', () => {
  it('mounts LocationSharingBar on /verify/:token in App.jsx and bridges VerifyCheck GPS readings into tracking queue', async () => {
    const { default: App } = await import('../src/App.jsx')

    setupEnv({ pathname: '/verify/sms-check-token-1234567890', standalone: false })
    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      fullName: 'Sales Rep',
      trackingToken: 'tok-verify-bar',
      trackingClosesAt: future(),
      canRecordVisits: true,
    })

    const html = await renderAsync(createElement(App))
    expect(html).toContain('Opening your check…')
    expect(html).toContain('ls-bar')
    expect(html).toContain('Sales Rep')
    expect(html).toContain('Record visit')
    expect(html).toContain('Set shop GPS')
    expect(html).toContain('Clock out')

    // Without fullName on session, falls back to staffId OPS-0001
    saveTrackingSession({
      type: 'check-in',
      staffId: 'OPS-0001',
      trackingToken: 'tok-verify-bar-2',
      trackingClosesAt: future(),
      canRecordVisits: true,
    })
    const htmlWithId = await renderAsync(createElement(App))
    expect(htmlWithId).toContain('OPS-0001')

    const verifySrc = readFileSync(new URL('../src/pages/VerifyCheck.jsx', import.meta.url), 'utf8')
    expect(verifySrc).toContain('queueLocationPoint(')
    expect(verifySrc).toContain('flushLocationQueue()')
    expect(trackingSession()?.staffId).toBe('OPS-0001')
  })
})
