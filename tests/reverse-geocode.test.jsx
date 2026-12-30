import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  mapNominatimReverse,
  mapPhotonReverse,
  nearbyDirectoryShops,
  parseReverseQuery,
  resolveReverseLookup,
} from '../supabase/functions/_shared/rules/reverseGeocode.js'

vi.mock('../src/services/backend/client', () => ({ api: vi.fn(), submit: vi.fn(), ApiFailure: class extends Error {}, supabase: { auth: { getSession: async () => ({ data: { session: null } }) } } }))
vi.mock('../src/services/backend/cache', () => ({ rows: () => [], refresh: async () => {}, cacheVersion: () => 1, useCacheVersion: () => 1, uses24HourClock: () => false, photoUrl: (p) => p ?? null }))

const AT = { lat: 5.6380, lon: -0.1018 } // Spintex Road, Accra
const feature = (props, lon, lat) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [lon, lat] }, properties: props })
const PHOTON = {
  features: [
    feature({ osm_key: 'highway', osm_value: 'primary', name: 'Spintex Road', city: 'Accra', district: 'Baatsona' }, -0.1017, 5.6381),
    feature({ osm_key: 'amenity', osm_value: 'bank', name: 'Ecobank Spintex', city: 'Accra', district: 'Baatsona', street: 'Spintex Road' }, -0.1010, 5.6383),
    feature({ osm_key: 'shop', osm_value: 'department_store', name: 'Melcom Spintex', city: 'Accra', district: 'Baatsona', street: 'Spintex Road', housenumber: '35', state: 'Greater Accra Region' }, -0.1015, 5.6382),
  ],
}

describe('reverse lookup rules', () => {
  it('checks coordinates, including swapped ones outside Ghana', () => {
    expect(parseReverseQuery('5.638', '-0.1018')).toEqual({ ok: true, latitude: 5.638, longitude: -0.1018 })
    expect(parseReverseQuery('', '-0.1').ok).toBe(false)
    expect(parseReverseQuery('abc', '1').ok).toBe(false)
    expect(parseReverseQuery('-0.1018', '5.638').message).toMatch(/swapped/)
  })

  it('prefers the nearby shop over roads and other places, and keeps its real details', () => {
    const { candidates, context } = mapPhotonReverse(PHOTON, AT.lat, AT.lon)
    expect(candidates.map((c) => c.name)).toEqual(['Melcom Spintex', 'Ecobank Spintex'])
    expect(candidates[0]).toMatchObject({ town: 'Accra', area: 'Baatsona', address: '35 Spintex Road', region: 'Greater Accra Region' })
    expect(candidates[0].distanceM).toBeGreaterThan(0)
    expect(context.town).toBe('Accra')
  })

  it('maps a Nominatim reverse result and leaves out roads', () => {
    const shop = mapNominatimReverse({ lat: '5.6382', lon: '-0.1015', name: 'Melcom Spintex', category: 'shop', type: 'department_store', address: { road: 'Spintex Road', suburb: 'Baatsona', city: 'Accra', state: 'Greater Accra Region' } }, AT.lat, AT.lon)
    expect(shop.candidates[0]).toMatchObject({ name: 'Melcom Spintex', town: 'Accra', area: 'Baatsona', address: 'Spintex Road' })
    const road = mapNominatimReverse({ lat: '5.6381', lon: '-0.1017', name: 'Spintex Road', category: 'highway', address: { city: 'Accra' } }, AT.lat, AT.lon)
    expect(road.candidates).toEqual([])
    expect(road.context.town).toBe('Accra')
  })

  it('uses Photon first, then Nominatim, and reports when neither is reachable', async () => {
    const ok = (json) => ({ ok: true, json: async () => json })
    const viaPhoton = await resolveReverseLookup({ latitude: AT.lat, longitude: AT.lon, fetchImpl: async () => ok(PHOTON) })
    expect(viaPhoton.status).toBe('ok')
    expect(viaPhoton.place).toMatchObject({ name: 'Melcom Spintex', town: 'Accra', area: 'Baatsona', address: '35 Spintex Road' })

    const urls = []
    const viaNominatim = await resolveReverseLookup({
      latitude: AT.lat, longitude: AT.lon,
      fetchImpl: async (url) => { urls.push(url); return url.includes('photon') ? { ok: false, status: 503 } : ok({ lat: '5.6382', lon: '-0.1015', name: 'Melcom Spintex', category: 'shop', address: { city: 'Accra' } }) },
    })
    expect(urls[0]).toContain('photon.komoot.io/reverse')
    expect(urls[1]).toContain('nominatim.openstreetmap.org/reverse')
    expect(viaNominatim.place.name).toBe('Melcom Spintex')

    const down = await resolveReverseLookup({ latitude: AT.lat, longitude: AT.lon, fetchImpl: async () => { throw new Error('offline') } })
    expect(down.status).toBe('error')
  })

  it('never invents a name: empty when OpenStreetMap has only a road', async () => {
    const roadOnly = { features: [PHOTON.features[0]] }
    const r = await resolveReverseLookup({ latitude: AT.lat, longitude: AT.lon, fetchImpl: async () => ({ ok: true, json: async () => roadOnly }) })
    expect(r.status).toBe('ok')
    expect(r.place.name).toBe('')
    expect(r.place.town).toBe('Accra')
  })

  it('lists shops already in the directory within 100 m, nearest first', () => {
    const near = nearbyDirectoryShops([
      { shop_id: 'A', shop_name: 'Melcom Spintex', latitude: 5.6382, longitude: -0.1015 },
      { shop_id: 'B', shop_name: 'Far shop', latitude: 5.6500, longitude: -0.1018 },
      { shop_id: 'C', shop_name: 'No GPS', latitude: null, longitude: null },
    ], AT.lat, AT.lon)
    expect(near.map((s) => s.shopId)).toEqual(['A'])
  })
})

describe('HR route and form', () => {
  it('serves GET /hr/geocode/reverse with nearby directory shops, rate limit and the provider switch', () => {
    const src = readFileSync('supabase/functions/api/hr.ts', 'utf8')
    const route = src.slice(src.indexOf("hrRoutes.get('/geocode/reverse'"), src.indexOf("hrRoutes.get('/geocode', async"))
    expect(route).toContain('parseReverseQuery')
    expect(route).toContain("eq('status', 'active')")
    expect(route).toContain('rateLimit(')
    expect(route).toContain("locationProvider ?? 'none'")
    expect(route).toContain('resolveReverseLookup')
  })

  it('shows what was found, other places nearby, and a duplicate warning', async () => {
    const { PlaceFound } = await import('../src/components/sales-monitoring/ShopsPanel')
    const html = renderToStaticMarkup(createElement(PlaceFound, {
      onPick: () => {},
      lookup: {
        status: 'ok',
        place: { name: 'Melcom Spintex', town: 'Accra', area: 'Baatsona', address: '35 Spintex Road', distanceM: 14, provider: 'OpenStreetMap (Photon)' },
        candidates: [{ name: 'Melcom Spintex', distanceM: 14 }, { name: 'Ecobank Spintex', distanceM: 60 }],
        existingShops: [{ shopId: 'A', shopName: 'Melcom Spintex', distanceM: 12 }],
      },
    }))
    expect(html).toContain('Found at these coordinates:')
    expect(html).toContain('Shop Name, City / Town, Area, Address')
    expect(html).toContain('Ecobank Spintex · 60 m')
    expect(html).toContain('Already in your shops: Melcom Spintex (12 m away)')
    const none = renderToStaticMarkup(createElement(PlaceFound, { onPick: () => {}, lookup: { status: 'no-results', candidates: [] } }))
    expect(none).toContain('Type the shop details yourself')
  })

  it('the add-shop form looks up the coordinates as soon as HR enters them', () => {
    const src = readFileSync('src/components/sales-monitoring/ShopsPanel.jsx', 'utf8')
    expect(src).toContain('onPoint={setPoint}')
    expect(src).toContain('reverseGeocode(point.latitude, point.longitude)')
    const picker = readFileSync('src/components/shops/ShopLocationPicker.jsx', 'utf8')
    expect(picker.match(/onPoint\?\.\(/g)?.length).toBe(3)
  })
})
