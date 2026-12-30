/**
 * Live location sharing from a field employee's phone to the Supabase backend.
 *
 * Rules:
 *   - Only Supervisors, Sales Reps and Merchandisers receive a `trackingToken`
 *     when they clock in. No token means no location sharing.
 *   - Points are thinned on the phone (20 s or 15 m) and queued locally while
 *     mobile data is out, then sent in batches to `POST /tracking/points`.
 *   - Batches under 60 KB use `fetch(..., { keepalive: true })` (splitting to
 *     <= 100 points when backgrounded) and sync to the Service Worker so
 *     in-flight and queued points survive app switches and screen locks.
 *   - On clock-out, session expiry, or `409 session_closed`, watching stops
 *     immediately and any unsent queue is cleared.
 */

import {
  LIVE_STALE_MINUTES,
  MAX_POINTS_PER_DAY,
  MAX_POINTS_PER_REQUEST,
  MIN_METRES,
  MIN_SECONDS,
  distanceMetres,
  shopStays,
  summariseTrail,
} from '../../supabase/functions/_shared/rules/tracking.js'
import { TRACKING_EVENT, clearTrackingSession, trackingSession } from './visitService'

export { LIVE_STALE_MINUTES, shopStays, summariseTrail, TRACKING_EVENT }

/** Roles tracked live between clock-in and clock-out. */
export const TRACKED_CATEGORIES = new Set(['supervisor', 'sales-rep', 'merchandiser'])
export const QUEUE_KEY = 'tracking:queue'
export const SYNC_TAG = 'flush-location-queue'

const API = `${import.meta.env?.VITE_SUPABASE_URL ?? ''}/functions/v1/api`
const KEEPALIVE_MAX_BYTES = 60_000
const BACKGROUND_BATCH_LIMIT = 100
const WATCH_STALE_MS = 20_000

let lastAcceptedByStaff = new Map()
let inFlight = null
let forceBackgroundFlush = false
let internalNavUntil = 0

/** Mark an intentional same-origin link transition so `beforeunload` does not nag between app screens. */
export function markInternalNavigation(durationMs = 1500) {
  internalNavUntil = Date.now() + durationMs
}

export function shouldWarnBeforeUnload() {
  return Boolean(trackingSession()) && Date.now() > internalNavUntil
}

export function handleTrackingBeforeUnload(event) {
  if (!shouldWarnBeforeUnload()) return
  event.preventDefault()
  event.returnValue = ''
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length
  }
  return str.length
}

export function readLocationQueue() {
  try {
    const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeLocationQueue(points) {
  try {
    if (!points.length) localStorage.removeItem(QUEUE_KEY)
    else localStorage.setItem(QUEUE_KEY, JSON.stringify(points.slice(-MAX_POINTS_PER_DAY)))
  } catch { /* storage unavailable */ }
}

export function clearLocationQueue() {
  lastAcceptedByStaff.clear()
  try { localStorage.removeItem(QUEUE_KEY) } catch { /* ignore */ }
}

/** Mirror the active session and queued points into the Service Worker for Background Sync. */
export function syncLocationToServiceWorker({ registerSync = false } = {}) {
  if (typeof navigator === 'undefined' || !navigator.serviceWorker) return
  const session = trackingSession()
  if (!session) {
    try {
      navigator.serviceWorker.controller?.postMessage?.({ type: 'CLEAR_LOCATION' })
      const regPromise = navigator.serviceWorker.ready ?? navigator.serviceWorker.getRegistration?.()
      regPromise
        ?.then((reg) => reg?.active?.postMessage?.({ type: 'CLEAR_LOCATION' }))
        ?.catch?.(() => {})
    } catch { /* ignore */ }
    return
  }

  const queue = readLocationQueue()
  const payload = {
    type: 'SYNC_LOCATION',
    apiUrl: API,
    token: session.token,
    session,
    queue,
    points: queue,
  }
  try {
    const controller = navigator.serviceWorker.controller
    controller?.postMessage?.(payload)
    const regPromise = navigator.serviceWorker.ready ?? navigator.serviceWorker.getRegistration?.()
    regPromise
      ?.then((reg) => {
        if (reg?.active && reg.active !== controller) {
          reg.active.postMessage?.(payload)
        }
        if (registerSync) {
          return reg?.sync?.register?.(SYNC_TAG)
        }
        return undefined
      })
      ?.catch?.(() => {})
  } catch { /* ignore */ }
}

/**
 * Thin and queue one GPS fix for the active session on this phone.
 * @returns {{ ok: boolean, queued?: boolean, reason?: string }}
 */
export function queueLocationPoint(coords, at = new Date(), { isMock = false } = {}) {
  const session = trackingSession()
  if (!session) {
    clearLocationQueue()
    return { ok: false, reason: 'session_closed' }
  }
  if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) {
    return { ok: false, reason: 'bad-location' }
  }
  const recordedAt = at instanceof Date ? at.toISOString() : new Date(at).toISOString()
  const point = {
    latitude: coords.latitude,
    longitude: coords.longitude,
    accuracy: Number.isFinite(coords.accuracy) ? Math.round(coords.accuracy) : null,
    recordedAt,
    ...(isMock === true ? { isMock: true } : {}),
  }

  const queue = readLocationQueue()
  const prev = queue[queue.length - 1] ?? lastAcceptedByStaff.get(session.staffId) ?? null
  if (prev) {
    const prevMs = Date.parse(prev.recordedAt ?? prev.at)
    const nextMs = Date.parse(recordedAt)
    const seconds = (nextMs - prevMs) / 1000
    if (Number.isFinite(seconds) && seconds < MIN_SECONDS && distanceMetres(prev, point) < MIN_METRES) {
      return { ok: true, queued: false }
    }
  }

  queue.push(point)
  writeLocationQueue(queue)
  lastAcceptedByStaff.set(session.staffId, point)
  return { ok: true, queued: true }
}

async function doFlush() {
  let totalSent = 0
  let lastAcceptedAt = null
  while (true) {
    const session = trackingSession()
    if (!session) {
      clearLocationQueue()
      syncLocationToServiceWorker()
      return { ok: false, reason: 'session_closed' }
    }
    const queue = readLocationQueue()
    if (!queue.length) {
      syncLocationToServiceWorker()
      return { ok: true, sent: totalSent, at: lastAcceptedAt }
    }

    const isBackground = forceBackgroundFlush
      || (typeof document !== 'undefined' && document.visibilityState === 'hidden')
    const maxBatch = isBackground
      ? Math.min(MAX_POINTS_PER_REQUEST, BACKGROUND_BATCH_LIMIT)
      : MAX_POINTS_PER_REQUEST

    let batch = queue.slice(0, maxBatch)
    let body = JSON.stringify({ points: batch })
    let bodyBytes = utf8ByteLength(body)
    if (isBackground && bodyBytes >= KEEPALIVE_MAX_BYTES && batch.length > 1) {
      const scaled = Math.max(1, Math.floor((batch.length * (KEEPALIVE_MAX_BYTES - 4000)) / bodyBytes))
      batch = batch.slice(0, scaled)
      body = JSON.stringify({ points: batch })
      bodyBytes = utf8ByteLength(body)
    }
    const keepalive = bodyBytes < KEEPALIVE_MAX_BYTES

    let response
    try {
      response = await fetch(`${API}/tracking/points`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${session.token}`,
        },
        body,
        ...(keepalive ? { keepalive: true } : {}),
      })
    } catch {
      syncLocationToServiceWorker({ registerSync: isBackground })
      return { ok: false, reason: 'offline' }
    }

    const payload = await response.json().catch(() => null)
    if (response.status === 409 || response.status === 401 || payload?.code === 'session_closed' || payload?.code === 'invalid_token') {
      const active = trackingSession()
      if (!active || active.token === session.token) {
        clearTrackingSession()
        clearLocationQueue()
      }
      syncLocationToServiceWorker()
      return { ok: false, reason: 'session_closed' }
    }
    if (!response.ok) {
      // Transient server / rate-limit failure: keep points queued for retry.
      syncLocationToServiceWorker({ registerSync: isBackground })
      return { ok: false, reason: 'offline' }
    }

    const flushedAt = new Set(batch.map((point) => point.recordedAt))
    const remaining = readLocationQueue().filter((point) => !flushedAt.has(point.recordedAt))
    writeLocationQueue(remaining)
    totalSent += Number(payload?.accepted ?? batch.length)
    lastAcceptedAt = batch[batch.length - 1]?.recordedAt ?? new Date().toISOString()
    if (!remaining.length) {
      syncLocationToServiceWorker()
      return { ok: true, sent: totalSent, at: lastAcceptedAt }
    }
  }
}

/** Upload queued points in batches of up to 500 (or <= 100 with keepalive when backgrounded). */
export function flushLocationQueue(options = {}) {
  if (options?.background) forceBackgroundFlush = true
  if (!inFlight) {
    inFlight = doFlush().finally(() => {
      inFlight = null
      forceBackgroundFlush = false
    })
  }
  return inFlight
}

function notifyLocationOff() {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  const title = 'Turn Location Back On'
  const options = {
    body: 'Your field shift is still active. Turn Location (GPS) back on so your route continues recording.',
    tag: 'workforce-location-off',
    renotify: true,
    data: { url: '/attendance' },
  }
  try {
    if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
      const regPromise = navigator.serviceWorker.ready ?? navigator.serviceWorker.getRegistration?.()
      if (regPromise) {
        regPromise
          .then((reg) => {
            if (reg?.showNotification) return reg.showNotification(title, options)
            navigator.serviceWorker.controller?.postMessage?.({ type: 'NOTIFY_LOCATION_OFF', ...options, title })
            return undefined
          })
          .catch(() => {})
        return
      }
      if (navigator.serviceWorker.controller?.postMessage) {
        navigator.serviceWorker.controller.postMessage({ type: 'NOTIFY_LOCATION_OFF', ...options, title })
        return
      }
    }
    if (typeof Notification === 'function') {
      new Notification(title, options)
    }
  } catch { /* ignore notification errors */ }
}

/**
 * Start sending this phone's location while a tracking session is open.
 * Calls `onState({ status, at?, accuracy?, message? })`.
 * Returns a cleanup function that stops watching GPS and releases WakeLock.
 */
export function startLocationSharing(staffIdOrOnState, maybeOnState) {
  const onState = typeof staffIdOrOnState === 'function' ? staffIdOrOnState : maybeOnState
  if (typeof navigator === 'undefined' || !navigator.geolocation) {
    onState?.({ status: 'unsupported' })
    return () => {}
  }
  if (!trackingSession()) {
    clearLocationQueue()
    onState?.({ status: 'stopped' })
    return () => {}
  }

  let stopped = false
  let watchId = null
  let timer = null
  let lastFixAt = 0
  let lastStatus = 'starting'
  let wakeLockSentinel = null
  let permissionStatus = null

  const emit = (next) => {
    lastStatus = next.status
    onState?.(next)
  }

  const acquireWakeLock = async () => {
    if (stopped) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (wakeLockSentinel && !wakeLockSentinel.released) return
    if (typeof navigator === 'undefined' || !navigator.wakeLock?.request) return
    try {
      const sentinel = await navigator.wakeLock.request('screen')
      if (stopped) {
        await sentinel?.release?.()?.catch?.(() => {})
        return
      }
      wakeLockSentinel = sentinel
      sentinel?.addEventListener?.('release', () => {
        if (wakeLockSentinel === sentinel) wakeLockSentinel = null
      })
    } catch {
      // Silently ignore when unsupported, battery saver active, or hidden
    }
  }

  const releaseWakeLock = () => {
    const sentinel = wakeLockSentinel
    wakeLockSentinel = null
    if (sentinel) {
      try {
        void sentinel.release?.()?.catch?.(() => {})
      } catch { /* ignore */ }
    }
  }

  const stop = () => {
    if (stopped) return
    stopped = true
    if (watchId != null) navigator.geolocation.clearWatch(watchId)
    if (timer != null) clearInterval(timer)
    releaseWakeLock()
    if (permissionStatus) {
      permissionStatus.removeEventListener?.('change', onPermissionChange)
      if (permissionStatus.onchange === onPermissionChange) permissionStatus.onchange = null
      permissionStatus = null
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('pagehide', onPageHide)
    }
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
    if (typeof navigator !== 'undefined' && navigator.serviceWorker?.removeEventListener) {
      navigator.serviceWorker.removeEventListener('message', onSwMessage)
    }
  }

  const endSession = () => {
    stop()
    clearLocationQueue()
    syncLocationToServiceWorker()
    emit({ status: 'stopped' })
  }

  const checkSession = () => {
    if (!trackingSession()) {
      endSession()
      return false
    }
    return true
  }

  const syncQueue = async (accuracy = null) => {
    if (stopped || !checkSession()) return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      syncLocationToServiceWorker({ registerSync: true })
      emit({ status: 'offline' })
      return
    }
    const res = await flushLocationQueue()
    if (stopped) return
    if (!res.ok && res.reason === 'session_closed') {
      endSession()
      return
    }
    if (!res.ok && res.reason === 'offline') {
      emit({ status: 'offline' })
      return
    }
    emit({ status: 'sharing', at: res.at ?? new Date().toISOString(), accuracy })
  }

  const onPosition = (pos) => {
    if (stopped || !checkSession()) return
    lastFixAt = Date.now()
    const fixTime = new Date(pos.timestamp || Date.now())
    const q = queueLocationPoint(pos.coords, fixTime, {
      isMock: pos.coords?.isMock === true || pos.mocked === true,
    })
    if (!q.ok && q.reason === 'session_closed') {
      endSession()
      return
    }
    syncLocationToServiceWorker()
    if (!q.queued && readLocationQueue().length === 0) {
      emit({ status: 'sharing', at: fixTime.toISOString(), accuracy: pos.coords.accuracy })
      return
    }
    void syncQueue(pos.coords.accuracy)
  }

  const onGeoError = (err) => {
    if (stopped) return
    watchId = null
    lastFixAt = 0
    emit(err?.code === 1
      ? { status: 'denied' }
      : { status: 'unavailable', message: 'Turn on Location (GPS) on this phone.' })
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      notifyLocationOff()
    }
  }

  const requestFreshPosition = () => {
    if (stopped || !checkSession()) return
    navigator.geolocation?.getCurrentPosition?.(
      onPosition,
      onGeoError,
      { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 },
    )
  }

  const startWatch = () => {
    if (stopped) return
    if (watchId != null) {
      navigator.geolocation.clearWatch(watchId)
      watchId = null
    }
    lastFixAt = Date.now()
    watchId = navigator.geolocation.watchPosition(
      onPosition,
      onGeoError,
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 },
    )
  }

  const onBackground = () => {
    if (stopped || !checkSession()) return
    syncLocationToServiceWorker({ registerSync: true })
    if (readLocationQueue().length) {
      void flushLocationQueue({ background: true })
    }
    if (lastStatus === 'denied' || lastStatus === 'unavailable') {
      notifyLocationOff()
    }
  }

  const onForeground = ({ alwaysSync = false } = {}) => {
    if (stopped || !checkSession()) return
    void acquireWakeLock()
    if (watchId == null || Date.now() - lastFixAt > WATCH_STALE_MS) {
      startWatch()
    }
    requestFreshPosition()
    if (alwaysSync || readLocationQueue().length) {
      void syncQueue()
    }
  }

  function onOnline() {
    onForeground({ alwaysSync: true })
  }

  function onFocus() {
    onForeground()
  }

  function onPageShow() {
    onForeground()
  }

  function onPageHide() {
    onBackground()
  }

  function onVisibilityChange() {
    if (stopped || typeof document === 'undefined') return
    if (document.visibilityState === 'hidden') {
      onBackground()
      return
    }
    if (document.visibilityState === 'visible') {
      onForeground()
    }
  }

  function onPermissionChange() {
    if (stopped || !permissionStatus) return
    if (permissionStatus.state === 'denied') {
      onGeoError({ code: 1 })
    } else if (permissionStatus.state === 'granted') {
      onForeground()
    }
  }

  function onSwMessage(event) {
    if (stopped) return
    const data = event?.data
    if (!data) return
    if (data.type === 'LOCATION_SESSION_CLOSED') {
      clearTrackingSession()
      endSession()
      return
    }
    if (data.type === 'LOCATION_QUEUE_FLUSHED' && Array.isArray(data.flushedAt)) {
      const sent = new Set(data.flushedAt)
      const remaining = readLocationQueue().filter((p) => !sent.has(p.recordedAt))
      writeLocationQueue(remaining)
    }
  }

  emit({ status: 'starting' })
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline)
    window.addEventListener('focus', onFocus)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('pagehide', onPageHide)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.addEventListener) {
    navigator.serviceWorker.addEventListener('message', onSwMessage)
  }
  if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
    navigator.permissions
      .query({ name: 'geolocation' })
      .then((perm) => {
        if (stopped || !perm) return
        permissionStatus = perm
        if (perm.addEventListener) perm.addEventListener('change', onPermissionChange)
        else perm.onchange = onPermissionChange
        if (perm.state === 'denied') onGeoError({ code: 1 })
      })
      .catch(() => {})
  }
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    const regPromise = navigator.serviceWorker.ready ?? navigator.serviceWorker.getRegistration?.()
    regPromise
      ?.then((reg) => reg?.periodicSync?.register?.(SYNC_TAG, { minInterval: 5 * 60 * 1000 }))
      ?.catch?.(() => {})
  }

  void acquireWakeLock()
  syncLocationToServiceWorker()
  if (readLocationQueue().length) void syncQueue()

  startWatch()
  requestFreshPosition()

  timer = setInterval(checkSession, 15000)
  return stop
}
