import { createContext, useContext } from 'react'

// OpenFreeMap: production use allowed, no API key. Liberty shows shop and
// market names at street zoom, which is what HR looks for.
export const MAP_STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty'

export const MapCtx = createContext(null)

/** The MapLibre pieces for children: { map, maplibre, loaded }. */
export function useMap() {
  return useContext(MapCtx)
}

/**
 * Normalise `import('maplibre-gl')` across pure-ESM builds (maplibre-gl v6+,
 * which exports `Map`, `Marker`, `Popup` as named exports with no `default`)
 * and CJS/stubbed modules that wrap the namespace under `default`.
 */
export function resolveMapLibre(mod) {
  return mod?.default ?? mod
}

const NUMERIC_COMPARATORS = new Set(['<', '<=', '>', '>='])

/**
 * OpenFreeMap's `liberty` style compares nullable feature properties such as
 * `["<=", ["get", "ref_length"], 6]` directly in layer filters, which causes
 * MapLibre's worker to log `Expected value to be of type number, but found null`
 * on roads/POIs without that tag. Short-circuit non-numeric values cleanly.
 */
export function guardNullNumericComparisons(expr) {
  if (!Array.isArray(expr)) return expr
  const [op, left, right, ...rest] = expr
  if (NUMERIC_COMPARATORS.has(op) && rest.length === 0) {
    if (Array.isArray(left) && left[0] === 'get' && typeof right === 'number') {
      return ['all', ['==', ['typeof', left], 'number'], [op, ['to-number', left], right]]
    }
    if (typeof left === 'number' && Array.isArray(right) && right[0] === 'get') {
      return ['all', ['==', ['typeof', right], 'number'], [op, left, ['to-number', right]]]
    }
  }
  return expr.map(guardNullNumericComparisons)
}

export function sanitizeMapStyle(style) {
  if (!style || typeof style !== 'object' || !Array.isArray(style.layers)) return style
  return {
    ...style,
    layers: style.layers.map((layer) => (
      layer.filter ? { ...layer, filter: guardNullNumericComparisons(layer.filter) } : layer
    )),
  }
}

const styleCache = new Map()

/**
 * Fetch and sanitise a remote style JSON once per session, cloning per map
 * instance. Falls back to the raw URL if offline so MapView's error handler
 * behaves identically.
 */
export async function loadMapStyle(styleUrl) {
  if (typeof styleUrl !== 'string' || !/^https?:\/\//i.test(styleUrl)) return styleUrl
  let pending = styleCache.get(styleUrl)
  if (!pending) {
    pending = fetch(styleUrl)
      .then((res) => {
        if (!res.ok) throw new Error(`Style HTTP ${res.status}`)
        return res.json()
      })
      .then(sanitizeMapStyle)
      .catch((err) => {
        styleCache.delete(styleUrl)
        throw err
      })
    styleCache.set(styleUrl, pending)
  }
  try {
    const clean = await pending
    return typeof structuredClone === 'function' ? structuredClone(clean) : JSON.parse(JSON.stringify(clean))
  } catch {
    return styleUrl
  }
}
