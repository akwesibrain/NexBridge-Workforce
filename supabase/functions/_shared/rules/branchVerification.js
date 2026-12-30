/**
 * Smartphone Branch GPS Radius Verification rules and HMAC branch passes.
 *
 * Compares a field employee's live smartphone GPS coordinates against the
 * selected branch's registered `(latitude, longitude)` and permitted geofence
 * radius (`shop.geofence_radius ?? monitoring.defaultGeofenceRadius ?? 150`m):
 *   - `distanceM <= permittedRadiusM` -> Verification Successful (`ok: true`)
 *   - `distanceM > permittedRadiusM`  -> Verification Rejected (`outside-branch-radius`)
 */

import { distanceMeters } from './monitoring.js'

export const DEFAULT_BRANCH_RADIUS_M = 150
export const DEFAULT_NEAR_BRANCH_RADIUS_M = 500
export const DEFAULT_GPS_ACCURACY_CUSHION_M = 100
export const BRANCH_PASS_TTL_MS = 5 * 60 * 1000
export const VALID_BRANCH_CONTEXTS = ['check-in', 'check-out', 'visit', 'standalone', 'sms-check']
export const HR_SHOP_LOCATION_SOURCES = ['manual', 'map-adjusted', 'geocoded']
export const PHOTON_URL = 'https://photon.komoot.io/api/'
export const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search'
export const GEOCODE_USER_AGENT = 'WorkforcePro-Attendance/1.0 (+https://workrecords.online)'
export const GHANA_PHOTON_BBOX = '-3.26,4.73,1.20,11.18'
export const GEOCODE_TIMEOUT_MS = 6000

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function base64UrlEncode(bytes) {
  let binary = ''
  bytes.forEach((byte) => {
    binary += String.fromCharCode(byte)
  })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlDecode(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return null
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

/** Constant-time string equality so timing leaks nothing about expected HMACs. */
function sameText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

async function hmacSha256(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)))
  return base64UrlEncode(mac)
}

function positiveFiniteRadius(value) {
  if (value == null || typeof value === 'boolean' || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null
}

function isPhoneCoordinate(value, limit) {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit
}

function parseShopCoordinate(value, limit) {
  if (value == null || typeof value === 'boolean' || value === '') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) && Math.abs(n) <= limit ? n : null
}

export function normalizeBranchContext(context, fallback = 'standalone') {
  const normalized = typeof context === 'string' ? context.trim().toLowerCase() : ''
  return VALID_BRANCH_CONTEXTS.includes(normalized) ? normalized : fallback
}

/**
 * Resolves the permitted radius in metres for a branch:
 *   1. `shop.geofenceRadius` / `shop.geofence_radius` if finite `> 0`
 *   2. `monitoringSettings.defaultGeofenceRadius` if finite `> 0`
 *   3. `DEFAULT_BRANCH_RADIUS_M` (`150`)
 */
export function resolvePermittedRadius(shop, monitoringSettings) {
  return (
    positiveFiniteRadius(shop?.geofenceRadius) ??
    positiveFiniteRadius(shop?.geofence_radius) ??
    positiveFiniteRadius(monitoringSettings?.defaultGeofenceRadius) ??
    DEFAULT_BRANCH_RADIUS_M
  )
}

/** Formats a distance in metres (`< 1000` -> `120 m`, `>= 1000` -> `1.45 km`). */
export function formatBranchDistance(metres) {
  const n = Number(metres)
  if (!Number.isFinite(n)) return '0 m'
  if (n < 1000) return `${Math.round(n)} m`
  return `${(n / 1000).toFixed(2)} km`
}

/**
 * Pure server/rule evaluation comparing live smartphone GPS coordinates against
 * a branch's registered coordinates and permitted radius.
 *
 * When `allowUnmappedCapture` is `true` (used by live field verification routes),
 * an unmapped branch (`latitude == null || longitude == null`) captures the
 * employee's live GPS reading (`distanceM: 0`, `locationCapturedForHr: true`) so
 * HR can 1-click confirm the pin, while ANY mapped branch strictly enforces
 * `distanceM <= permittedRadiusM`.
 */
export function evaluateBranchLocation({
  position,
  shop,
  monitoringSettings,
  allowUnmappedCapture = false,
  useRangeVerification = false,
} = {}) {
  const permittedRadiusM = resolvePermittedRadius(shop, monitoringSettings)

  if (!isPhoneCoordinate(position?.latitude, 90) || !isPhoneCoordinate(position?.longitude, 180)) {
    return {
      ok: false,
      verified: false,
      code: 'gps-unavailable',
      distanceM: null,
      permittedRadiusM,
      accuracyM: null,
      message: "Could not read your phone's GPS coordinates. Turn on Location Services and try again.",
    }
  }

  const accuracyM =
    typeof position.accuracy === 'number' && Number.isFinite(position.accuracy) && position.accuracy >= 0
      ? Math.round(position.accuracy)
      : null

  const shopLat = parseShopCoordinate(shop?.latitude, 90)
  const shopLng = parseShopCoordinate(shop?.longitude, 180)
  if (shopLat == null || shopLng == null) {
    if (allowUnmappedCapture && shop && typeof shop === 'object') {
      const shopId = shop.shopId ?? shop.shop_id ?? null
      const shopName = shop.shopName ?? shop.shop_name ?? 'Branch'
      const town = shop.town ?? ''
      const area = shop.area ?? ''
      return {
        ok: true,
        verified: true,
        code: 'verified-unmapped-captured',
        locationCapturedForHr: true,
        shopId,
        shopName,
        town,
        area,
        distanceM: 0,
        permittedRadiusM,
        accuracyM,
        message: `Location recorded at ${shopName} (new/unmapped shop — your live GPS was sent to HR to confirm this branch pin).`,
      }
    }
    return {
      ok: false,
      verified: false,
      code: 'branch-unmapped',
      distanceM: null,
      permittedRadiusM,
      accuracyM: null,
      message: 'This branch does not have registered GPS coordinates yet. Contact HR.',
    }
  }

  const shopId = shop.shopId ?? shop.shop_id ?? null
  const shopName = shop.shopName ?? shop.shop_name ?? 'Branch'
  const town = shop.town ?? ''
  const area = shop.area ?? ''
  const distanceM = distanceMeters(position.latitude, position.longitude, shopLat, shopLng)

  if (!useRangeVerification) {
    if (distanceM <= permittedRadiusM) {
      return {
        ok: true,
        verified: true,
        code: 'verified',
        shopId,
        shopName,
        town,
        area,
        distanceM,
        permittedRadiusM,
        accuracyM,
        message: `Location verified at ${shopName} (${distanceM} m from branch, within ${permittedRadiusM} m permitted radius).`,
      }
    }

    return {
      ok: false,
      verified: false,
      code: 'outside-branch-radius',
      shopId,
      shopName,
      town,
      area,
      distanceM,
      permittedRadiusM,
      accuracyM,
      message: `Location verification rejected: You are ${formatBranchDistance(distanceM)} away from ${shopName} (permitted radius: ${permittedRadiusM} m). Move physically to the branch and click Verify Location again.`,
    }
  }

  const rawMaxCushion =
    monitoringSettings?.gpsAccuracyCushion ??
    monitoringSettings?.gpsAccuracyCushionM ??
    DEFAULT_GPS_ACCURACY_CUSHION_M
  const maxCushionM = Number.isFinite(Number(rawMaxCushion))
    ? Math.max(0, Math.min(250, Math.round(Number(rawMaxCushion))))
    : DEFAULT_GPS_ACCURACY_CUSHION_M
  const appliedCushionM =
    accuracyM != null && accuracyM > 0 ? Math.min(accuracyM, maxCushionM) : 0
  const effectiveCoreRadiusM = permittedRadiusM + appliedCushionM

  const rawNearMax =
    monitoringSettings?.nearBranchRadius ?? monitoringSettings?.nearBranchRadiusM
  const configuredNearMax =
    rawNearMax !== undefined && rawNearMax !== null && rawNearMax !== '' && Number.isFinite(Number(rawNearMax))
      ? Math.round(Number(rawNearMax))
      : Math.max(DEFAULT_NEAR_BRANCH_RADIUS_M, permittedRadiusM * 2)
  const nearBranchMaxM = Math.max(effectiveCoreRadiusM, configuredNearMax)

  if (distanceM <= permittedRadiusM) {
    return {
      ok: true,
      verified: true,
      code: 'verified',
      rangeTier: 'in-range',
      flaggedForHrReview: false,
      appliedCushionM: 0,
      nearBranchMaxM,
      shopId,
      shopName,
      town,
      area,
      distanceM,
      permittedRadiusM,
      accuracyM,
      message: `Location verified at ${shopName} (${distanceM} m from branch, within 0–${permittedRadiusM} m range).`,
    }
  }

  if (distanceM <= effectiveCoreRadiusM) {
    return {
      ok: true,
      verified: true,
      code: 'verified',
      rangeTier: 'in-range-cushion',
      flaggedForHrReview: false,
      appliedCushionM,
      nearBranchMaxM,
      shopId,
      shopName,
      town,
      area,
      distanceM,
      permittedRadiusM,
      accuracyM,
      message: `Location verified at ${shopName} (${distanceM} m from branch, within ${permittedRadiusM} m + ±${appliedCushionM} m indoor GPS cushion).`,
    }
  }

  if (distanceM <= nearBranchMaxM) {
    return {
      ok: true,
      verified: true,
      code: 'verified-near-branch',
      rangeTier: 'near-range',
      flaggedForHrReview: true,
      appliedCushionM,
      nearBranchMaxM,
      shopId,
      shopName,
      town,
      area,
      distanceM,
      permittedRadiusM,
      accuracyM,
      message: `Location verified near ${shopName} (${distanceM} m from branch — within ${permittedRadiusM + 1}–${nearBranchMaxM} m near-branch range, flagged for HR review).`,
    }
  }

  return {
    ok: false,
    verified: false,
    code: 'outside-branch-radius',
    rangeTier: 'out-of-range',
    flaggedForHrReview: false,
    appliedCushionM,
    nearBranchMaxM,
    shopId,
    shopName,
    town,
    area,
    distanceM,
    permittedRadiusM,
    accuracyM,
    message: `Location verification rejected: You are ${formatBranchDistance(distanceM)} away from ${shopName} (permitted range: 0–${permittedRadiusM} m, max near-branch range: ${nearBranchMaxM} m). Move physically to the branch and click Verify Location again.`,
  }
}

/**
 * Signs a short-lived (`5` min) HMAC-SHA256 branch pass so `POST /attendance/events`
 * can verify that the employee just passed radius verification at `shopId`.
 */
export async function makeBranchPass(
  { staffId, shopId, distanceM, permittedRadiusM, nowMs = Date.now() },
  secret,
) {
  if (typeof secret !== 'string' || !secret) {
    throw new Error('Branch pass secret is required.')
  }
  const normalizedStaffId = String(staffId ?? '').trim().toUpperCase()
  const normalizedShopId = String(shopId ?? '').trim()
  if (!normalizedStaffId || !normalizedShopId) {
    throw new Error('staffId and shopId are required for a branch pass.')
  }
  const expiresAtMs = Math.floor(nowMs) + BRANCH_PASS_TTL_MS
  const payload = {
    s: normalizedStaffId,
    h: normalizedShopId,
    d: Math.round(Number(distanceM) || 0),
    r: Math.round(Number(permittedRadiusM) || DEFAULT_BRANCH_RADIUS_M),
    e: expiresAtMs,
  }
  const encodedPayload = base64UrlEncode(encoder.encode(JSON.stringify(payload)))
  const signingInput = `bp1.${encodedPayload}`
  const signature = await hmacSha256(secret, signingInput)
  return {
    branchPass: `${signingInput}.${signature}`,
    expiresAt: new Date(expiresAtMs).toISOString(),
  }
}

/**
 * Verifies an HMAC-SHA256 signed branch pass against expected `{ staffId, shopId, nowMs }`.
 */
export async function verifyBranchPass(
  pass,
  { staffId, shopId, nowMs = Date.now() } = {},
  secret,
) {
  if (typeof pass !== 'string' || pass.length > 1024 || typeof secret !== 'string' || !secret) {
    return { valid: false, reason: 'invalid' }
  }
  const parts = pass.split('.')
  if (parts.length !== 3 || parts[0] !== 'bp1' || !parts[1] || !parts[2]) {
    return { valid: false, reason: 'invalid' }
  }

  const signingInput = `bp1.${parts[1]}`
  const expectedSig = await hmacSha256(secret, signingInput)
  if (!sameText(expectedSig, parts[2])) {
    return { valid: false, reason: 'invalid' }
  }

  const decodedBytes = base64UrlDecode(parts[1])
  if (!decodedBytes) return { valid: false, reason: 'invalid' }

  let payload
  try {
    payload = JSON.parse(decoder.decode(decodedBytes))
  } catch {
    return { valid: false, reason: 'invalid' }
  }

  if (
    !payload ||
    typeof payload !== 'object' ||
    typeof payload.s !== 'string' ||
    typeof payload.h !== 'string' ||
    typeof payload.d !== 'number' ||
    !Number.isFinite(payload.d) ||
    typeof payload.r !== 'number' ||
    !Number.isFinite(payload.r) ||
    typeof payload.e !== 'number' ||
    !Number.isFinite(payload.e)
  ) {
    return { valid: false, reason: 'invalid' }
  }

  if (payload.d < 0 || payload.r <= 0 || payload.d > payload.r) {
    return { valid: false, reason: 'invalid' }
  }

  const expectedStaff = String(staffId ?? '').trim().toUpperCase()
  if (!expectedStaff || payload.s !== expectedStaff) {
    return { valid: false, reason: 'staff-mismatch' }
  }

  if (shopId !== undefined && shopId !== null && String(shopId).trim() !== '') {
    if (payload.h !== String(shopId).trim()) {
      return { valid: false, reason: 'shop-mismatch' }
    }
  }

  if (payload.e <= nowMs) {
    return { valid: false, reason: 'expired' }
  }

  return {
    valid: true,
    staffId: payload.s,
    shopId: payload.h,
    distanceM: payload.d,
    permittedRadiusM: payload.r,
    expiresAt: new Date(payload.e).toISOString(),
  }
}

/* --------------------------------------------------------------------------
 * Manual branch input, anti-bypass shop matching, HR shop creation & geocoding
 * ------------------------------------------------------------------------ */

function cleanText(value, max = 120) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/\s+/g, ' ').slice(0, max)
}

function normKey(value) {
  return cleanText(value, 240).toLowerCase()
}

function hasRegisteredCoords(shop) {
  return (
    parseShopCoordinate(shop?.latitude, 90) != null &&
    parseShopCoordinate(shop?.longitude, 180) != null
  )
}

function pickBestCandidate(matches) {
  if (!matches.length) return null
  return matches.find((item) => hasRegisteredCoords(item)) ?? matches[0]
}

/**
 * Validates field staff manual branch entry (`{ shopName, town, area, address }`).
 * Requires `shopName` (>= 2 chars) and `town` (>= 2 chars); `area` and `address`
 * are optional strings trimmed and capped at 120 chars.
 */
export function parseManualBranchInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'Enter the shop name and city or town.' }
  }
  const shopName = cleanText(raw.shopName ?? raw.name, 120)
  const town = cleanText(raw.town, 120)
  const area = cleanText(raw.area, 120)
  const address = cleanText(raw.address, 120)

  if (shopName.length < 2) {
    return { error: 'Enter the shop or outlet name (at least 2 characters).' }
  }
  if (town.length < 2) {
    return { error: 'Enter the city or town (at least 2 characters).' }
  }
  return {
    value: { shopName, town, area, address },
  }
}

const SAME_LOCAL_AREA_MAX_M = 3000

function distanceFromPositionToShop(position, shop) {
  const posLat = parseShopCoordinate(position?.latitude, 90)
  const posLng = parseShopCoordinate(position?.longitude, 180)
  const shopLat = parseShopCoordinate(shop?.latitude, 90)
  const shopLng = parseShopCoordinate(shop?.longitude, 180)
  if (posLat == null || posLng == null || shopLat == null || shopLng == null) {
    return null
  }
  return Math.round(distanceMeters(posLat, posLng, shopLat, shopLng))
}

function pickNearestOrBest(matches, position) {
  if (!matches.length) return null
  if (position && parseShopCoordinate(position.latitude, 90) != null && parseShopCoordinate(position.longitude, 180) != null) {
    const withDist = matches
      .map((item) => ({ item, dist: distanceFromPositionToShop(position, item) }))
      .sort((a, b) => (a.dist ?? Number.MAX_SAFE_INTEGER) - (b.dist ?? Number.MAX_SAFE_INTEGER))
    return withDist[0]?.item ?? matches[0]
  }
  return pickBestCandidate(matches)
}

function withinLocalAreaOrUnmapped(shop, position) {
  if (!position) return true
  const dist = distanceFromPositionToShop(position, shop)
  // Unmapped shops (dist == null) or mapped shops within 3 km count as the same local branch
  return dist == null || dist <= SAME_LOCAL_AREA_MAX_M
}

/**
 * Matches a manually typed branch against existing active shops for the company
 * so an employee cannot bypass an already-mapped shop's geofence by re-typing
 * its name manually — while distinguishing multi-branch chains across different
 * areas/cities (e.g. China Mall Amasaman 22 km away vs China Mall Spintex).
 */
export function findMatchingExistingShop(shops, manualShop, position = null) {
  const list = Array.isArray(shops)
    ? shops.filter((s) => s && typeof s === 'object' && s.status !== 'inactive')
    : []
  if (!list.length || !manualShop) return null

  const targetName = normKey(manualShop.shopName ?? manualShop.name)
  const targetTown = normKey(manualShop.town)
  const targetArea = normKey(manualShop.area)
  if (!targetName) return null

  const nameOf = (s) => normKey(s.shop_name ?? s.baseName ?? s.shopName)
  const townOf = (s) => normKey(s.town)
  const areaOf = (s) => normKey(s.area)

  // Tier 1: Exact `(shop_name, town, area)` match — always same branch.
  const tier1 = list.filter(
    (s) => nameOf(s) === targetName && townOf(s) === targetTown && areaOf(s) === targetArea,
  )
  if (tier1.length) return pickNearestOrBest(tier1, position)

  // Tier 1b: Combined name + area/town match (e.g. DB has `China Mall Spintex` or `Melcom` + `Spintex`, user typed `China Mall` + `Spintex Road` or `Melcom Spintex`).
  const tierCombined = list.filter((s) => {
    const n = nameOf(s)
    const a = areaOf(s)
    const t = townOf(s)
    if (!n) return false
    if ((a && `${n} ${a}` === targetName) || (t && `${n} ${t}` === targetName)) return true
    if (targetArea && n === `${targetName} ${targetArea}`) return true
    const areaFirstWord = targetArea.split(' ')[0]
    if (areaFirstWord && areaFirstWord.length >= 3 && n === `${targetName} ${areaFirstWord}`) return true
    if (targetTown && n === `${targetName} ${targetTown}`) return true
    return false
  })
  if (tierCombined.length) return pickNearestOrBest(tierCombined, position)

  // Tier 2: Same `shop_name` + same `town` where either side omitted `area`.
  // When user specified a distinct `targetArea` and `position` is known, only match if within 3 km so two branches in Accra (e.g. Spintex vs Weija) don't collide.
  if (targetTown) {
    const tier2 = list.filter(
      (s) =>
        nameOf(s) === targetName &&
        townOf(s) === targetTown &&
        (!areaOf(s) || !targetArea) &&
        (!targetArea || withinLocalAreaOrUnmapped(s, position)),
    )
    if (tier2.length) return pickNearestOrBest(tier2, position)
  }

  // Tier 3: Exact `shop_name` on an OSM-imported / legacy shop with blank `town` and `area`.
  // When `position` is provided, only match if within 3 km so a blank-town OSM branch 22 km away never blocks a different branch.
  const tier3 = list.filter(
    (s) => nameOf(s) === targetName && !townOf(s) && !areaOf(s) && withinLocalAreaOrUnmapped(s, position),
  )
  if (tier3.length) return pickNearestOrBest(tier3, position)

  return null
}

function extractChainBaseName(rawName) {
  const cleaned = normKey(rawName)
    .replace(/\s*[—–-]\s*.*$/, '')
    .trim()
  return cleaned
}

function isSameChainBrand(selectedName, candidateName) {
  const a = extractChainBaseName(selectedName)
  const b = extractChainBaseName(candidateName)
  if (!a || !b || a.length < 3 || b.length < 3) return false
  if (a === b) return true
  if (b.startsWith(`${a} `) || a.startsWith(`${b} `)) return true
  // Share at least the first two words for multi-word retail chains (e.g. "china mall amasaman" vs "china mall spintex")
  const wordsA = a.split(' ')
  const wordsB = b.split(' ')
  if (wordsA.length >= 2 && wordsB.length >= 2 && wordsA[0] === wordsB[0] && wordsA[1] === wordsB[1]) {
    const twoWordPrefix = `${wordsA[0]} ${wordsA[1]}`
    if (twoWordPrefix.length >= 6) return true
  }
  return false
}

/**
 * When an employee selects one branch of a multi-branch chain (e.g. "China Mall"
 * Amasaman) while physically standing inside another registered branch of the
 * same chain in the same company (e.g. "China Mall Spintex"), resolves the
 * physically matching branch and its passing evaluation.
 */
export function findSameChainVerifiedBranch(
  shops,
  selectedShop,
  position,
  monitoringSettings = null,
) {
  if (!Array.isArray(shops) || !selectedShop || !position) return null
  const selectedId = String(selectedShop.shop_id ?? selectedShop.shopId ?? '').trim()
  const selectedName = selectedShop.shop_name ?? selectedShop.baseName ?? selectedShop.shopName ?? ''
  if (!selectedName) return null

  const matches = []
  for (const cand of shops) {
    if (!cand || typeof cand !== 'object' || cand.status === 'inactive') continue
    const candId = String(cand.shop_id ?? cand.shopId ?? '').trim()
    if (!candId || candId === selectedId) continue
    if (!hasRegisteredCoords(cand)) continue
    const candName = cand.shop_name ?? cand.baseName ?? cand.shopName ?? ''
    if (!isSameChainBrand(selectedName, candName)) continue

    const evalRes = evaluateBranchLocation({
      position,
      shop: cand,
      monitoringSettings,
    })
    if (evalRes.ok && evalRes.verified) {
      matches.push({ shop: cand, evaluation: evalRes })
    }
  }

  if (!matches.length) return null
  matches.sort((a, b) => (a.evaluation.distanceM ?? 0) - (b.evaluation.distanceM ?? 0))
  return matches[0]
}

/**
 * Returns up to `limit` active mapped branches in the company within `maxDistanceM`
 * of `position`, sorted nearest-first, so the UI can offer 1-tap branch selection
 * when an employee accidentally picked a distant branch.
 */
export function findNearbyCompanyBranches(
  shops,
  position,
  { excludeShopId = '', maxDistanceM = 600, limit = 3, monitoringSettings = null } = {},
) {
  if (!Array.isArray(shops) || !position) return []
  const excluded = String(excludeShopId ?? '').trim()
  const nearby = []
  for (const cand of shops) {
    if (!cand || typeof cand !== 'object' || cand.status === 'inactive') continue
    const candId = String(cand.shop_id ?? cand.shopId ?? '').trim()
    if (!candId || candId === excluded) continue
    const dist = distanceFromPositionToShop(position, cand)
    if (dist == null || dist > maxDistanceM) continue
    nearby.push({
      shopId: candId,
      shopName: String(cand.shop_name ?? cand.shopName ?? candId).trim(),
      town: String(cand.town ?? '').trim(),
      area: String(cand.area ?? '').trim(),
      address: String(cand.address ?? '').trim(),
      distanceM: dist,
      geofenceRadius: resolvePermittedRadius(cand, monitoringSettings),
      withinRadius: dist <= resolvePermittedRadius(cand, monitoringSettings),
    })
  }
  nearby.sort((a, b) => a.distanceM - b.distanceM)
  return nearby.slice(0, limit)
}

/**
 * Validates HR direct shop creation (`POST /hr/shops`).
 */
export function validateHrManualShop(raw, { defaultGeofenceRadius = DEFAULT_BRANCH_RADIUS_M } = {}) {
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const errors = {}

  const companyId = cleanText(body.companyId, 60)
  if (!companyId) errors.companyId = 'Choose a company first.'

  const shopName = cleanText(body.shopName, 160)
  if (shopName.length < 2) errors.shopName = 'Enter the shop name (at least 2 characters).'

  const town = cleanText(body.town, 120)
  if (town.length < 2) errors.town = 'Enter the city or town (at least 2 characters).'

  const area = cleanText(body.area, 120)
  const address = cleanText(body.address, 240)

  const fallbackRadius = positiveFiniteRadius(defaultGeofenceRadius) ?? DEFAULT_BRANCH_RADIUS_M
  let geofenceRadius = fallbackRadius
  if (body.geofenceRadius !== undefined && body.geofenceRadius !== null && body.geofenceRadius !== '') {
    if (typeof body.geofenceRadius === 'boolean' || typeof body.geofenceRadius === 'object') {
      errors.geofenceRadius = 'Geofence radius must be between 25 and 2000 metres.'
    } else {
      const parsedRadius = Number(body.geofenceRadius)
      if (!Number.isInteger(parsedRadius) || parsedRadius < 25 || parsedRadius > 2000) {
        errors.geofenceRadius = 'Geofence radius must be between 25 and 2000 metres.'
      } else {
        geofenceRadius = parsedRadius
      }
    }
  }

  const locObj =
    body.location && typeof body.location === 'object' && !Array.isArray(body.location)
      ? body.location
      : null
  const rawLat = body.latitude !== undefined ? body.latitude : locObj?.latitude
  const rawLng = body.longitude !== undefined ? body.longitude : locObj?.longitude
  const hasLat = rawLat !== undefined && rawLat !== null && rawLat !== ''
  const hasLng = rawLng !== undefined && rawLng !== null && rawLng !== ''

  let latitude = null
  let longitude = null
  let locationSource = null
  let locationLabel = null

  if (hasLat !== hasLng) {
    errors.latitude = 'Enter both latitude and longitude, or leave both empty.'
  } else if (hasLat && hasLng) {
    const latNum = typeof rawLat === 'boolean' || typeof rawLat === 'object' ? NaN : Number(rawLat)
    const lngNum = typeof rawLng === 'boolean' || typeof rawLng === 'object' ? NaN : Number(rawLng)
    if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90) {
      errors.latitude = 'Latitude must be between -90 and 90.'
    }
    if (!Number.isFinite(lngNum) || lngNum < -180 || lngNum > 180) {
      errors.longitude = 'Longitude must be between -180 and 180.'
    }
    const rawSource = cleanText(body.locationSource ?? locObj?.locationSource, 30)
    if (!rawSource) {
      locationSource = 'manual'
    } else if (HR_SHOP_LOCATION_SOURCES.includes(rawSource)) {
      locationSource = rawSource
    } else {
      errors.locationSource = 'Location source must be manual, map-adjusted, or geocoded.'
    }

    if (!errors.latitude && !errors.longitude && !errors.locationSource) {
      latitude = latNum
      longitude = lngNum
      locationLabel = cleanText(body.locationLabel ?? locObj?.locationLabel, 300) || null
    }
  }

  if (Object.keys(errors).length > 0) {
    return { errors }
  }

  return {
    value: {
      companyId,
      shopName,
      town,
      area,
      address,
      geofenceRadius,
      latitude,
      longitude,
      locationSource,
      locationLabel,
    },
  }
}

function dedupeStringsCaseInsensitive(items) {
  const out = []
  const seen = new Set()
  for (const raw of items) {
    const cleaned = cleanText(raw, 160)
    if (!cleaned) continue
    const k = cleaned.toLowerCase()
    if (seen.has(k)) continue
    seen.add(k)
    out.push(cleaned)
  }
  return out
}

/**
 * Validates and builds the Ghana geocoding query for `/hr/geocode`.
 * Supports free-text search (`q >= 3` chars) and structured shop lookup
 * whenever `shopName.length >= 2` (even when `town` and `area` are blank!).
 */
export function buildGeocodeQuery({ q, shopName, area, town, address } = {}) {
  const free = cleanText(q, 120)
  const name = cleanText(shopName, 120)
  const cleanArea = cleanText(area, 120)
  const cleanTown = cleanText(town, 120)
  const cleanAddress = cleanText(address, 120)

  if (free) {
    if (free.length < 3) {
      return {
        ok: false,
        status: 'invalid',
        results: [],
        message: 'Type at least 3 letters.',
      }
    }
    const deduped = dedupeStringsCaseInsensitive([free])
    const query = /\bghana\s*$/i.test(deduped[deduped.length - 1] ?? '')
      ? deduped.join(', ')
      : `${deduped.join(', ')}, Ghana`
    return {
      ok: true,
      query,
      key: query.toLowerCase(),
      searchTerm: free,
    }
  }

  if (name.length < 2) {
    return {
      ok: false,
      status: 'invalid',
      results: [],
      message: 'Enter the shop name first (at least 2 characters).',
    }
  }

  const parts = dedupeStringsCaseInsensitive([name, cleanAddress, cleanArea, cleanTown])
  const query = /\bghana\s*$/i.test(parts[parts.length - 1] ?? '')
    ? parts.join(', ')
    : `${parts.join(', ')}, Ghana`
  return {
    ok: true,
    query,
    key: query.toLowerCase(),
    searchTerm: name,
  }
}

export function mapPhotonFeatures(data) {
  const features = Array.isArray(data?.features) ? data.features : []
  return features
    .map((f) => {
      const coords = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : null
      const longitude = coords ? Number(coords[0]) : NaN
      const latitude = coords ? Number(coords[1]) : NaN
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null
      if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null
      const props = f?.properties && typeof f.properties === 'object' ? f.properties : {}
      const labelParts = dedupeStringsCaseInsensitive([
        props.name,
        props.street,
        props.district,
        props.city,
        props.state,
      ])
      const id =
        props.osm_id != null
          ? `photon-${String(props.osm_type ?? 'n').toLowerCase()}${props.osm_id}`
          : `${latitude},${longitude}`
      return {
        id: String(id),
        label: labelParts.join(', ') || 'Unnamed place',
        latitude,
        longitude,
        kind: [props.osm_key, props.osm_value].filter(Boolean).join(' · '),
        provider: 'OpenStreetMap (Photon)',
      }
    })
    .filter(Boolean)
    .slice(0, 6)
}

export function mapNominatimResults(data) {
  return (Array.isArray(data) ? data : [])
    .map((d) => {
      const latitude = Number(d?.lat)
      const longitude = Number(d?.lon)
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null
      if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null
      return {
        id: String(d.place_id ?? `${latitude},${longitude}`),
        label: String(d.display_name || 'Unnamed place'),
        latitude,
        longitude,
        kind: [d.category, d.type].filter(Boolean).join(' · '),
        provider: 'OpenStreetMap (Nominatim)',
      }
    })
    .filter(Boolean)
    .slice(0, 6)
}

export function mapShopDirectoryResults(rows) {
  const seen = new Set()
  const out = []
  for (const s of Array.isArray(rows) ? rows : []) {
    const latitude = parseShopCoordinate(s?.latitude, 90)
    const longitude = parseShopCoordinate(s?.longitude, 180)
    if (latitude == null || longitude == null) continue
    const baseName = cleanText(s.shop_name ?? s.baseName ?? s.shopName, 160) || 'Shop'
    const dedupeKey = `${baseName.toLowerCase()}|${latitude.toFixed(5)}|${longitude.toFixed(5)}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const labelParts = dedupeStringsCaseInsensitive([baseName, s.address, s.area, s.town])
    out.push({
      id: String(s.shop_id ?? s.shopId ?? `${latitude},${longitude}`),
      label: labelParts.join(', ') || baseName,
      latitude,
      longitude,
      kind: 'Mapped branch',
      provider: 'Shop Directory',
    })
    if (out.length >= 6) break
  }
  return out
}

/**
 * Multi-provider geocoding chain with non-fatal caching and local `public.shops` fallback:
 *   1. Cache hit (`geocode_cache` within 24h)
 *   2. Komoot Photon (`photon.komoot.io`, Ghana bbox, 6s timeout)
 *   3. OpenStreetMap Nominatim (`nominatim.openstreetmap.org`, `countrycodes=gh`, 6s timeout)
 *   4. Mapped active rows in `public.shops` matching `searchTerm` before ever returning `'error'`
 */
export async function resolveGeocodeLookup({
  query,
  key = String(query ?? '').toLowerCase(),
  searchTerm = '',
  fetchImpl = fetch,
  readCache = null,
  writeCache = null,
  searchFallbackShops = null,
} = {}) {
  if (typeof readCache === 'function') {
    try {
      const cachedResults = await readCache(key)
      if (Array.isArray(cachedResults)) {
        return {
          status: cachedResults.length ? 'ok' : 'no-results',
          results: cachedResults,
          query,
        }
      }
    } catch (err) {
      console.warn('geocode cache read skipped', err)
    }
  }

  const headers = {
    Accept: 'application/json',
    'Accept-Language': 'en',
    'User-Agent': GEOCODE_USER_AGENT,
  }

  let results = []
  let anyExternalReachable = false

  // 1) Try Komoot Photon first
  try {
    const photonUrl = `${PHOTON_URL}?q=${encodeURIComponent(query)}&limit=6&lang=en&bbox=${GHANA_PHOTON_BBOX}`
    const photonRes = await fetchImpl(photonUrl, {
      headers,
      signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS),
    })
    if (!photonRes.ok) throw new Error(`Photon HTTP ${photonRes.status}`)
    const photonData = await photonRes.json()
    anyExternalReachable = true
    results = mapPhotonFeatures(photonData)
  } catch (err) {
    console.warn('photon geocode fallback triggered', err?.message ?? err)
  }

  // 2) If Photon errored or returned 0 results, try Nominatim
  if (results.length === 0) {
    try {
      const nominatimUrl = `${NOMINATIM_URL}?format=jsonv2&limit=6&countrycodes=gh&q=${encodeURIComponent(query)}`
      const nomRes = await fetchImpl(nominatimUrl, {
        headers,
        signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS),
      })
      if (!nomRes.ok) throw new Error(`Nominatim HTTP ${nomRes.status}`)
      const nomData = await nomRes.json()
      anyExternalReachable = true
      results = mapNominatimResults(nomData)
    } catch (err) {
      console.warn('nominatim geocode fallback triggered', err?.message ?? err)
    }
  }

  if (results.length > 0 && typeof writeCache === 'function') {
    try {
      await writeCache(key, results)
    } catch (err) {
      console.warn('geocode cache write skipped', err)
    }
  }

  // 3) If external providers returned 0 results or both errored, check mapped active shops
  if (results.length === 0 && typeof searchFallbackShops === 'function' && searchTerm) {
    try {
      const fallbackRows = await searchFallbackShops(searchTerm)
      const mapped = mapShopDirectoryResults(fallbackRows)
      if (mapped.length > 0) {
        return {
          status: 'ok',
          results: mapped,
          query,
        }
      }
    } catch (err) {
      console.warn('local shops geocode fallback failed', err)
    }
  }

  if (results.length === 0 && !anyExternalReachable) {
    return {
      status: 'error',
      results: [],
      query,
      message: 'The location service could not be reached. Check the connection, or set the location on the map.',
    }
  }

  if (results.length === 0 && anyExternalReachable && typeof writeCache === 'function') {
    try {
      await writeCache(key, [])
    } catch (err) {
      console.warn('geocode empty cache write skipped', err)
    }
  }

  return {
    status: results.length ? 'ok' : 'no-results',
    results,
    query,
  }
}
