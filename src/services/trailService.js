/**
 * One person's day on the map: fetches the trail from the server and shapes
 * it for MapLibre (the line, the signal-gap dashes) and for playback (where
 * the person was at any moment). Coordinates come only from the server's
 * screened points — nothing is invented.
 */

import { LIVE_STALE_MINUTES, bearingDegrees } from '../../supabase/functions/_shared/rules/tracking.js'
import { api } from './backend/client'

/** @returns {Promise<{ status: string, points: object[], stays: object[], stops: object[], summary: object|null, session: object|null, retentionDays: number }>} */
export function fetchTrail(companyId, staffId, date) {
  return api(`/hr/tracking/trail?${new URLSearchParams({ companyId, staffId, date })}`)
}

/** @returns {Promise<{ date: string, asOf: string, trails: Record<string, object> }>} */
export function fetchFleetTrails(companyId, date) {
  const params = new URLSearchParams({ companyId })
  if (date) params.set('date', date)
  return api(`/hr/tracking/fleet-trails?${params}`)
}

/** Where the trail shows the person at `atMs`, interpolated between points. */
export function positionAtTime(points, atMs) {
  if (!points.length) return null
  let before = points[0]
  let beforeMs = Date.parse(before.at)
  if (atMs <= beforeMs) return { latitude: before.latitude, longitude: before.longitude }
  for (const p of points) {
    const ms = Date.parse(p.at)
    if (ms >= atMs) {
      const span = ms - beforeMs
      const t = span > 0 ? (atMs - beforeMs) / span : 1
      return {
        latitude: before.latitude + (p.latitude - before.latitude) * t,
        longitude: before.longitude + (p.longitude - before.longitude) * t,
      }
    }
    before = p
    beforeMs = ms
  }
  return { latitude: before.latitude, longitude: before.longitude }
}

/**
 * The trail as GeoJSON: one line through every point (drawn with a time
 * gradient), plus a feature per silence longer than LIVE_STALE_MINUTES
 * (drawn dashed, labelled with the silent minutes).
 */
export function trailGeoJson(points) {
  const coords = points.map((p) => [p.longitude, p.latitude])
  const gapFeatures = []
  for (let i = 1; i < points.length; i += 1) {
    const silentMs = Date.parse(points[i].at) - Date.parse(points[i - 1].at)
    if (silentMs > LIVE_STALE_MINUTES * 60000) {
      gapFeatures.push({
        type: 'Feature',
        geometry: { type: 'LineString', coordinates: [coords[i - 1], coords[i]] },
        properties: { minutes: Math.round(silentMs / 60000) },
      })
    }
  }
  return {
    line: { type: 'Feature', geometry: { type: 'LineString', coordinates: coords }, properties: {} },
    gaps: { type: 'FeatureCollection', features: gapFeatures },
  }
}

/**
 * Whether `useTrail` should schedule another 30 s refetch, and whether the
 * shown route is stale after a transient refetch failure on a live day.
 */
export function trailPollPlan({ lastGood, failed }) {
  const live = lastGood?.status === 'live'
  return { poll: Boolean(live), stale: Boolean(live && failed) }
}

const FLEET_COLORS = {
  supervisor: '#15803d',
  'sales-rep': '#dc2626',
  merchandiser: '#111827',
}

/**
 * Multi-employee live movement GeoJSON (`lines` + `waypoints`) for Supervisors,
 * Sales Reps, and Merchandisers on the Live Tracker map.
 */
export function fleetTrailsGeoJson(trailsByStaff = {}, showCategories = {}, { selectedId = null, excludeStaffId = null } = {}) {
  const lineFeatures = []
  const pointFeatures = []

  for (const [staffId, trail] of Object.entries(trailsByStaff ?? {})) {
    if (!trail || staffId === excludeStaffId) continue
    const cat = trail.category
    if (showCategories && showCategories[cat] === false) continue
    const pts = Array.isArray(trail.points) ? trail.points : []
    if (pts.length < 2) continue

    const color = FLEET_COLORS[cat] ?? '#1864cc'
    const coords = pts.map((p) => [Number(p.longitude), Number(p.latitude)])
    lineFeatures.push({
      type: 'Feature',
      geometry: { type: 'LineString', coordinates: coords },
      properties: {
        staffId,
        fullName: trail.fullName ?? staffId,
        category: cat,
        color,
        moving: Boolean(trail.moving),
        selected: staffId === selectedId,
      },
    })

    // Origin dot + intermediate movement waypoints so HR sees route progression clearly
    pointFeatures.push({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: coords[0] },
      properties: { staffId, color, kind: 'start', bearing: 0 },
    })
    const stride = Math.max(1, Math.floor(pts.length / 6))
    for (let i = stride; i < pts.length - 1; i += stride) {
      const deg = bearingDegrees(pts[i - 1], pts[i]) ?? 0
      pointFeatures.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: coords[i] },
        properties: { staffId, color, kind: 'crumb', bearing: deg },
      })
    }
  }

  return {
    lines: { type: 'FeatureCollection', features: lineFeatures },
    waypoints: { type: 'FeatureCollection', features: pointFeatures },
  }
}
