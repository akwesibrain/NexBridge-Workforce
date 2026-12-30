/**
 * SMS verification rules for field staff, shared by the browser and the server.
 *
 * Exactly three checks per working day, at times that differ per employee per
 * day. A future check time exists only in the server's schedule table.
 */

import { VERIFICATIONS_PER_SHIFT } from './records.js'

const EARTH_RADIUS_M = 6371000
const toRadians = (degrees) => (degrees * Math.PI) / 180

/** Straight-line distance between two coordinates, in whole metres. */
export function distanceMeters(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1)
  const dLng = toRadians(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2
  return Math.round(2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(a)))
}

const isCoordinate = (value, limit) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit

/**
 * Check a device position against a shop's geofence (legacy helper kept for
 * older records and rule tests).
 * @returns {{ status: 'passed'|'failed'|'unavailable', distance: number|null }}
 */
export function checkGeofence(position, shop) {
  if (
    !isCoordinate(position?.latitude, 90) ||
    !isCoordinate(position?.longitude, 180) ||
    shop?.latitude == null ||
    shop?.longitude == null
  ) {
    return { status: 'unavailable', distance: null }
  }
  const distance = distanceMeters(position.latitude, position.longitude, shop.latitude, shop.longitude)
  return { status: distance <= shop.geofenceRadius ? 'passed' : 'failed', distance }
}

/**
 * Measure how far a device position is from the employee's nearest mapped shop
 * ("distance only, HR decides" — no pass/fail radius).
 * @param {object} position { latitude, longitude }
 * @param {object[]} shops  shops on the employee's list
 * @returns {{ status: 'recorded'|'unavailable', distance: number|null, shopId: string|null }}
 */
export function measureShopDistance(position, shops = []) {
  if (!isCoordinate(position?.latitude, 90) || !isCoordinate(position?.longitude, 180)) {
    return { status: 'unavailable', distance: null, shopId: null }
  }
  let nearestDistance = null
  let nearestShopId = null
  for (const shop of shops) {
    if (!shop || shop.latitude == null || shop.longitude == null) continue
    const d = distanceMeters(position.latitude, position.longitude, shop.latitude, shop.longitude)
    if (nearestDistance === null || d < nearestDistance) {
      nearestDistance = d
      nearestShopId = shop.shopId ?? shop.shop_id ?? null
    }
  }
  return {
    status: 'recorded',
    distance: nearestDistance,
    shopId: nearestShopId ?? shops[0]?.shopId ?? shops[0]?.shop_id ?? null,
  }
}

/** A failed face check outranks any location result. */
export function verificationResult(facePassed, gpsStatus) {
  if (!facePassed) return 'failed-face'
  if (gpsStatus === 'unavailable') return 'gps-unavailable'
  if (gpsStatus === 'failed') return 'outside-shop'
  return 'verified'
}

function clampChecksPerDay(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return VERIFICATIONS_PER_SHIFT
  return Math.max(1, Math.min(10, Math.round(n)))
}

/**
 * Random dispatch times inside `[startMinutes, endMinutes)`, one in each
 * proportional segment of the window.
 * @param {function} random returns a number from 0 up to 1
 * @param {number} [checksPerDay=3] number of checks (`1..10`)
 * @returns {number[]} minutes after Accra midnight, ascending
 */
export function scheduleCheckMinutes(
  startMinutes,
  endMinutes,
  random = Math.random,
  checksPerDay = VERIFICATIONS_PER_SHIFT,
) {
  if (endMinutes <= startMinutes) return []
  const total = clampChecksPerDay(checksPerDay)
  const segment = (endMinutes - startMinutes) / total
  const margin = Math.min(10, Math.floor(segment / 4))
  return Array.from({ length: total }, (_, index) => {
    const span = Math.max(1, Math.floor(segment - 2 * margin))
    const offset = margin + Math.floor(random() * span)
    return Math.min(endMinutes - 1, Math.floor(startMinutes + index * segment + offset))
  })
}

/**
 * Dispatch times for either a full day (when `nowMinutes` is null or before the
 * shift starts) or the remaining shift window (`max(shiftStart, nowMinutes + leadMinutes)`
 * up to `shiftEnd`), never scheduling timestamps in the past.
 */
export function scheduleRemainingCheckMinutes(
  shiftStart,
  shiftEnd,
  nowMinutes = null,
  random = Math.random,
  leadMinutes = 5,
  checksPerDay = VERIFICATIONS_PER_SHIFT,
) {
  if (shiftEnd <= shiftStart) return []
  const total = clampChecksPerDay(checksPerDay)
  if (nowMinutes == null || Math.floor(nowMinutes) + leadMinutes <= shiftStart) {
    return scheduleCheckMinutes(shiftStart, shiftEnd, random, total)
  }
  const fromMinutes = Math.max(shiftStart, Math.floor(nowMinutes) + leadMinutes)
  const remaining = shiftEnd - fromMinutes
  if (remaining < 15) return []

  const fullSpan = shiftEnd - shiftStart
  let count
  if (total === 1) {
    count = 1
  } else if (total === VERIFICATIONS_PER_SHIFT) {
    const twoThirds = Math.max(180, Math.floor((fullSpan * 2) / VERIFICATIONS_PER_SHIFT))
    count = remaining < 90 ? 1 : remaining < twoThirds ? 2 : VERIFICATIONS_PER_SHIFT
  } else {
    const proportional = Math.ceil((remaining / Math.max(1, fullSpan)) * total)
    const maxFitting = Math.max(1, Math.floor(remaining / 30))
    count = Math.max(1, Math.min(total, maxFitting, proportional))
  }

  const segment = remaining / count
  const margin = Math.min(10, Math.floor(segment / 4))
  return Array.from({ length: count }, (_, index) => {
    const span = Math.max(1, Math.floor(segment - 2 * margin))
    const offset = margin + Math.floor(random() * span)
    return Math.min(shiftEnd - 1, Math.floor(fromMinutes + index * segment + offset))
  })
}

/** The shape every screen and rule uses for one dispatched check. */
export function smsEventFromRow(row) {
  return {
    eventId: row.event_id,
    employeeId: row.employee_id,
    verificationNumber: row.verification_number,
    dispatchedAt: row.dispatched_at ? new Date(row.dispatched_at).toISOString() : null,
    deliveryStatus: row.delivery_status,
    respondedAt: row.responded_at ? new Date(row.responded_at).toISOString() : null,
    faceVerificationStatus: row.face_verification_status,
    livenessStatus: row.liveness_status,
    gpsVerificationStatus: row.gps_verification_status,
    latitude: row.latitude ?? null,
    longitude: row.longitude ?? null,
    distanceFromShop: row.distance_from_shop,
    gpsAccuracy: row.gps_accuracy,
    result: row.result,
  }
}
