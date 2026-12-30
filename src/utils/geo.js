/** Small GeoJSON and animation helpers for the MapLibre map. */

const EARTH_M_PER_DEG_LAT = 111320

/**
 * A GeoJSON circle (e.g. a GPS accuracy ring) around [lat, lng], `metres` wide.
 * @returns {{ type: 'Feature', geometry: { type: 'Polygon', coordinates: number[][][] }, properties: object }}
 */
export function circlePolygon(lat, lng, metres, steps = 32, properties = {}) {
  const dLat = metres / EARTH_M_PER_DEG_LAT
  const dLng = metres / (EARTH_M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180))
  const ring = []
  for (let i = 0; i <= steps; i += 1) {
    const a = (i / steps) * Math.PI * 2
    ring.push([lng + Math.cos(a) * dLng, lat + Math.sin(a) * dLat])
  }
  ring[ring.length - 1] = [...ring[0]]
  return { type: 'Feature', geometry: { type: 'Polygon', coordinates: [ring] }, properties }
}

/** The position a fraction `t` (clamped to 0–1) of the way from one {lat,lng} to another. */
export function stepToward(from, to, t) {
  const k = Math.min(1, Math.max(0, t))
  if (k === 0) return { lat: from.lat, lng: from.lng }
  if (k === 1) return { lat: to.lat, lng: to.lng }
  return { lat: from.lat + (to.lat - from.lat) * k, lng: from.lng + (to.lng - from.lng) * k }
}
