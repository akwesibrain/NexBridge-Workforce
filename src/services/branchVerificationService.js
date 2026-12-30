/**
 * Smartphone Branch GPS Radius Verification service for Sales Reps,
 * Merchandisers ("Mechanizers"), and Supervisors.
 *
 * Flow:
 *   Select a branch -> Click Verify Location -> Capture fresh phone GPS ->
 *   Server compares against registered branch coordinates ->
 *   Within radius = Successful (`branchPass`) / Outside radius = Rejected.
 */

import { ApiFailure, api } from './backend/client'
import { clearTrackingSession, trackingSession } from './visitService'

const TRACKING_API = `${import.meta.env?.VITE_SUPABASE_URL ?? ''}/functions/v1/api`

const branchCache = new Map()
const branchInFlight = new Map()

const tidyField = (v, max = 120) =>
  String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max)

function normalizeBranch(raw, fallbackCompanyId = '') {
  if (!raw || typeof raw !== 'object') return null
  const shopId = String(raw.shopId ?? raw.shop_id ?? '').trim()
  if (!shopId) return null
  return {
    shopId,
    companyId: String(raw.companyId ?? raw.company_id ?? fallbackCompanyId).trim(),
    shopName: String(raw.shopName ?? raw.shop_name ?? shopId).trim(),
    town: String(raw.town ?? '').trim(),
    area: String(raw.area ?? '').trim(),
    address: String(raw.address ?? '').trim(),
    // Fallback `hasLocation !== false` if an older payload omits `hasLocation`.
    hasLocation: raw.hasLocation !== false,
    geofenceRadius: Number.isFinite(Number(raw.geofenceRadius ?? raw.geofence_radius))
      ? Number(raw.geofenceRadius ?? raw.geofence_radius)
      : null,
    ...(raw.visited !== undefined ? { visited: Boolean(raw.visited) } : {}),
  }
}

export function clearBranchCache() {
  branchCache.clear()
  branchInFlight.clear()
}

export function peekCachedCompanyBranches(companyId) {
  const key = String(companyId ?? '').trim()
  if (!key) return null
  return branchCache.get(key) ?? null
}

/**
 * Optimistically insert or update a branch in the in-memory company directory cache
 * (for example right after an employee verifies a newly entered manual shop).
 */
export function upsertCachedCompanyBranch(companyId, rawBranch) {
  const key = String(companyId ?? '').trim()
  if (!key) return null
  const normalized = normalizeBranch(rawBranch, key)
  if (!normalized) return null
  const existing = branchCache.get(key)
  if (!Array.isArray(existing)) {
    branchCache.set(key, [normalized])
    return normalized
  }
  const idx = existing.findIndex((b) => b.shopId === normalized.shopId)
  if (idx >= 0) {
    const next = [...existing]
    next[idx] = { ...existing[idx], ...normalized }
    branchCache.set(key, next)
  } else {
    branchCache.set(key, [normalized, ...existing])
  }
  return normalized
}

/**
 * Validate field-staff manual shop entry (`Shop / Outlet name` + `City or town` required,
 * `Area / Landmark` optional).
 */
export function validateManualBranchInput(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const shopName = tidyField(input.shopName)
  const town = tidyField(input.town)
  const area = tidyField(input.area)
  const address = tidyField(input.address)
  const errors = {}
  if (shopName.length < 2) {
    errors.shopName = 'Enter the shop or outlet name (at least 2 characters).'
  }
  if (town.length < 2) {
    errors.town = 'Enter the city or town (at least 2 characters).'
  }
  return {
    valid: Object.keys(errors).length === 0,
    errors,
    value: {
      shopName,
      town,
      area,
      ...(address ? { address } : {}),
    },
  }
}

/**
 * Validate manual branch form state and invoke `onVerify` when valid.
 * Returns `{ ok: true, value }` when dispatched, or `{ ok: false, errors }` when invalid.
 */
export function submitManualBranchVerification(manualShop, onVerify) {
  const parsed = validateManualBranchInput(manualShop)
  if (!parsed.valid) {
    return { ok: false, errors: parsed.errors }
  }
  onVerify?.(
    { manualShop: parsed.value },
    { shopId: '', ...parsed.value, isManual: true },
  )
  return { ok: true, value: parsed.value }
}

/**
 * Normalize arguments passed to `<BranchLocationVerifier onVerify={...} />` into either
 * `{ shopId, manualShop: null, shopMeta }` or `{ shopId: '', manualShop, shopMeta }`.
 */
export function resolveVerifyTarget(arg1, arg2, fallbackShopId = '', fallbackMeta = null) {
  if (arg1 && typeof arg1 === 'object') {
    if (arg1.manualShop && typeof arg1.manualShop === 'object') {
      const parsed = validateManualBranchInput(arg1.manualShop)
      return {
        shopId: '',
        manualShop: parsed.value,
        shopMeta: arg2 ?? { ...parsed.value, isManual: true },
      }
    }
    if ('shopName' in arg1 && !arg1.shopId) {
      const parsed = validateManualBranchInput(arg1)
      return {
        shopId: '',
        manualShop: parsed.value,
        shopMeta: arg2 ?? { ...parsed.value, isManual: true },
      }
    }
  }
  const shopId = String((typeof arg1 === 'string' ? arg1 : fallbackShopId) ?? '').trim()
  return {
    shopId,
    manualShop: null,
    shopMeta: arg2 ?? fallbackMeta,
  }
}

/**
 * Adopt a successful branch verification payload (`POST /attendance/verify-branch`,
 * `POST /tracking/verify-location`, or `POST /verify/:token/ping`) into consistent
 * parent state (`shopId`, `shopMeta`, `verification`) and refresh company branch cache
 * when a manual or unmapped shop was created/updated.
 */
export function adoptVerifiedBranchResponse({
  res = {},
  fallbackShopId = '',
  fallbackMeta = null,
  manualShop = null,
  companyId = '',
  defaultRadius = 150,
  fix = null,
}) {
  const locationCapturedForHr = Boolean(
    res?.locationCapturedForHr || res?.code === 'verified-unmapped-captured',
  )
  const resolvedShopId = String(res?.shopId ?? fallbackShopId ?? '').trim()
  const resolvedShopName =
    String(
      res?.shopName ??
        manualShop?.shopName ??
        fallbackMeta?.shopName ??
        'Branch',
    ).trim() || 'Branch'
  const resolvedTown = String(
    res?.town ?? manualShop?.town ?? fallbackMeta?.town ?? '',
  ).trim()
  const resolvedArea = String(
    res?.area ?? manualShop?.area ?? fallbackMeta?.area ?? '',
  ).trim()
  const permittedRadiusM =
    res?.permittedRadiusM ??
    fallbackMeta?.geofenceRadius ??
    defaultRadius ??
    150

  const shopMeta = {
    ...(fallbackMeta && typeof fallbackMeta === 'object' ? fallbackMeta : {}),
    shopId: resolvedShopId,
    companyId: String(companyId ?? fallbackMeta?.companyId ?? '').trim(),
    shopName: resolvedShopName,
    town: resolvedTown,
    area: resolvedArea,
    hasLocation: locationCapturedForHr ? false : fallbackMeta?.hasLocation !== false,
    geofenceRadius: permittedRadiusM,
  }

  const cid = String(companyId ?? '').trim()
  if (cid && resolvedShopId && (manualShop || locationCapturedForHr)) {
    upsertCachedCompanyBranch(cid, shopMeta)
    void fetchCompanyBranches(cid, { force: true }).catch(() => {})
  }

  const autoMatchedBranch = Boolean(res?.autoMatchedBranch)
  const addedToAssignedShops = Boolean(
    res?.addedToAssignedShops || manualShop || autoMatchedBranch,
  )

  const verification = {
    status: 'verified',
    code: res?.code ?? 'verified',
    ...(res?.rangeTier ? { rangeTier: res.rangeTier } : {}),
    ...(res?.flaggedForHrReview ? { flaggedForHrReview: true } : {}),
    ...(res?.nearBranchMaxM != null ? { nearBranchMaxM: res.nearBranchMaxM } : {}),
    ...(res?.appliedCushionM ? { appliedCushionM: res.appliedCushionM } : {}),
    locationCapturedForHr,
    autoMatchedBranch,
    addedToAssignedShops,
    shopId: resolvedShopId,
    shopName: resolvedShopName,
    town: resolvedTown,
    area: resolvedArea,
    distanceM: res?.distanceM ?? (locationCapturedForHr ? 0 : null),
    permittedRadiusM,
    accuracyM: res?.accuracyM ?? fix?.accuracy ?? null,
    branchPass: res?.branchPass,
    expiresAt: res?.expiresAt,
    fix,
    message: res?.message,
  }

  return {
    shopId: resolvedShopId,
    shopMeta,
    addedToAssignedShops,
    verification,
  }
}

/**
 * Append a newly verified manual shop into an employee's local `assignedShops`
 * array (up to `maxShops = 7`) without duplicating existing entries.
 */
export function mergeShopIntoAssignedList(assignedShops = [], shopMeta = null, maxShops = 7) {
  const list = Array.isArray(assignedShops) ? assignedShops : []
  if (!shopMeta?.shopId) return list
  if (list.some((item) => (item?.shopId ?? item?.shop_id) === shopMeta.shopId)) {
    return list
  }
  if (list.length >= maxShops) return list
  return [...list, shopMeta]
}

/**
 * Load employee branch verification context (`requiresBranchVerification`,
 * `companyId`, `defaultGeofenceRadius`, `assignedShops`).
 */
export function fetchBranchContext(staffId, sitePass = null) {
  const trimmed = String(staffId ?? '').trim()
  const query = sitePass ? `?pass=${encodeURIComponent(sitePass)}` : ''
  return api(`/attendance/branch-context/${encodeURIComponent(trimmed)}${query}`)
}

/**
 * Fetch all active branches/malls/supermarkets for a company (854 Retail /
 * 853 Operations), cached in-memory per `companyId` so searching is instant.
 */
export async function fetchCompanyBranches(companyId, { force = false } = {}) {
  const key = String(companyId ?? '').trim()
  if (!key) return { shops: [] }
  if (!force && branchCache.has(key)) {
    return { shops: branchCache.get(key) }
  }
  if (!force && branchInFlight.has(key)) {
    return branchInFlight.get(key)
  }

  const request = api(`/public/shops?companyId=${encodeURIComponent(key)}`)
    .then((payload) => {
      const list = Array.isArray(payload) ? payload : (payload?.shops ?? [])
      const shops = list.map((item) => normalizeBranch(item, key)).filter(Boolean)
      branchCache.set(key, shops)
      return { shops }
    })
    .finally(() => {
      branchInFlight.delete(key)
    })

  branchInFlight.set(key, request)
  return request
}

/**
 * Verify phone GPS coordinates against a registered or manually entered branch
 * via `/attendance/verify-branch`.
 */
export function verifyAttendanceBranch({
  staffId,
  shopId,
  manualShop = null,
  latitude,
  longitude,
  accuracy = null,
  isMock = false,
  context = 'standalone',
}) {
  const trimmedShopId = String(shopId ?? '').trim()
  return api('/attendance/verify-branch', {
    method: 'POST',
    body: {
      staffId: String(staffId ?? '').trim(),
      ...(manualShop ? { manualShop } : { shopId: trimmedShopId }),
      latitude,
      longitude,
      accuracy,
      isMock: isMock === true,
      context,
    },
  })
}

/**
 * Verify phone GPS coordinates against a branch during an active field tracking
 * session (`Authorization: Bearer <trackingToken>` -> `POST /tracking/verify-location`).
 */
export async function verifyTrackingBranch({ shopId, manualShop = null, location }) {
  const session = trackingSession()
  if (!session?.token) {
    throw new ApiFailure(
      'Clock in first. Branch visit verification requires an active field shift.',
      409,
      { code: 'session_closed' },
    )
  }

  const requestBody = manualShop
    ? { manualShop, location }
    : { shopId, location }

  let response
  try {
    response = await fetch(`${TRACKING_API}/tracking/verify-location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify(requestBody),
    })
  } catch {
    throw new ApiFailure('Could not reach the server. Check your mobile data and try again.', 0, {})
  }

  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    if (
      response.status === 401 ||
      payload?.code === 'session_closed' ||
      payload?.code === 'invalid_token'
    ) {
      clearTrackingSession()
    }
    throw new ApiFailure(
      payload?.error ?? payload?.message ?? 'Location verification was rejected.',
      response.status,
      payload ?? {},
    )
  }
  return payload
}

/**
 * Ping `/verify/:token/ping` with `manualShop` when an employee verifies an
 * SMS attendance check at a manually entered shop (`shopId` not yet selected).
 */
export function verifySmsBranchWithManualShop(
  token,
  { manualShop, latitude, longitude, accuracy = null, isMock = false } = {},
) {
  return api(`/verify/${encodeURIComponent(token)}/ping`, {
    method: 'POST',
    body: {
      manualShop,
      latitude,
      longitude,
      accuracy,
      isMock: isMock === true,
    },
  })
}

/**
 * Capture a fresh high-accuracy GPS reading from the worker's smartphone.
 */
export function capturePhoneGps({ timeout = 12000 } = {}) {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation?.getCurrentPosition) {
      resolve({ ok: false, status: 'unsupported' })
      return
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = pos?.coords
        if (Number.isFinite(coords?.latitude) && Number.isFinite(coords?.longitude)) {
          resolve({
            ok: true,
            fix: {
              latitude: coords.latitude,
              longitude: coords.longitude,
              accuracy: Number.isFinite(coords.accuracy) ? coords.accuracy : null,
              isMock: coords?.isMock === true || pos?.mocked === true,
            },
          })
        } else {
          resolve({ ok: false, status: 'unavailable' })
        }
      },
      (err) => {
        resolve({
          ok: false,
          status: err?.code === 1 ? 'denied' : 'unavailable',
        })
      },
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout,
      },
    )
  })
}

/**
 * Filter a branch list by branch/mall/supermarket name, town, area, or address.
 */
export function filterBranches(branches = [], query = '', limit = 25) {
  const normalized = Array.isArray(branches) ? branches : []
  const q = String(query ?? '').trim().toLowerCase()
  const matched = !q
    ? normalized
    : normalized.filter((b) => {
        const haystack = `${b.shopName ?? ''} ${b.town ?? ''} ${b.area ?? ''} ${b.address ?? ''}`.toLowerCase()
        return haystack.includes(q)
      })
  return {
    totalMatches: matched.length,
    items: matched.slice(0, limit),
  }
}

/**
 * Normalize an `ApiFailure` or error from branch verification into a UI rejection card object.
 */
export function toVerificationRejection(err, fallbackShopId = '', fallbackRadius = 150) {
  const data = err?.data ?? {}
  const distanceM = Number.isFinite(Number(data.distanceM)) ? Number(data.distanceM) : null
  const permittedRadiusM = Number.isFinite(Number(data.permittedRadiusM))
    ? Number(data.permittedRadiusM)
    : fallbackRadius
  return {
    status: 'rejected',
    code: data.code ?? 'outside-branch-radius',
    shopId: data.shopId ?? fallbackShopId,
    shopName: data.shopName ?? '',
    ...(data.town ? { town: data.town } : {}),
    ...(data.area ? { area: data.area } : {}),
    distanceM,
    permittedRadiusM,
    ...(Array.isArray(data.nearbyBranches) && data.nearbyBranches.length > 0
      ? { nearbyBranches: data.nearbyBranches }
      : {}),
    message:
      err?.message ||
      data.error ||
      data.message ||
      'Your phone GPS is outside the permitted radius for this branch.',
  }
}
