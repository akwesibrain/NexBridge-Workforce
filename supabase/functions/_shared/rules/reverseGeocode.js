/**
 * Reverse lookup: coordinates → the named place there (shop, mall, market…)
 * and its town, area and address, for HR adding a shop.
 *
 * Only what OpenStreetMap returns is used; nothing is guessed. A field the
 * provider does not give stays empty. HR always sees and confirms the result.
 *
 * Providers, in order (same as the forward lookup):
 *   1. Komoot Photon reverse (nearby features within REVERSE_RADIUS_M)
 *   2. OpenStreetMap Nominatim reverse (one best feature)
 */
import { GEOCODE_USER_AGENT } from './branchVerification.js'

export const PHOTON_REVERSE_URL = 'https://photon.komoot.io/reverse'
export const NOMINATIM_REVERSE_URL = 'https://nominatim.openstreetmap.org/reverse'
export const REVERSE_RADIUS_M = 150
export const REVERSE_TIMEOUT_MS = 10000
/** Ghana, with a small margin (south, west, north, east). */
const GHANA = { s: 4.4, w: -3.4, n: 11.3, e: 1.4 }

/** Kinds of place that are most likely the shop HR means, best first. */
const PLACE_RANK = { shop: 0, amenity: 1, building: 2, tourism: 3, office: 3, leisure: 4, landuse: 5 }

const clean = (v, max = 160) => String(v ?? '').trim().replace(/\s+/g, ' ').slice(0, max)

export function distanceM(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180
  const dLat = (lat2 - lat1) * r
  const dLon = (lon2 - lon1) * r
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2
  return 2 * 6371000 * Math.asin(Math.sqrt(h))
}

/** @returns {{ ok: true, latitude: number, longitude: number } | { ok: false, message: string }} */
export function parseReverseQuery(lat, lon) {
  if (lat === '' || lat == null || lon === '' || lon == null) return { ok: false, message: 'Enter both latitude and longitude.' }
  const latitude = Number(lat)
  const longitude = Number(lon)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return { ok: false, message: 'Coordinates must be numbers.' }
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return { ok: false, message: 'Coordinates are out of range.' }
  if (latitude < GHANA.s || latitude > GHANA.n || longitude < GHANA.w || longitude > GHANA.e) {
    return { ok: false, message: 'These coordinates are outside Ghana. Check that latitude and longitude are not swapped.' }
  }
  return { ok: true, latitude, longitude }
}

function streetLine(parts) {
  const street = [parts.housenumber, parts.street].map((v) => clean(v)).filter(Boolean).join(' ')
  return street
}

/** One Photon feature → a place, with its distance from the query point. */
function photonPlace(f, latitude, longitude) {
  const c = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : null
  const lon = c ? Number(c[0]) : NaN
  const lat = c ? Number(c[1]) : NaN
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
  const p = f?.properties && typeof f.properties === 'object' ? f.properties : {}
  const town = clean(p.city || p.town || p.village || p.county)
  const area = clean(p.district || p.locality || p.suburb)
  return {
    name: clean(p.name),
    town,
    area: area && area.toLowerCase() !== town.toLowerCase() ? area : '',
    address: streetLine(p),
    region: clean(p.state),
    kind: [p.osm_key, p.osm_value].filter(Boolean).join(' · '),
    osmKey: clean(p.osm_key, 40),
    latitude: lat,
    longitude: lon,
    distanceM: Math.round(distanceM(latitude, longitude, lat, lon)),
    provider: 'OpenStreetMap (Photon)',
  }
}

/** Photon reverse response → named places nearby, best first. */
export function mapPhotonReverse(data, latitude, longitude) {
  const features = Array.isArray(data?.features) ? data.features : []
  const places = features.map((f) => photonPlace(f, latitude, longitude)).filter(Boolean)
  const named = places.filter((p) => p.name && p.osmKey !== 'highway' && p.osmKey !== 'place')
  named.sort((a, b) => (PLACE_RANK[a.osmKey] ?? 9) - (PLACE_RANK[b.osmKey] ?? 9) || a.distanceM - b.distanceM)
  const seen = new Set()
  const unique = named.filter((p) => { const k = p.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
  // Town / area / street from whichever feature has them, nearest first.
  const byDistance = [...places].sort((a, b) => a.distanceM - b.distanceM)
  const context = {
    town: byDistance.find((p) => p.town)?.town ?? '',
    area: byDistance.find((p) => p.area)?.area ?? '',
    address: byDistance.find((p) => p.address)?.address ?? '',
    region: byDistance.find((p) => p.region)?.region ?? '',
  }
  return { candidates: unique.slice(0, 5), context }
}

/** Nominatim reverse (jsonv2, addressdetails) → one place. */
export function mapNominatimReverse(data, latitude, longitude) {
  if (!data || typeof data !== 'object' || data.error) return { candidates: [], context: { town: '', area: '', address: '', region: '' } }
  const a = data.address && typeof data.address === 'object' ? data.address : {}
  const lat = Number(data.lat)
  const lon = Number(data.lon)
  const town = clean(a.city || a.town || a.village || a.municipality || a.county)
  const areaRaw = clean(a.suburb || a.neighbourhood || a.quarter || a.city_district)
  const context = {
    town,
    area: areaRaw && areaRaw.toLowerCase() !== town.toLowerCase() ? areaRaw : '',
    address: streetLine({ housenumber: a.house_number, street: a.road }),
    region: clean(a.state || a.region),
  }
  const name = clean(data.name || a.shop || a.amenity || a.mall || a.building)
  const candidates = name && Number.isFinite(lat) && Number.isFinite(lon) && data.category !== 'highway'
    ? [{
        name,
        ...context,
        kind: [data.category, data.type].filter(Boolean).join(' · '),
        osmKey: clean(data.category, 40),
        latitude: lat,
        longitude: lon,
        distanceM: Math.round(distanceM(latitude, longitude, lat, lon)),
        provider: 'OpenStreetMap (Nominatim)',
      }]
    : []
  return { candidates, context }
}

/**
 * The best place at these coordinates, plus other named places nearby.
 * `place` fields that the provider did not return are empty strings.
 * @returns {Promise<{ status: 'ok'|'no-results'|'error', place?: object, candidates: object[], message?: string }>}
 */
export async function resolveReverseLookup({ latitude, longitude, fetchImpl = fetch } = {}) {
  const headers = { Accept: 'application/json', 'Accept-Language': 'en', 'User-Agent': GEOCODE_USER_AGENT }
  let result = null
  let reachable = false
  try {
    const url = `${PHOTON_REVERSE_URL}?lat=${latitude}&lon=${longitude}&limit=12&radius=${REVERSE_RADIUS_M / 1000}&lang=en`
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(REVERSE_TIMEOUT_MS) })
    if (!res.ok) throw new Error(`Photon HTTP ${res.status}`)
    reachable = true
    result = mapPhotonReverse(await res.json(), latitude, longitude)
  } catch (err) {
    console.warn('photon reverse fallback triggered', err?.message ?? err)
  }
  if (!result || (!result.candidates.length && !result.context.town)) {
    try {
      const url = `${NOMINATIM_REVERSE_URL}?format=jsonv2&lat=${latitude}&lon=${longitude}&zoom=18&addressdetails=1&namedetails=1`
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(REVERSE_TIMEOUT_MS) })
      if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`)
      reachable = true
      const nom = mapNominatimReverse(await res.json(), latitude, longitude)
      if (!result || nom.candidates.length || nom.context.town) result = nom
    } catch (err) {
      console.warn('nominatim reverse failed', err?.message ?? err)
    }
  }
  if (!reachable) {
    return { status: 'error', candidates: [], message: 'The location service could not be reached. Type the shop details yourself.' }
  }
  const { candidates, context } = result
  const best = candidates[0] ?? null
  const place = {
    name: best?.name ?? '',
    town: best?.town || context.town,
    area: best?.area || context.area,
    address: best?.address || context.address,
    region: best?.region || context.region,
    kind: best?.kind ?? '',
    distanceM: best?.distanceM ?? null,
    provider: best?.provider ?? 'OpenStreetMap',
  }
  const found = place.name || place.town || place.area || place.address
  return { status: found ? 'ok' : 'no-results', place: found ? place : undefined, candidates, latitude, longitude }
}

/** Existing shops near the coordinates (rows from public.shops), nearest first, within `withinM`. */
export function nearbyDirectoryShops(rows, latitude, longitude, withinM = 100) {
  return (Array.isArray(rows) ? rows : [])
    .map((s) => {
      const lat = Number(s.latitude)
      const lon = Number(s.longitude)
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null
      return { shopId: s.shop_id, shopName: s.shop_name, town: s.town ?? '', area: s.area ?? '', distanceM: Math.round(distanceM(latitude, longitude, lat, lon)) }
    })
    .filter((s) => s && s.distanceM <= withinM)
    .sort((a, b) => a.distanceM - b.distanceM)
    .slice(0, 3)
}
