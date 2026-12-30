import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BRANCH_PASS_TTL_MS,
  DEFAULT_BRANCH_RADIUS_M,
  evaluateBranchLocation,
  formatBranchDistance,
  makeBranchPass,
  normalizeBranchContext,
  resolvePermittedRadius,
  verifyBranchPass,
} from '../supabase/functions/_shared/rules/branchVerification.js'
import {
  categoryForPosition,
  needsShopList,
  recordsVisits,
} from '../supabase/functions/_shared/rules/categories.js'
import { distanceMeters } from '../supabase/functions/_shared/rules/monitoring.js'
import { requiresShop } from '../supabase/functions/_shared/rules/registration.js'

const ROOT = resolve(import.meta.dirname, '..')
const readRepoFile = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')

const CHINA_MALL_ASHAIMAN = {
  shop_id: 'shop-rtl-china-mall-ashaiman',
  company_id: 'retail',
  shop_name: 'China Mall',
  town: 'Ashaiman',
  area: 'Ashaiman Main Station',
  latitude: 5.68486,
  longitude: -0.02419,
  geofence_radius: 150,
}

/** Finds a longitude east of `(lat, lng)` whose integer `distanceMeters` equals `targetMetres`. */
function pointAtExactMeters(lat, lng, targetMetres) {
  const approxDegPerMetre = 1 / (111320 * Math.cos((lat * Math.PI) / 180))
  let lo = lng
  let hi = lng + targetMetres * approxDegPerMetre * 2 + 0.01
  for (let i = 0; i < 60; i += 1) {
    const mid = (lo + hi) / 2
    const d = distanceMeters(lat, lng, lat, mid)
    if (d < targetMetres) lo = mid
    else hi = mid
  }
  const candidate = (lo + hi) / 2
  // Fine scan around candidate to hit exact rounded integer metre
  for (let step = -20; step <= 20; step += 1) {
    const testLng = candidate + step * 1e-7
    if (distanceMeters(lat, lng, lat, testLng) === targetMetres) {
      return { latitude: lat, longitude: testLng }
    }
  }
  return { latitude: lat, longitude: hi }
}

describe('resolvePermittedRadius & formatBranchDistance', () => {
  it('prefers finite positive shop radius, then monitoring defaultGeofenceRadius, then 150m default', () => {
    expect(DEFAULT_BRANCH_RADIUS_M).toBe(150)
    expect(resolvePermittedRadius({ geofenceRadius: 220 }, { defaultGeofenceRadius: 100 })).toBe(220)
    expect(resolvePermittedRadius({ geofence_radius: 180 }, { defaultGeofenceRadius: 100 })).toBe(180)
    expect(resolvePermittedRadius({ geofence_radius: null }, { defaultGeofenceRadius: 120 })).toBe(120)
    expect(resolvePermittedRadius({ geofence_radius: 0 }, { defaultGeofenceRadius: 125 })).toBe(125)
    expect(resolvePermittedRadius({ geofence_radius: -50 }, { defaultGeofenceRadius: 0 })).toBe(150)
    expect(resolvePermittedRadius(null, null)).toBe(150)
  })

  it('formats distances under 1000m in metres and >= 1000m in kilometres', () => {
    expect(formatBranchDistance(0)).toBe('0 m')
    expect(formatBranchDistance(42.4)).toBe('42 m')
    expect(formatBranchDistance(999)).toBe('999 m')
    expect(formatBranchDistance(1000)).toBe('1.00 km')
    expect(formatBranchDistance(2346)).toBe('2.35 km')
  })

  it('normalizes branch verification contexts safely', () => {
    expect(normalizeBranchContext('check-in')).toBe('check-in')
    expect(normalizeBranchContext('CHECK-OUT')).toBe('check-out')
    expect(normalizeBranchContext('visit')).toBe('visit')
    expect(normalizeBranchContext('standalone')).toBe('standalone')
    expect(normalizeBranchContext('sms-check')).toBe('sms-check')
    expect(normalizeBranchContext('something-else')).toBe('standalone')
    expect(normalizeBranchContext(null, 'check-in')).toBe('check-in')
  })
})

describe('evaluateBranchLocation radius verification', () => {
  it('succeeds when phone GPS is inside the permitted branch radius', () => {
    const pos = pointAtExactMeters(CHINA_MALL_ASHAIMAN.latitude, CHINA_MALL_ASHAIMAN.longitude, 38)
    const res = evaluateBranchLocation({
      position: { ...pos, accuracy: 11.6 },
      shop: CHINA_MALL_ASHAIMAN,
      monitoringSettings: { defaultGeofenceRadius: 150 },
    })

    expect(res).toEqual({
      ok: true,
      verified: true,
      code: 'verified',
      shopId: 'shop-rtl-china-mall-ashaiman',
      shopName: 'China Mall',
      town: 'Ashaiman',
      area: 'Ashaiman Main Station',
      distanceM: 38,
      permittedRadiusM: 150,
      accuracyM: 12,
      message: 'Location verified at China Mall (38 m from branch, within 150 m permitted radius).',
    })
  })

  it('passes on exact boundary (150m === 150m) and rejects at 151m > 150m with outside-branch-radius', () => {
    const at150 = pointAtExactMeters(CHINA_MALL_ASHAIMAN.latitude, CHINA_MALL_ASHAIMAN.longitude, 150)
    const passBoundary = evaluateBranchLocation({
      position: { ...at150, accuracy: 8 },
      shop: CHINA_MALL_ASHAIMAN,
      monitoringSettings: { defaultGeofenceRadius: 150 },
    })
    expect(passBoundary.ok).toBe(true)
    expect(passBoundary.verified).toBe(true)
    expect(passBoundary.code).toBe('verified')
    expect(passBoundary.distanceM).toBe(150)

    const at151 = pointAtExactMeters(CHINA_MALL_ASHAIMAN.latitude, CHINA_MALL_ASHAIMAN.longitude, 151)
    const rejectBoundary = evaluateBranchLocation({
      position: { ...at151, accuracy: 8 },
      shop: CHINA_MALL_ASHAIMAN,
      monitoringSettings: { defaultGeofenceRadius: 150 },
    })
    expect(rejectBoundary).toEqual({
      ok: false,
      verified: false,
      code: 'outside-branch-radius',
      shopId: 'shop-rtl-china-mall-ashaiman',
      shopName: 'China Mall',
      town: 'Ashaiman',
      area: 'Ashaiman Main Station',
      distanceM: 151,
      permittedRadiusM: 150,
      accuracyM: 8,
      message:
        'Location verification rejected: You are 151 m away from China Mall (permitted radius: 150 m). Move physically to the branch and click Verify Location again.',
    })
  })

  it('formats multi-kilometre rejections clearly and honors custom per-branch vs defaultGeofenceRadius', () => {
    const at2400 = pointAtExactMeters(CHINA_MALL_ASHAIMAN.latitude, CHINA_MALL_ASHAIMAN.longitude, 2400)
    const farReject = evaluateBranchLocation({
      position: at2400,
      shop: CHINA_MALL_ASHAIMAN,
    })
    expect(farReject.ok).toBe(false)
    expect(farReject.code).toBe('outside-branch-radius')
    expect(farReject.message).toContain('2.40 km away from China Mall (permitted radius: 150 m)')

    const at200 = pointAtExactMeters(CHINA_MALL_ASHAIMAN.latitude, CHINA_MALL_ASHAIMAN.longitude, 200)
    // Large mall with 250m geofence passes at 200m even if defaultGeofenceRadius is 100m
    const mallPass = evaluateBranchLocation({
      position: at200,
      shop: { ...CHINA_MALL_ASHAIMAN, geofence_radius: 250 },
      monitoringSettings: { defaultGeofenceRadius: 100 },
    })
    expect(mallPass.ok).toBe(true)
    expect(mallPass.permittedRadiusM).toBe(250)

    // Shop without custom radius inherits defaultGeofenceRadius (180m) and rejects 200m
    const fallbackReject = evaluateBranchLocation({
      position: at200,
      shop: { ...CHINA_MALL_ASHAIMAN, geofence_radius: null },
      monitoringSettings: { defaultGeofenceRadius: 180 },
    })
    expect(fallbackReject.ok).toBe(false)
    expect(fallbackReject.permittedRadiusM).toBe(180)
  })

  it('returns gps-unavailable when phone coordinates are missing, non-number, or out of range', () => {
    for (const badPos of [
      null,
      undefined,
      {},
      { latitude: '5.68486', longitude: '-0.02419' },
      { latitude: NaN, longitude: -0.02419 },
      { latitude: 91, longitude: -0.02419 },
      { latitude: 5.68486, longitude: -181 },
    ]) {
      const res = evaluateBranchLocation({
        position: badPos,
        shop: CHINA_MALL_ASHAIMAN,
      })
      expect(res).toEqual({
        ok: false,
        verified: false,
        code: 'gps-unavailable',
        distanceM: null,
        permittedRadiusM: 150,
        accuracyM: null,
        message: "Could not read your phone's GPS coordinates. Turn on Location Services and try again.",
      })
    }
  })

  it('returns branch-unmapped when shop lacks registered coordinates', () => {
    for (const unmappedShop of [
      null,
      { ...CHINA_MALL_ASHAIMAN, latitude: null, longitude: null },
      { ...CHINA_MALL_ASHAIMAN, latitude: 5.68486, longitude: null },
    ]) {
      const res = evaluateBranchLocation({
        position: { latitude: 5.68486, longitude: -0.02419, accuracy: 10 },
        shop: unmappedShop,
      })
      expect(res.ok).toBe(false)
      expect(res.verified).toBe(false)
      expect(res.code).toBe('branch-unmapped')
      expect(res.distanceM).toBeNull()
      expect(res.message).toBe('This branch does not have registered GPS coordinates yet. Contact HR.')
    }
  })
})

describe('HMAC branchPass signing and cryptographic verification', () => {
  const SECRET = 'service-role-test-secret-key-9f8e7d6c5b4a'
  const T0 = Date.parse('2026-11-16T08:05:00.000Z')

  it('issues a valid 5-minute HMAC pass and verifies matching staffId + shopId', async () => {
    expect(BRANCH_PASS_TTL_MS).toBe(5 * 60 * 1000)

    const issued = await makeBranchPass(
      {
        staffId: 'rtl-0042',
        shopId: 'shop-rtl-china-mall-ashaiman',
        distanceM: 29,
        permittedRadiusM: 150,
        nowMs: T0,
      },
      SECRET,
    )

    expect(issued.branchPass).toMatch(/^bp1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
    expect(issued.expiresAt).toBe(new Date(T0 + BRANCH_PASS_TTL_MS).toISOString())

    const verified = await verifyBranchPass(
      issued.branchPass,
      {
        staffId: 'RTL-0042',
        shopId: 'shop-rtl-china-mall-ashaiman',
        nowMs: T0 + 4 * 60 * 1000,
      },
      SECRET,
    )
    expect(verified).toEqual({
      valid: true,
      staffId: 'RTL-0042',
      shopId: 'shop-rtl-china-mall-ashaiman',
      distanceM: 29,
      permittedRadiusM: 150,
      expiresAt: issued.expiresAt,
    })
  })

  it('rejects expired passes, mismatched staffId or shopId, wrong secret, and tampered signatures/payloads', async () => {
    const { branchPass } = await makeBranchPass(
      {
        staffId: 'OPS-0015',
        shopId: 'shop-ops-melcom-spintex',
        distanceM: 64,
        permittedRadiusM: 150,
        nowMs: T0,
      },
      SECRET,
    )

    // Expired at exact TTL boundary and beyond
    const expiredAtBoundary = await verifyBranchPass(
      branchPass,
      { staffId: 'OPS-0015', shopId: 'shop-ops-melcom-spintex', nowMs: T0 + BRANCH_PASS_TTL_MS },
      SECRET,
    )
    expect(expiredAtBoundary).toEqual({ valid: false, reason: 'expired' })

    // Wrong staffId
    const wrongStaff = await verifyBranchPass(
      branchPass,
      { staffId: 'OPS-0099', shopId: 'shop-ops-melcom-spintex', nowMs: T0 + 10_000 },
      SECRET,
    )
    expect(wrongStaff).toEqual({ valid: false, reason: 'staff-mismatch' })

    // Wrong shopId (employee switched selected branch after verifying a different branch)
    const wrongShop = await verifyBranchPass(
      branchPass,
      { staffId: 'OPS-0015', shopId: 'shop-ops-palace-mall', nowMs: T0 + 10_000 },
      SECRET,
    )
    expect(wrongShop).toEqual({ valid: false, reason: 'shop-mismatch' })

    // Wrong secret
    const wrongSecret = await verifyBranchPass(
      branchPass,
      { staffId: 'OPS-0015', shopId: 'shop-ops-melcom-spintex', nowMs: T0 + 10_000 },
      'different-secret',
    )
    expect(wrongSecret).toEqual({ valid: false, reason: 'invalid' })

    // Tampered signature
    const parts = branchPass.split('.')
    const flippedSig = parts[2].slice(0, -1) + (parts[2].endsWith('A') ? 'B' : 'A')
    const tamperedSig = await verifyBranchPass(
      `${parts[0]}.${parts[1]}.${flippedSig}`,
      { staffId: 'OPS-0015', shopId: 'shop-ops-melcom-spintex', nowMs: T0 + 10_000 },
      SECRET,
    )
    expect(tamperedSig).toEqual({ valid: false, reason: 'invalid' })

    // Malformed strings
    expect(await verifyBranchPass('', { staffId: 'OPS-0015' }, SECRET)).toEqual({ valid: false, reason: 'invalid' })
    expect(await verifyBranchPass(null, { staffId: 'OPS-0015' }, SECRET)).toEqual({ valid: false, reason: 'invalid' })
  })
})

describe('Mechanizer / Mechaniser / Merchandiser position category mapping & byte parity', () => {
  it('keeps categories.js and src/constants/employeeCategories.js byte-for-byte identical', () => {
    const backendSrc = readRepoFile('supabase/functions/_shared/rules/categories.js')
    const frontendSrc = readRepoFile('src/constants/employeeCategories.js')
    expect(backendSrc).toBe(frontendSrc)
  })

  it('maps Merchandiser, Mechanizer, and Mechaniser variants to merchandiser with shop list & branch verification', () => {
    for (const title of [
      'Merchandiser',
      'Merchandisers',
      'Merchandiser - Mall',
      'Mechanizer',
      'Mechanizers',
      'Mechanizer - Supermarket',
      'Mechaniser',
      'Mechanisers',
      '  MECHANIZER  ',
    ]) {
      expect(categoryForPosition(title)).toBe('merchandiser')
      expect(needsShopList(title)).toBe(true)
      expect(requiresShop(title)).toBe(true)
      // Merchandisers do NOT record outlet visits (`POST /tracking/visits` stays 409 for them)
      expect(recordsVisits(categoryForPosition(title))).toBe(false)
    }

    expect(categoryForPosition('Sales Representative')).toBe('sales-rep')
    expect(needsShopList('Sales Rep')).toBe(true)
    expect(categoryForPosition('Supervisor')).toBe('supervisor')
    expect(needsShopList('Field Supervisor')).toBe(true)
  })
})

describe('SQL migration idempotency & backend route contract invariants', () => {
  it('ships a 100% idempotent migration for branch_location_verifications and attendance_events columns', () => {
    const sql = readRepoFile('supabase/migrations/20261116004000_branch_location_verifications.sql')

    expect(sql).toContain('create table if not exists public.branch_location_verifications')
    expect(sql).toContain("context in ('check-in', 'check-out', 'visit', 'standalone', 'sms-check')")
    expect(sql).toContain('create index if not exists branch_location_verifications_company_date_idx')
    expect(sql).toContain('create index if not exists branch_location_verifications_staff_date_idx')
    expect(sql).toContain('alter table public.branch_location_verifications enable row level security;')
    expect(sql).toContain('alter table public.branch_location_verifications force row level security;')
    expect(sql).toContain('revoke all on public.branch_location_verifications from public, anon, authenticated;')
    expect(sql).toContain('grant all on public.branch_location_verifications to service_role;')
    expect(sql).toContain('grant select on public.branch_location_verifications to authenticated;')
    expect(sql).toContain('drop policy if exists hr_read on public.branch_location_verifications;')
    expect(sql).toContain('company_id = any ((select app_private.hr_company_ids())::text[])')
    expect(sql).toContain('add column if not exists branch_shop_id text references public.shops (shop_id);')
    expect(sql).toContain('add column if not exists branch_distance_m integer;')
  })

  it('wires all branch verification routes while preserving lookup, public/shops, and visit-role invariants', () => {
    const publicSrc = readRepoFile('supabase/functions/api/public.ts')
    const visitsSrc = readRepoFile('supabase/functions/api/trackingVisits.ts')

    expect(publicSrc).toContain("publicRoutes.get('/attendance/branch-context/:staffId'")
    expect(publicSrc).toContain("publicRoutes.post('/attendance/verify-branch'")
    expect(publicSrc).toContain('hasLocation: s.latitude != null && s.longitude != null')
    expect(publicSrc).toContain('geofenceRadius: s.geofence_radius ?? DEFAULT_BRANCH_RADIUS_M')

    // Ensure GET /attendance/lookup/:staffId response shape was not altered
    const lookupBlock = publicSrc.slice(
      publicSrc.indexOf("publicRoutes.get('/attendance/lookup/:staffId'"),
      publicSrc.indexOf("publicRoutes.get('/attendance/branch-context/:staffId'"),
    )
    expect(lookupBlock).toContain('attemptsLeft: Math.max(MAX_FACE_ATTEMPTS - failed, 0)')
    expect(lookupBlock).not.toContain('requiresBranchVerification')
    expect(lookupBlock).not.toContain('assignedShops')

    // Ensure trackingVisits.ts exposes POST /tracking/verify-location for all open sessions while keeping VISIT_ROLES on POST /tracking/visits
    expect(visitsSrc).toContain("publicVisitRoutes.post('/tracking/verify-location'")
    expect(visitsSrc).toContain("const VISIT_ROLES = ['sales-rep', 'supervisor']")
    expect(visitsSrc).toContain('outside-branch-radius')
  })
})
