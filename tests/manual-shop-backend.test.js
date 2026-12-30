import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildGeocodeQuery,
  evaluateBranchLocation,
  findMatchingExistingShop,
  findNearbyCompanyBranches,
  findSameChainVerifiedBranch,
  GEOCODE_USER_AGENT,
  GHANA_PHOTON_BBOX,
  makeBranchPass,
  NOMINATIM_URL,
  parseManualBranchInput,
  PHOTON_URL,
  resolveGeocodeLookup,
  validateHrManualShop,
  verifyBranchPass,
} from '../supabase/functions/_shared/rules/branchVerification.js'
import { distanceMeters } from '../supabase/functions/_shared/rules/monitoring.js'

const ROOT = resolve(import.meta.dirname, '..')
const readRepoFile = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')

function pointEastMeters(lat, lng, metres) {
  const degPerMetre = 1 / (111320 * Math.cos((lat * Math.PI) / 180))
  return {
    latitude: lat,
    longitude: lng + metres * degPerMetre,
  }
}

describe('parseManualBranchInput', () => {
  it('accepts valid shopName + town with optional area & address and normalizes whitespace', () => {
    const parsed = parseManualBranchInput({
      shopName: '  Sunrise   Mini   Mart ',
      town: '  Tema  ',
      area: '  Community   11 ',
      address: '  Hospital Road ',
    })
    expect(parsed).toEqual({
      value: {
        shopName: 'Sunrise Mini Mart',
        town: 'Tema',
        area: 'Community 11',
        address: 'Hospital Road',
      },
    })

    const minimal = parseManualBranchInput({
      shopName: 'Kofi Stores',
      town: 'Kasoa',
    })
    expect(minimal).toEqual({
      value: {
        shopName: 'Kofi Stores',
        town: 'Kasoa',
        area: '',
        address: '',
      },
    })
  })

  it('truncates long fields at 120 characters and rejects short or malformed inputs', () => {
    const longText = 'A'.repeat(180)
    const capped = parseManualBranchInput({
      shopName: longText,
      town: longText,
      area: longText,
      address: longText,
    })
    expect(capped.value.shopName).toHaveLength(120)
    expect(capped.value.town).toHaveLength(120)
    expect(capped.value.area).toHaveLength(120)
    expect(capped.value.address).toHaveLength(120)

    expect(parseManualBranchInput(null).error).toBeTruthy()
    expect(parseManualBranchInput([]).error).toBeTruthy()
    expect(parseManualBranchInput({ shopName: 'A', town: 'Accra' }).error).toMatch(/shop|outlet/i)
    expect(parseManualBranchInput({ shopName: 'Sunrise Mart', town: 'T' }).error).toMatch(/city|town/i)
  })
})

describe('evaluateBranchLocation with allowUnmappedCapture & anti-bypass duplicate matching', () => {
  const UNMAPPED_MANUAL_SHOP = {
    shop_id: 'shop-rtl-manual-1a2b3c4d5e',
    company_id: 'retail',
    shop_name: 'New Horizon Supermarket',
    town: 'Tema',
    area: 'Community 25',
    latitude: null,
    longitude: null,
    geofence_radius: 150,
  }

  const MAPPED_MELCOM_OSM = {
    shop_id: 'shop-rtl-osm-n123456',
    company_id: 'retail',
    shop_name: 'Melcom Spintex',
    town: '',
    area: '',
    address: 'Spintex Road',
    latitude: 5.6351,
    longitude: -0.1148,
    geofence_radius: 150,
    status: 'active',
  }

  const MAPPED_CHINA_MALL = {
    shop_id: 'shop-rtl-china-mall-ashaiman',
    company_id: 'retail',
    shop_name: 'China Mall',
    town: 'Ashaiman',
    area: 'Ashaiman Main Station',
    latitude: 5.68486,
    longitude: -0.02419,
    geofence_radius: 150,
    status: 'active',
  }

  it('keeps default allowUnmappedCapture=false behavior returning branch-unmapped', () => {
    const res = evaluateBranchLocation({
      position: { latitude: 5.7123, longitude: 0.0145, accuracy: 9 },
      shop: UNMAPPED_MANUAL_SHOP,
    })
    expect(res.ok).toBe(false)
    expect(res.verified).toBe(false)
    expect(res.code).toBe('branch-unmapped')
  })

  it('captures live GPS on unmapped shops when allowUnmappedCapture=true and issues a valid 5-min branchPass', async () => {
    const res = evaluateBranchLocation({
      position: { latitude: 5.7123, longitude: 0.0145, accuracy: 9.4 },
      shop: UNMAPPED_MANUAL_SHOP,
      monitoringSettings: { defaultGeofenceRadius: 150 },
      allowUnmappedCapture: true,
    })

    expect(res).toEqual({
      ok: true,
      verified: true,
      code: 'verified-unmapped-captured',
      locationCapturedForHr: true,
      shopId: 'shop-rtl-manual-1a2b3c4d5e',
      shopName: 'New Horizon Supermarket',
      town: 'Tema',
      area: 'Community 25',
      distanceM: 0,
      permittedRadiusM: 150,
      accuracyM: 9,
      message:
        'Location recorded at New Horizon Supermarket (new/unmapped shop — your live GPS was sent to HR to confirm this branch pin).',
    })

    const secret = 'test-hmac-secret-manual-shop'
    const nowMs = Date.parse('2026-11-16T11:30:00Z')
    const { branchPass } = await makeBranchPass(
      {
        staffId: 'RTL-0021',
        shopId: res.shopId,
        distanceM: res.distanceM,
        permittedRadiusM: res.permittedRadiusM,
        nowMs,
      },
      secret,
    )
    const verified = await verifyBranchPass(
      branchPass,
      { staffId: 'RTL-0021', shopId: res.shopId, nowMs: nowMs + 60_000 },
      secret,
    )
    expect(verified.valid).toBe(true)
    expect(verified.distanceM).toBe(0)
  })

  it('still rejects with gps-unavailable when phone GPS is missing on an unmapped shop', () => {
    const res = evaluateBranchLocation({
      position: { latitude: null, longitude: null },
      shop: UNMAPPED_MANUAL_SHOP,
      allowUnmappedCapture: true,
    })
    expect(res.ok).toBe(false)
    expect(res.verified).toBe(false)
    expect(res.code).toBe('gps-unavailable')
  })

  it('prevents geofence bypass when an employee types an existing mapped shop manually (including blank-town OSM shops)', () => {
    const directory = [MAPPED_MELCOM_OSM, MAPPED_CHINA_MALL]

    // 1. Typing "Melcom Spintex" manually with town="Accra", area="Spintex" MUST match the OSM mapped shop!
    const matchedOsm = findMatchingExistingShop(directory, {
      shopName: '  melcom   spintex ',
      town: 'Accra',
      area: 'Spintex',
    })
    expect(matchedOsm?.shop_id).toBe('shop-rtl-osm-n123456')

    // Evaluating 900m away from Melcom Spintex MUST reject with outside-branch-radius even with allowUnmappedCapture=true!
    const farPos = pointEastMeters(MAPPED_MELCOM_OSM.latitude, MAPPED_MELCOM_OSM.longitude, 900)
    expect(
      distanceMeters(farPos.latitude, farPos.longitude, MAPPED_MELCOM_OSM.latitude, MAPPED_MELCOM_OSM.longitude),
    ).toBeGreaterThan(850)

    const rejected = evaluateBranchLocation({
      position: { ...farPos, accuracy: 10 },
      shop: matchedOsm,
      monitoringSettings: { defaultGeofenceRadius: 150 },
      allowUnmappedCapture: true,
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.verified).toBe(false)
    expect(rejected.code).toBe('outside-branch-radius')

    // Evaluating 45m from Melcom Spintex passes cleanly
    const nearPos = pointEastMeters(MAPPED_MELCOM_OSM.latitude, MAPPED_MELCOM_OSM.longitude, 45)
    const passed = evaluateBranchLocation({
      position: { ...nearPos, accuracy: 8 },
      shop: matchedOsm,
      monitoringSettings: { defaultGeofenceRadius: 150 },
      allowUnmappedCapture: true,
    })
    expect(passed.ok).toBe(true)
    expect(passed.code).toBe('verified')

    // 2. Typing "China Mall" in "Ashaiman" with blank area matches existing mapped China Mall Ashaiman
    const matchedAshaiman = findMatchingExistingShop(directory, {
      shopName: 'China Mall',
      town: 'Ashaiman',
      area: '',
    })
    expect(matchedAshaiman?.shop_id).toBe('shop-rtl-china-mall-ashaiman')

    // 3. Typing a genuinely new branch in another city ("China Mall" in "Kumasi") does NOT match Ashaiman
    const kumasiNew = findMatchingExistingShop(directory, {
      shopName: 'China Mall',
      town: 'Kumasi',
      area: 'Santasi',
    })
    expect(kumasiNew).toBeNull()
  })
})

describe('/hr/geocode query builder & resilient provider fallback chain', () => {
  it('allows structured shop lookup whenever shopName >= 2 chars even when town and area are blank', () => {
    const osmShop = buildGeocodeQuery({
      shopName: 'Melcom Spintex',
      town: '',
      area: '',
      address: '',
    })
    expect(osmShop).toEqual({
      ok: true,
      query: 'Melcom Spintex, Ghana',
      key: 'melcom spintex, ghana',
      searchTerm: 'Melcom Spintex',
    })

    const structuredWithTown = buildGeocodeQuery({
      shopName: 'China Mall',
      address: '',
      area: 'Spintex Road',
      town: 'Accra',
    })
    expect(structuredWithTown.query).toBe('China Mall, Spintex Road, Accra, Ghana')

    expect(buildGeocodeQuery({ shopName: 'M', town: '', area: '' }).status).toBe('invalid')
    expect(buildGeocodeQuery({ q: 'ab' }).status).toBe('invalid')
    expect(buildGeocodeQuery({ q: 'Accra Mall' })).toEqual({
      ok: true,
      query: 'Accra Mall, Ghana',
      key: 'accra mall, ghana',
      searchTerm: 'Accra Mall',
    })
  })

  it('uses Komoot Photon first with proper User-Agent and Ghana bbox, and ignores non-fatal cache write errors', async () => {
    const calls = []
    const fetchMock = async (url, init) => {
      calls.push({ url, headers: init?.headers })
      return {
        ok: true,
        status: 200,
        json: async () => ({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              geometry: { type: 'Point', coordinates: [-0.15234, 5.62245] },
              properties: {
                osm_id: 998877,
                osm_type: 'W',
                name: 'Accra Mall',
                street: 'Tetteh Quarshie Interchange',
                city: 'Accra',
                state: 'Greater Accra Region',
                osm_key: 'shop',
                osm_value: 'mall',
              },
            },
          ],
        }),
      }
    }

    const res = await resolveGeocodeLookup({
      query: 'Accra Mall, Ghana',
      searchTerm: 'Accra Mall',
      fetchImpl: fetchMock,
      readCache: async () => null,
      writeCache: async () => {
        throw new Error('simulated geocode_cache write hiccup')
      },
    })

    expect(calls).toHaveLength(1)
    expect(calls[0].url).toContain(PHOTON_URL)
    expect(calls[0].url).toContain(`bbox=${GHANA_PHOTON_BBOX}`)
    expect(calls[0].headers['User-Agent']).toBe(GEOCODE_USER_AGENT)
    expect(res).toEqual({
      status: 'ok',
      query: 'Accra Mall, Ghana',
      results: [
        {
          id: 'photon-w998877',
          label: 'Accra Mall, Tetteh Quarshie Interchange, Accra, Greater Accra Region',
          latitude: 5.62245,
          longitude: -0.15234,
          kind: 'shop · mall',
          provider: 'OpenStreetMap (Photon)',
        },
      ],
    })
  })

  it('falls back to Nominatim when Photon errors or returns 0 results', async () => {
    const urls = []
    const fetchMock = async (url) => {
      urls.push(url)
      if (url.startsWith(PHOTON_URL)) {
        return { ok: false, status: 502, json: async () => ({}) }
      }
      return {
        ok: true,
        status: 200,
        json: async () => [
          {
            place_id: 443322,
            display_name: 'Palace Mall, Spintex Road, Accra, Ghana',
            lat: '5.6372',
            lon: '-0.1284',
            category: 'shop',
            type: 'mall',
          },
        ],
      }
    }

    let cachedPayload = null
    const res = await resolveGeocodeLookup({
      query: 'Palace Mall, Ghana',
      searchTerm: 'Palace Mall',
      fetchImpl: fetchMock,
      writeCache: async (key, results) => {
        cachedPayload = { key, results }
      },
    })

    expect(urls).toHaveLength(2)
    expect(urls[0]).toContain(PHOTON_URL)
    expect(urls[1]).toContain(NOMINATIM_URL)
    expect(res.status).toBe('ok')
    expect(res.results[0]).toMatchObject({
      id: '443322',
      latitude: 5.6372,
      longitude: -0.1284,
      provider: 'OpenStreetMap (Nominatim)',
    })
    expect(cachedPayload?.results).toHaveLength(1)
  })

  it('falls back to mapped rows in public.shops when both Photon and Nominatim error, and returns no-results when Photon answers empty + Nominatim 403s', async () => {
    const outageFetch = async () => ({ ok: false, status: 403, json: async () => ({}) })

    const fallbackOk = await resolveGeocodeLookup({
      query: 'Melcom Spintex, Ghana',
      searchTerm: 'Melcom Spintex',
      fetchImpl: outageFetch,
      searchFallbackShops: async () => [
        {
          shop_id: 'shop-rtl-osm-1',
          shop_name: 'Melcom Spintex',
          town: '',
          area: '',
          address: 'Spintex Road',
          latitude: 5.6351,
          longitude: -0.1148,
        },
        {
          shop_id: 'shop-ops-osm-1',
          shop_name: 'Melcom Spintex',
          town: '',
          area: '',
          address: 'Spintex Road',
          latitude: 5.6351,
          longitude: -0.1148,
        },
      ],
    })
    expect(fallbackOk.status).toBe('ok')
    // Deduplicates identical RTL + OPS coordinates
    expect(fallbackOk.results).toHaveLength(1)
    expect(fallbackOk.results[0]).toMatchObject({
      id: 'shop-rtl-osm-1',
      label: 'Melcom Spintex, Spintex Road',
      latitude: 5.6351,
      longitude: -0.1148,
      provider: 'Shop Directory',
    })

    // Photon returns 200 empty + Nominatim returns 403 -> status is 'no-results' (never false 'error'!)
    const emptyPhotonFetch = async (url) => {
      if (url.startsWith(PHOTON_URL)) {
        return { ok: true, status: 200, json: async () => ({ features: [] }) }
      }
      return { ok: false, status: 403, json: async () => ({}) }
    }
    const noMatch = await resolveGeocodeLookup({
      query: 'Completely Unknown Kiosk ZZZ, Ghana',
      searchTerm: 'Completely Unknown Kiosk ZZZ',
      fetchImpl: emptyPhotonFetch,
      searchFallbackShops: async () => [],
    })
    expect(noMatch.status).toBe('no-results')

    // Total outage + zero local matches -> status is 'error'
    const totalOutage = await resolveGeocodeLookup({
      query: 'Completely Unknown Kiosk ZZZ, Ghana',
      searchTerm: 'Completely Unknown Kiosk ZZZ',
      fetchImpl: outageFetch,
      searchFallbackShops: async () => [],
    })
    expect(totalOutage.status).toBe('error')
  })
})

describe('POST /hr/shops validation (validateHrManualShop)', () => {
  it('validates unmapped and mapped manual HR shop creation with default and custom geofence radii', () => {
    const unmapped = validateHrManualShop(
      {
        companyId: 'retail',
        shopName: '  West Hills   Outlet ',
        town: ' Weija ',
      },
      { defaultGeofenceRadius: 175 },
    )
    expect(unmapped).toEqual({
      value: {
        companyId: 'retail',
        shopName: 'West Hills Outlet',
        town: 'Weija',
        area: '',
        address: '',
        geofenceRadius: 175,
        latitude: null,
        longitude: null,
        locationSource: null,
        locationLabel: null,
      },
    })

    const mappedDefaultManual = validateHrManualShop({
      companyId: 'operations',
      shopName: 'Junction Mall',
      town: 'Nungua',
      area: 'Barrier',
      address: 'Beach Road',
      geofenceRadius: 250,
      latitude: '5.6012',
      longitude: '-0.0721',
    })
    expect(mappedDefaultManual).toEqual({
      value: {
        companyId: 'operations',
        shopName: 'Junction Mall',
        town: 'Nungua',
        area: 'Barrier',
        address: 'Beach Road',
        geofenceRadius: 250,
        latitude: 5.6012,
        longitude: -0.0721,
        locationSource: 'manual',
        locationLabel: null,
      },
    })
  })

  it('rejects invalid shopName, town, geofenceRadius (outside 25..2000), half-coordinates, out-of-range coords, and captured source', () => {
    expect(validateHrManualShop({ companyId: '', shopName: 'A', town: 'B' }).errors).toMatchObject({
      companyId: expect.any(String),
      shopName: expect.any(String),
      town: expect.any(String),
    })

    expect(
      validateHrManualShop({
        companyId: 'retail',
        shopName: 'Valid Shop',
        town: 'Accra',
        geofenceRadius: 10,
      }).errors.geofenceRadius,
    ).toBeTruthy()

    expect(
      validateHrManualShop({
        companyId: 'retail',
        shopName: 'Valid Shop',
        town: 'Accra',
        geofenceRadius: 2500,
      }).errors.geofenceRadius,
    ).toBeTruthy()

    expect(
      validateHrManualShop({
        companyId: 'retail',
        shopName: 'Valid Shop',
        town: 'Accra',
        latitude: 5.6,
      }).errors.latitude,
    ).toMatch(/both latitude and longitude/i)

    expect(
      validateHrManualShop({
        companyId: 'retail',
        shopName: 'Valid Shop',
        town: 'Accra',
        latitude: 95,
        longitude: -0.18,
      }).errors.latitude,
    ).toMatch(/-90 and 90/)

    expect(
      validateHrManualShop({
        companyId: 'retail',
        shopName: 'Valid Shop',
        town: 'Accra',
        latitude: 5.6,
        longitude: -0.18,
        locationSource: 'captured',
      }).errors.locationSource,
    ).toBeTruthy()
  })
})

describe('Backend routes & SQL migration invariants', () => {
  it('wires POST /hr/shops, /hr/geocode fallback, manualShop + unmapped capture across all verification routes, and idempotent SQL', () => {
    const hrSrc = readRepoFile('supabase/functions/api/hr.ts')
    const publicSrc = readRepoFile('supabase/functions/api/public.ts')
    const visitsSrc = readRepoFile('supabase/functions/api/trackingVisits.ts')
    const sqlSrc = readRepoFile('supabase/migrations/20261116112000_manual_shop_and_geocode_fixes.sql')

    expect(hrSrc).toContain("hrRoutes.post('/shops'")
    expect(hrSrc).toContain("hrRoutes.post('/shops/:shopId/assign'")
    expect(hrSrc).toContain('appendShopToEmployeesOps(')
    expect(hrSrc).toContain("action: 'Shop added'")
    expect(hrSrc).toContain('resolveGeocodeLookup(')

    expect(publicSrc).toContain('export async function resolveOrCreateManualShop(')
    expect(publicSrc).toContain('export async function linkShopToEmployeeListIfRoom(')
    expect(publicSrc).toContain('addedToAssignedShops,')
    expect(publicSrc).toContain('export async function upsertUnmappedShopProposal(')
    expect(publicSrc).toContain('allowUnmappedCapture: true')

    // GET /public/shops never leaks raw latitude or longitude
    const publicShopsBlock = publicSrc.slice(
      publicSrc.indexOf("publicRoutes.get('/public/shops'"),
      publicSrc.indexOf("publicRoutes.post('/employees/register'"),
    )
    expect(publicShopsBlock).not.toContain('latitude:')
    expect(publicShopsBlock).not.toContain('longitude:')

    expect(visitsSrc).toContain('resolveOrCreateManualShop(')
    expect(visitsSrc).toContain('upsertUnmappedShopProposal(')
    expect(visitsSrc).toContain('allowUnmappedCapture: true')

    // SQL migration is 100% idempotent
    expect(sqlSrc).toContain('drop constraint if exists shops_location_source_check;')
    expect(sqlSrc).toContain("check (location_source in ('geocoded', 'map-adjusted', 'manual', 'captured'))")
    expect(sqlSrc).toContain('create or replace function public.register_employee(')
    expect(sqlSrc).toContain('create or replace function public.apply_change(')
    expect(sqlSrc).toContain("'branch_location_verifications'")
  })

  it('auto-resolves multi-branch chains (China Mall Amasaman -> China Mall Spintex at 35 Spintex Rd) and disambiguates distant blank-town OSM branches', () => {
    const chinaMallAmasamanBlank = {
      shop_id: 'shop-ops-osm-n9602395868',
      company_id: 'operations',
      shop_name: 'China Mall',
      town: '',
      area: '',
      latitude: 5.71564,
      longitude: -0.307959,
      geofence_radius: 250,
      status: 'active',
    }
    const chinaMallSpintex = {
      shop_id: 'shop-ops-china-mall-spintex',
      company_id: 'operations',
      shop_name: 'China Mall Spintex',
      town: 'Accra',
      area: 'Spintex Road',
      address: '35 Spintex Road, Accra, Ghana',
      latitude: 5.63948,
      longitude: -0.1244,
      geofence_radius: 250,
      status: 'active',
    }
    const mejubSpintex = {
      shop_id: 'shop-ops-osm-n5088587323',
      company_id: 'operations',
      shop_name: 'Mejub',
      town: '',
      area: 'Spintex Road',
      latitude: 5.637477,
      longitude: -0.126065,
      geofence_radius: 150,
      status: 'active',
    }

    // Live GPS captured from OPS-0004 standing at China Mall Spintex (35 Spintex Road, Accra)
    const liveSpintexGps = {
      latitude: 5.63932007042123,
      longitude: -0.124646740709879,
      accuracy: 20,
    }

    // 1. Selecting Amasaman while standing at Spintex auto-switches to China Mall Spintex!
    const chainHit = findSameChainVerifiedBranch(
      [chinaMallAmasamanBlank, chinaMallSpintex, mejubSpintex],
      chinaMallAmasamanBlank,
      liveSpintexGps,
      { defaultGeofenceRadius: 150 },
    )
    expect(chainHit?.shop.shop_id).toBe('shop-ops-china-mall-spintex')
    expect(chainHit?.evaluation.ok).toBe(true)
    expect(chainHit?.evaluation.verified).toBe(true)
    expect(chainHit?.evaluation.distanceM).toBeLessThan(40)

    // 2. Manual entry for a brand-new branch 22 km away from blank-town Amasaman does NOT collide with Amasaman
    const manualKasoa = findMatchingExistingShop(
      [chinaMallAmasamanBlank],
      { shopName: 'China Mall', town: 'Accra', area: 'Spintex Road' },
      liveSpintexGps,
    )
    expect(manualKasoa).toBeNull()

    // 3. Nearby branches helper surfaces Mejub & China Mall Spintex within 600 m
    const nearby = findNearbyCompanyBranches(
      [chinaMallAmasamanBlank, chinaMallSpintex, mejubSpintex],
      liveSpintexGps,
      { excludeShopId: 'shop-ops-osm-n9602395868', maxDistanceM: 600, limit: 3 },
    )
    expect(nearby.map((n) => n.shopId)).toEqual([
      'shop-ops-china-mall-spintex',
      'shop-ops-osm-n5088587323',
    ])
  })

  it('evaluates tiered distance ranges (core 0-200m, indoor GPS accuracy cushion +100m, near-branch HR review 201-500m, and >500m rejection)', () => {
    const shop = {
      shop_id: 'shop-rtl-range-test',
      company_id: 'retail',
      shop_name: 'Spintex Mega Mart',
      town: 'Accra',
      area: 'Spintex',
      latitude: 5.63948,
      longitude: -0.1244,
      geofence_radius: 200,
    }
    const monitoring = {
      defaultGeofenceRadius: 200,
      nearBranchRadius: 500,
      gpsAccuracyCushion: 100,
    }

    // 1. Inside core range (120m <= 200m) -> in-range
    const corePos = pointEastMeters(shop.latitude, shop.longitude, 120)
    const inCore = evaluateBranchLocation({
      position: { ...corePos, accuracy: 15 },
      shop,
      monitoringSettings: monitoring,
      useRangeVerification: true,
    })
    expect(inCore.ok).toBe(true)
    expect(inCore.code).toBe('verified')
    expect(inCore.rangeTier).toBe('in-range')
    expect(inCore.flaggedForHrReview).toBe(false)

    // 2. Indoor GPS accuracy cushion (260m away with ±80m indoor drift <= 200m + 80m = 280m) -> in-range-cushion
    const cushionPos = pointEastMeters(shop.latitude, shop.longitude, 260)
    const cushioned = evaluateBranchLocation({
      position: { ...cushionPos, accuracy: 80 },
      shop,
      monitoringSettings: monitoring,
      useRangeVerification: true,
    })
    expect(cushioned.ok).toBe(true)
    expect(cushioned.code).toBe('verified')
    expect(cushioned.rangeTier).toBe('in-range-cushion')
    expect(cushioned.appliedCushionM).toBe(80)
    expect(cushioned.flaggedForHrReview).toBe(false)

    // 3. Near-branch review range (380m away with ±10m accuracy: > 210m core, <= 500m near max) -> verified-near-branch
    const nearPos = pointEastMeters(shop.latitude, shop.longitude, 380)
    const nearBranch = evaluateBranchLocation({
      position: { ...nearPos, accuracy: 10 },
      shop,
      monitoringSettings: monitoring,
      useRangeVerification: true,
    })
    expect(nearBranch.ok).toBe(true)
    expect(nearBranch.verified).toBe(true)
    expect(nearBranch.code).toBe('verified-near-branch')
    expect(nearBranch.rangeTier).toBe('near-range')
    expect(nearBranch.flaggedForHrReview).toBe(true)
    expect(nearBranch.nearBranchMaxM).toBe(500)

    // 4. Outside maximum near-branch range (650m > 500m) -> outside-branch-radius
    const outPos = pointEastMeters(shop.latitude, shop.longitude, 650)
    const rejected = evaluateBranchLocation({
      position: { ...outPos, accuracy: 20 },
      shop,
      monitoringSettings: monitoring,
      useRangeVerification: true,
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.verified).toBe(false)
    expect(rejected.code).toBe('outside-branch-radius')
    expect(rejected.rangeTier).toBe('out-of-range')
  })
})
