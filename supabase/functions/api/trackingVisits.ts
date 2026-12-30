/**
 * Outlet visits and smartphone branch location verification for field staff.
 * Only the phone that clocked in today (its tracking token) can call these
 * routes, and only while the session is open.
 */

import { Hono } from 'npm:hono@4.6.14'
import { compareFaces } from '../_shared/faceMatcher.ts'
import { accraDateKey } from '../_shared/rules/accraTime.js'
import {
  DEFAULT_BRANCH_RADIUS_M,
  evaluateBranchLocation,
  makeBranchPass,
} from '../_shared/rules/branchVerification.js'
import { categoryForPosition } from '../_shared/rules/categories.js'
import {
  MAX_VISIT_FACE_ATTEMPTS,
  parseShopCapture,
  parseVisitLocation,
  parseVisitOutlet,
  proposalRow,
  visitFromRow,
  visitRow,
} from '../_shared/rules/tracking.js'
import { faceSample, loadEnrolledPhoto, readable } from './enrolment.ts'
import { loadSettings, syncNotifications } from './facts.ts'
import { isEmployeeActive } from './guards.ts'
import { ApiError, applyChange, clientIp, db, found, invalid, later, must, rateLimit, readJson, rpc } from './lib.ts'
import {
  branchPassSecret,
  insertBranchVerificationLog,
  linkShopToEmployeeListIfRoom,
  resolveChainSwitchOrNearby,
  resolveOrCreateManualShop,
  upsertUnmappedShopProposal,
} from './public.ts'
import { bridgeVerificationGpsToTracker } from './scheduleHelper.ts'
import { assertSessionOpen, bearerToken, sessionClosed, sessionFor } from './tracking.ts'

export const publicVisitRoutes = new Hono()

const LIMITS = {
  byToken: [30, 600],
  byIp: [300, 600],
} as const
const VISIT_ROLES = ['sales-rep', 'supervisor']
const NOT_IN_DIRECTORY = 'That outlet is not in the shop directory.'

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>

function parseCoord(value: unknown): number | null {
  if (value == null || value === '' || typeof value === 'boolean') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

function parseAccuracy(value: unknown): number | null {
  const n = parseCoord(value)
  return n != null && n >= 0 ? Math.round(n) : null
}

async function openSession(token: string, tokenBucket: string) {
  const session = await sessionFor(token)
  await rateLimit(`${tokenBucket}:token:${session.token_hash.slice(0, 16)}`, ...LIMITS.byToken)
  await assertSessionOpen(session, new Date())
  return session
}

async function failedToday(staffId: string, date: string) {
  const row = await must(db.from('visit_face_attempts').select('failed').eq('staff_id', staffId).eq('date', date).maybeSingle())
  return row?.failed ?? 0
}

async function shopList(staffId: string) {
  const rows = await found(db.from('employee_shops').select('shop_id, position').eq('staff_id', staffId).order('position'))
  return rows.map((r: Row) => r.shop_id as string)
}

publicVisitRoutes.get('/tracking/visits', async (c) => {
  await rateLimit(`visits:ip:${clientIp(c)}`, ...LIMITS.byIp)
  const session = await openSession(bearerToken(c), 'visits-read')
  const ids = await shopList(session.staff_id)
  const [shops, visits, failed, settings] = await Promise.all([
    ids.length
      ? found(db.from('shops').select('shop_id, shop_name, town, area, latitude, longitude, geofence_radius').in('shop_id', ids))
      : Promise.resolve([]),
    found(db.from('outlet_visits').select('*').eq('session_id', session.id).order('occurred_at')),
    failedToday(session.staff_id, session.date),
    loadSettings(),
  ])
  const byId = new Map<string, Row>(shops.map((s: Row) => [s.shop_id, s]))
  const visited = new Set(visits.map((v: Row) => v.shop_id).filter(Boolean))
  return c.json({
    companyId: session.company_id,
    defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
    shops: ids.flatMap((id) => {
      const shop = byId.get(id)
      return shop
        ? [{
            shopId: id,
            companyId: session.company_id,
            shopName: shop.shop_name,
            town: shop.town ?? '',
            area: shop.area ?? '',
            hasLocation: shop.latitude != null && shop.longitude != null,
            geofenceRadius: shop.geofence_radius ?? DEFAULT_BRANCH_RADIUS_M,
            visited: visited.has(id),
          }]
        : []
    }),
    visits: visits.map(visitFromRow),
    attemptsLeft: Math.max(MAX_VISIT_FACE_ATTEMPTS - failed, 0),
  })
})

/**
 * Verify phone GPS against a branch's registered coordinates & permitted radius
 * for ANY open tracking session (Sales Rep, Merchandiser / "Mechanizer", Supervisor).
 */
publicVisitRoutes.post('/tracking/verify-location', async (c) => {
  await rateLimit(`visits:ip:${clientIp(c)}`, ...LIMITS.byIp)
  const session = await openSession(bearerToken(c), 'verify-location')

  const body = await readJson(c)
  const shopId = typeof body.shopId === 'string' ? body.shopId.trim().slice(0, 200) : ''
  const hasManualShop = body.manualShop !== undefined && body.manualShop !== null
  if (!shopId && !hasManualShop) {
    throw new ApiError(400, 'Select a branch to verify your location.', {
      verified: false,
      code: 'missing-branch',
    })
  }

  const locSource =
    body.location && typeof body.location === 'object' && !Array.isArray(body.location)
      ? (body.location as Record<string, unknown>)
      : body
  const rawLat = parseCoord(locSource.latitude)
  const rawLng = parseCoord(locSource.longitude)
  const parsedAccuracy = parseAccuracy(locSource.accuracy)
  const hasValidCoords = rawLat != null && Math.abs(rawLat) <= 90 && rawLng != null && Math.abs(rawLng) <= 180

  const settings = await loadSettings()
  let shop: Row | null = null
  if (hasManualShop) {
    const empRow = await must(
      db.from('employees').select('full_name').eq('staff_id', session.staff_id).maybeSingle(),
    )
    shop = await resolveOrCreateManualShop({
      companyId: session.company_id,
      staffId: session.staff_id,
      actorName: (empRow?.full_name as string) || session.staff_id,
      manualShop: body.manualShop,
      defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
      hasValidGps: hasValidCoords,
      position: hasValidCoords ? { latitude: rawLat, longitude: rawLng } : null,
    })
  } else {
    shop = await must(
      db.from('shops')
        .select('shop_id, company_id, shop_name, town, area, latitude, longitude, geofence_radius, status')
        .eq('shop_id', shopId)
        .eq('company_id', session.company_id)
        .eq('status', 'active')
        .maybeSingle(),
    )
    if (!shop) {
      throw new ApiError(404, NOT_IN_DIRECTORY, {
        verified: false,
        code: 'unknown-branch',
      })
    }
  }

  let evaluation = evaluateBranchLocation({
    position: {
      latitude: rawLat as number,
      longitude: rawLng as number,
      accuracy: parsedAccuracy,
    },
    shop,
    monitoringSettings: settings.monitoring,
    allowUnmappedCapture: true,
    useRangeVerification: true,
  })

  let autoMatchedBranch = false
  let nearbyBranches: Row[] = []
  if (evaluation.code === 'outside-branch-radius' && hasValidCoords && rawLat != null && rawLng != null) {
    const resolved = await resolveChainSwitchOrNearby({
      companyId: session.company_id,
      shop,
      evaluation,
      position: { latitude: rawLat, longitude: rawLng, accuracy: parsedAccuracy },
      monitoringSettings: settings.monitoring,
      allowChainAutoSwitch: !hasManualShop,
    })
    shop = resolved.shop
    evaluation = resolved.evaluation as typeof evaluation
    autoMatchedBranch = resolved.autoMatchedBranch
    nearbyBranches = resolved.nearbyBranches
  }

  const now = new Date()
  const sessionDate = session.date ? String(session.date) : accraDateKey(now)

  if (evaluation.code === 'verified-unmapped-captured' && hasValidCoords && rawLat != null && rawLng != null) {
    await upsertUnmappedShopProposal({
      shopId: shop.shop_id,
      companyId: session.company_id,
      staffId: session.staff_id,
      latitude: rawLat,
      longitude: rawLng,
      accuracyM: evaluation.accuracyM,
      now,
    })
  }

  if (
    (evaluation.code === 'verified' ||
      evaluation.code === 'verified-unmapped-captured' ||
      evaluation.code === 'outside-branch-radius') &&
    rawLat != null &&
    rawLng != null &&
    evaluation.distanceM != null
  ) {
    await insertBranchVerificationLog({
      staffId: session.staff_id,
      companyId: session.company_id,
      shopId: shop.shop_id,
      shopName: shop.shop_name,
      context: 'visit',
      verified: evaluation.verified,
      distanceM: evaluation.distanceM,
      permittedRadiusM: evaluation.permittedRadiusM,
      accuracyM: evaluation.accuracyM,
      latitude: rawLat,
      longitude: rawLng,
      occurredAt: now.toISOString(),
      date: sessionDate,
    })
  }

  if (!evaluation.ok) {
    const placeText = [shop.area, shop.town].filter(Boolean).join(', ')
    const disambiguatedMessage =
      placeText && !String(evaluation.message ?? '').includes(placeText)
        ? String(evaluation.message).replace(shop.shop_name, `${shop.shop_name} (${placeText})`)
        : evaluation.message
    throw new ApiError(
      evaluation.code === 'outside-branch-radius' ? 403 : 400,
      disambiguatedMessage,
      {
        verified: false,
        code: evaluation.code,
        shopId: shop.shop_id,
        shopName: shop.shop_name,
        town: shop.town ?? '',
        area: shop.area ?? '',
        distanceM: evaluation.distanceM,
        permittedRadiusM: evaluation.permittedRadiusM,
        nearbyBranches,
      },
    )
  }

  try {
    await bridgeVerificationGpsToTracker(
      {
        findOpenSession: async () => session,
        findLastPoint: async (sessionId: string) => {
          const rows = await must(
            db
              .from('location_points')
              .select('latitude, longitude, recorded_at')
              .eq('session_id', sessionId)
              .order('recorded_at', { ascending: false })
              .limit(1),
          )
          return rows?.[0] ?? null
        },
        countPoints: async (sessionId: string) => {
          const counted = await db
            .from('location_points')
            .select('id', { count: 'exact', head: true })
            .eq('session_id', sessionId)
          return counted.error ? 0 : (counted.count ?? 0)
        },
        recordPoints: async ({ sessionId, points, flags, latest }) =>
          await rpc<number>('record_points', {
            p_session: sessionId,
            p_points: points,
            p_flags: flags,
            p_latest: latest,
          }),
      },
      {
        staffId: session.staff_id,
        companyId: session.company_id,
        date: sessionDate,
        now,
        requireFacePassed: false,
        position: {
          latitude: rawLat,
          longitude: rawLng,
          accuracy: parsedAccuracy,
          isMock: locSource.isMock ?? body.isMock,
        },
      },
    )
  } catch (error) {
    console.error('could not bridge tracking branch verification gps', session.staff_id, error)
  }

  let addedToAssignedShops = false
  if ((hasManualShop || autoMatchedBranch) && body.addToAssignedShops !== false) {
    addedToAssignedShops = await linkShopToEmployeeListIfRoom({
      staffId: session.staff_id,
      companyId: session.company_id,
      shopId: shop.shop_id,
      actorName: session.staff_id,
      nowIso: now.toISOString(),
    })
  }

  const { branchPass, expiresAt } = await makeBranchPass(
    {
      staffId: session.staff_id,
      shopId: shop.shop_id,
      distanceM: evaluation.distanceM!,
      permittedRadiusM: Math.max(evaluation.permittedRadiusM, evaluation.distanceM ?? 0),
      nowMs: now.getTime(),
    },
    branchPassSecret(),
  )

  // deno-lint-ignore no-explicit-any
  const evalAny = evaluation as any

  return c.json({
    verified: true,
    code: evaluation.code,
    rangeTier: evalAny.rangeTier ?? 'in-range',
    flaggedForHrReview: Boolean(evalAny.flaggedForHrReview),
    nearBranchMaxM: evalAny.nearBranchMaxM ?? null,
    appliedCushionM: evalAny.appliedCushionM ?? 0,
    locationCapturedForHr: Boolean(evaluation.locationCapturedForHr),
    autoMatchedBranch,
    addedToAssignedShops,
    branchPass,
    expiresAt,
    shopId: shop.shop_id,
    shopName: shop.shop_name,
    town: shop.town ?? '',
    area: shop.area ?? '',
    distanceM: evaluation.distanceM,
    permittedRadiusM: evaluation.permittedRadiusM,
    accuracyM: evaluation.accuracyM,
    message: evaluation.message,
  })
})

publicVisitRoutes.post('/tracking/visits', async (c) => {
  await rateLimit(`visits:ip:${clientIp(c)}`, ...LIMITS.byIp)
  const session = await openSession(bearerToken(c), 'visits')

  const employee = await must(db.from('employees').select('staff_id, full_name, position, status').eq('staff_id', session.staff_id).maybeSingle())
  if (!isEmployeeActive(employee)) throw sessionClosed()
  if (!VISIT_ROLES.includes(categoryForPosition(employee.position))) {
    throw new ApiError(409, 'Only Sales Representatives and Supervisors record outlet visits.')
  }
  if ((await failedToday(session.staff_id, session.date)) >= MAX_VISIT_FACE_ATTEMPTS) {
    throw new ApiError(423, 'Visits are locked for today after 5 face scans that did not match. Contact HR.', { code: 'visits-locked' })
  }

  const body = await readJson(c)
  const location = parseVisitLocation(body)
  let shop: Row | null = null
  let outlet = parseVisitOutlet(body)

  if ('error' in outlet && body.manualShop !== undefined && body.manualShop !== null) {
    const settings = await loadSettings()
    shop = await resolveOrCreateManualShop({
      companyId: session.company_id,
      staffId: session.staff_id,
      actorName: (employee.full_name as string) || session.staff_id,
      manualShop: body.manualShop,
      defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
      hasValidGps: location != null,
    })
    outlet = { shopId: shop.shop_id }
  }

  if ('error' in outlet) throw invalid({ outlet: outlet.error })
  if ('shopId' in outlet && !shop) {
    shop = await must(
      db.from('shops').select('shop_id, shop_name, town, area, latitude, longitude, geofence_radius')
        .eq('shop_id', outlet.shopId).eq('company_id', session.company_id).eq('status', 'active').maybeSingle(),
    )
    if (!shop) throw invalid({ outlet: NOT_IN_DIRECTORY })
  }

  if (shop && shop.latitude != null && shop.longitude != null && location != null) {
    const settings = await loadSettings()
    const evaluation = evaluateBranchLocation({
      position: location,
      shop,
      monitoringSettings: settings.monitoring,
      useRangeVerification: true,
    })
    if (!evaluation.ok) {
      throw new ApiError(403, evaluation.message, {
        verified: false,
        code: 'outside-branch-radius',
        shopId: shop.shop_id,
        shopName: shop.shop_name,
        distanceM: evaluation.distanceM,
        permittedRadiusM: evaluation.permittedRadiusM,
      })
    }
  }

  const enrolled = await must(db.from('face_templates').select('algorithm, template').eq('employee_id', session.staff_id).maybeSingle())
  if (!enrolled) throw new ApiError(409, 'No registered face photo on file for this Staff ID. Please contact HR.')
  const face = faceSample(body)
  const { score, match } = await readable(() => compareFaces(enrolled, face, loadEnrolledPhoto))
  if (!match) {
    const failed = await rpc<number>('record_visit_face_failure', { p_staff: session.staff_id, p_date: session.date })
    const attemptsLeft = Math.max(MAX_VISIT_FACE_ATTEMPTS - failed, 0)
    throw new ApiError(403, attemptsLeft
      ? `Face does not match this Staff ID. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left today.`
      : 'Face does not match this Staff ID. Visits are locked for today. Contact HR.', { code: 'face-mismatch', attemptsLeft, lockedOut: attemptsLeft === 0 })
  }

  const listIds = await shopList(session.staff_id)
  const row = visitRow({
    session,
    outlet,
    shop: shop && { shopId: shop.shop_id, latitude: shop.latitude, longitude: shop.longitude },
    listIds,
    location,
    score,
    now: new Date(),
  })
  const stored = await rpc<Row | null>('record_visit', { p_session: session.id, p_visit: row })
  // The session closed while the face was being checked.
  if (!stored) throw sessionClosed()
  if (shop && (shop.latitude == null || shop.longitude == null) && location != null) {
    await upsertUnmappedShopProposal({
      shopId: shop.shop_id,
      companyId: session.company_id,
      staffId: session.staff_id,
      latitude: location.latitude,
      longitude: location.longitude,
      accuracyM: location.accuracy,
      now: new Date(),
    })
  }
  later(syncNotifications())
  return c.json({ visit: visitFromRow(stored) }, 201)
})

/* --------------------------------------------------------------------------
 * Shop locations captured at the shop. Any tracked role may suggest one for a
 * shop on their list; nothing changes on the shop until HR accepts it.
 * ------------------------------------------------------------------------ */

publicVisitRoutes.get('/tracking/shop-locations', async (c) => {
  await rateLimit(`visits:ip:${clientIp(c)}`, ...LIMITS.byIp)
  const session = await openSession(bearerToken(c), 'shop-locations-read')
  const ids = await shopList(session.staff_id)
  const [shops, pending] = await Promise.all([
    ids.length ? found(db.from('shops').select('shop_id, shop_name, latitude').in('shop_id', ids)) : Promise.resolve([]),
    found(db.from('shop_location_proposals').select('shop_id').eq('staff_id', session.staff_id).eq('status', 'pending')),
  ])
  const byId = new Map<string, Row>(shops.map((s: Row) => [s.shop_id, s]))
  const waiting = new Set(pending.map((p: Row) => p.shop_id))
  return c.json({
    shops: ids.flatMap((id) => {
      const shop = byId.get(id)
      return shop ? [{ shopId: id, shopName: shop.shop_name, hasLocation: shop.latitude != null, pending: waiting.has(id) }] : []
    }),
  })
})

publicVisitRoutes.post('/tracking/shop-locations', async (c) => {
  await rateLimit(`visits:ip:${clientIp(c)}`, ...LIMITS.byIp)
  const session = await openSession(bearerToken(c), 'shop-locations')

  const capture = parseShopCapture(await readJson(c))
  if ('error' in capture) throw invalid({ location: capture.error })
  if (!(await shopList(session.staff_id)).includes(capture.shopId)) throw invalid({ shop: 'That shop is not on your list.' })
  const shop = await must(
    db.from('shops').select('shop_id, latitude, longitude')
      .eq('shop_id', capture.shopId).eq('company_id', session.company_id).eq('status', 'active').maybeSingle(),
  )
  if (!shop) throw invalid({ shop: NOT_IN_DIRECTORY })

  const row = proposalRow({ session, shop, capture, now: new Date() })
  await applyChange([{ table: 'shop_location_proposals', op: 'upsert', conflict: ['shop_id', 'staff_id'], row }])
  return c.json({ ok: true, shopId: capture.shopId, accuracyM: row.accuracy_m, distanceFromCurrentM: row.distance_from_current_m }, 201)
})
