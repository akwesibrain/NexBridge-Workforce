/**
 * Shop location lookup, for HR to confirm on a map. The server calls the
 * provider. Results always come from it, and nothing is saved until HR confirms.
 */

import { api } from './backend/client'
import { monitoringSettings } from './settingsService'

const PROVIDERS = {
  none: { label: 'Off — not configured' },
  nominatim: { label: 'OpenStreetMap (Nominatim)' },
}

/**
 * Whether the place-lookup service (search by name) is configured. The maps
 * themselves are always on — they load their own tiles (MapView).
 */
export function locationServiceStatus() {
  const provider = monitoringSettings().locationProvider ?? 'none'
  const meta = PROVIDERS[provider] ?? PROVIDERS.none
  return { provider, configured: provider !== 'none', label: meta.label }
}

/**
 * Free-text place search for the Live Tracker ("Makola Market", "Accra
 * Mall"…). Goes through the server, which caches and rate-limits.
 * @returns {Promise<{ status: string, results: object[], message?: string, query?: string }>}
 */
export async function searchMapPlace(text) {
  if (!locationServiceStatus().configured) {
    return { status: 'not-configured', results: [], message: 'Place search is switched off in Settings.' }
  }
  const q = String(text ?? '').trim()
  if (q.length < 3) return { status: 'invalid', results: [], message: 'Type at least 3 letters.' }
  try {
    return await api(`/hr/geocode?${new URLSearchParams({ q })}`)
  } catch {
    return { status: 'error', results: [], query: q, message: 'The map service could not be reached. Check the internet connection.' }
  }
}

/** @returns {Promise<{ status: string, results: object[], message?: string, query?: string }>} */
export async function searchPlaces({ shopName, area, town, address }) {
  const query = new URLSearchParams({ shopName: shopName ?? '', area: area ?? '', town: town ?? '', address: address ?? '' })
  try {
    return await api(`/hr/geocode?${query}`)
  } catch {
    return { status: 'error', results: [], message: 'The location service could not be reached. Check the connection, or set the location on the map.' }
  }
}

/**
 * Coordinates → the named place there (shop, mall, market…) with its town,
 * area and address, plus shops already in the directory within 100 m.
 * Only what OpenStreetMap returns; empty fields mean it had nothing.
 * @returns {Promise<{ status: string, place?: { name, town, area, address, region, kind, distanceM, provider }, candidates: object[], existingShops?: object[], message?: string }>}
 */
export async function reverseGeocode(latitude, longitude) {
  try {
    return await api(`/hr/geocode/reverse?${new URLSearchParams({ lat: String(latitude), lon: String(longitude) })}`)
  } catch {
    return { status: 'error', candidates: [], message: 'The location service could not be reached. Type the shop details yourself.' }
  }
}
