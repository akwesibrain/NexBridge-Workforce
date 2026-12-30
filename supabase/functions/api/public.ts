/** Employee routes. There is no login here, so every route is rate limited. */

import { Hono } from 'npm:hono@4.6.14'
import { compareFaces } from '../_shared/faceMatcher.ts'
import { accraDateKey } from '../_shared/rules/accraTime.js'
import {
  DEFAULT_BRANCH_RADIUS_M,
  evaluateBranchLocation,
  findMatchingExistingShop,
  findNearbyCompanyBranches,
  findSameChainVerifiedBranch,
  makeBranchPass,
  normalizeBranchContext,
  parseManualBranchInput,
  resolvePermittedRadius,
  verifyBranchPass,
} from '../_shared/rules/branchVerification.js'
import { attendanceGate, lockoutMessage, MAX_FACE_ATTEMPTS, normalizeStaffId } from '../_shared/rules/checkin.js'
import { shopFromRow } from '../_shared/rules/facts.js'
import { holidayNameFor } from '../_shared/rules/holidays.js'
import { measureShopDistance, verificationResult } from '../_shared/rules/monitoring.js'
import { isWorkingDay, overtimeHours } from '../_shared/rules/policy.js'
import { parseRegistration } from '../_shared/rules/registration.js'
import { categoryForPosition, needsShopList } from '../_shared/rules/categories.js'
import { sessionClosesAt } from '../_shared/rules/tracking.js'
import { openTrackingSession } from './tracking.ts'
import {
  checkSiteCode,
  extractSiteCode,
  makeSitePass,
  parseSiteCode,
  randomToken,
  SHARED_DISPLAY_COMPANIES_LABEL,
  SHARED_DISPLAY_COMPANY_IDS,
} from '../_shared/rules/siteCode.js'
import { activeDisplay, DISPLAY_EXPIRED, type Site, siteFromPass } from './sites.ts'
import { enrolNewFace, faceSample, loadEnrolledPhoto, readable, registerEmployee, shopListOf } from './enrolment.ts'
import { attendanceRulesInForce, hoursInForce } from '../_shared/rules/settings.js'
import { planAttendanceEventSms, planVerificationEventSms } from '../_shared/rules/smsNotifications.js'
import { dispatchPlannedSmsNotifications } from '../_shared/smsNotificationSender.ts'
import { loadSettings, syncNotifications } from './facts.ts'
import { isEmployeeActive } from './guards.ts'
import { rescheduleClockedInVerificationForToday, scheduleVerificationForToday } from './jobs.ts'
import { allRows, ApiError, applyChange, clientIp, db, discardPhoto, found, invalid, later, must, rateLimit, readJson, rpc, sha256Hex, storePhoto } from './lib.ts'
import { bridgeVerificationGpsToTracker } from './scheduleHelper.ts'

const ATTENDANCE_BUCKET = 'attendance-photos'
const NOT_FOUND = 'Staff ID not found. Check the ID and try again, or register first.'

// A kiosk serves a whole shop from one address, so address limits stay generous.
const LIMITS = {
  shops: [120, 60],
  register: [30, 3600],
  lookup: [240, 60],
  eventsByIp: [120, 60],
  eventsByStaff: [15, 600],
  verifyBranchByIp: [120, 60],
  verifyBranchByStaff: [30, 600],
  verify: [60, 60],
  sitePass: [240, 60],
  displayState: [240, 60],
  displayClaim: [20, 3600],
} as const

export function branchPassSecret(): string {
  return Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
}

function parseCoord(value: unknown): number | null {
  if (value == null || value === '' || typeof value === 'boolean') return null
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : null
}

function parseAccuracy(value: unknown): number | null {
  const n = parseCoord(value)
  return n != null && n >= 0 ? Math.round(n) : null
}

function isValidGpsCoords(lat: number | null, lng: number | null): lat is number {
  return lat != null && Math.abs(lat) <= 90 && lng != null && Math.abs(lng) <= 180
}

// deno-lint-ignore no-explicit-any
function publicShopSummary(s: Record<string, any>) {
  return {
    shopId: s.shop_id,
    shopName: s.shop_name,
    town: s.town ?? '',
    area: s.area ?? '',
    address: s.address ?? '',
    hasLocation: s.latitude != null && s.longitude != null,
    geofenceRadius: s.geofence_radius ?? DEFAULT_BRANCH_RADIUS_M,
  }
}

async function assignedShopSummaries(
  staffId: string,
  companyId: string,
  extraIds: Array<string | null | undefined> = [],
) {
  const listIds = await shopListOf(staffId)
  const ids = [...new Set([...listIds, ...extraIds.filter((id): id is string => Boolean(id))])]
  if (!ids.length) return []
  const rows = await found(
    db.from('shops')
      .select('shop_id, shop_name, town, area, address, latitude, longitude, geofence_radius')
      .in('shop_id', ids)
      .eq('company_id', companyId)
      .eq('status', 'active'),
  )
  // deno-lint-ignore no-explicit-any
  const byId = new Map<string, Record<string, any>>(rows.map((s: Record<string, any>) => [s.shop_id, s]))
  return ids.flatMap((id) => {
    const s = byId.get(id)
    return s ? [publicShopSummary(s)] : []
  })
}

export async function insertBranchVerificationLog(entry: {
  staffId: string
  companyId: string
  shopId: string
  shopName: string
  context: string
  verified: boolean
  distanceM: number
  permittedRadiusM: number
  accuracyM: number | null
  latitude: number
  longitude: number
  occurredAt: string
  date: string
}) {
  await must(
    db.from('branch_location_verifications').insert({
      staff_id: entry.staffId,
      company_id: entry.companyId,
      shop_id: entry.shopId,
      shop_name: entry.shopName,
      context: normalizeBranchContext(entry.context, 'standalone'),
      verified: entry.verified,
      distance_m: entry.distanceM,
      permitted_radius_m: entry.permittedRadiusM,
      gps_accuracy: entry.accuracyM,
      latitude: entry.latitude,
      longitude: entry.longitude,
      occurred_at: entry.occurredAt,
      date: entry.date,
    }),
  )
}

export async function upsertUnmappedShopProposal(entry: {
  shopId: string
  companyId: string
  staffId: string
  latitude: number
  longitude: number
  accuracyM: number | null
  now: Date
}) {
  try {
    await applyChange([
      {
        table: 'shop_location_proposals',
        op: 'upsert',
        conflict: ['shop_id', 'staff_id'],
        row: {
          shop_id: entry.shopId,
          company_id: entry.companyId,
          staff_id: entry.staffId,
          latitude: entry.latitude,
          longitude: entry.longitude,
          accuracy_m: Math.max(0, Math.round(entry.accuracyM ?? 0)),
          distance_from_current_m: null,
          status: 'pending',
          proposed_at: entry.now.toISOString(),
          decided_by: null,
          decided_at: null,
        },
      },
    ])
  } catch (err) {
    console.error('could not upsert unmapped shop location proposal', entry.shopId, entry.staffId, err)
  }
}

/**
 * Resolves an existing active shop (including OSM-imported shops with blank town/area
 * so no mapped shop geofence can be bypassed by re-typing its name manually), or
 * creates a new unmapped shop in `public.shops` and links it to `employee_shops` if `< 7`.
 */
// deno-lint-ignore no-explicit-any
export async function resolveOrCreateManualShop(params: {
  companyId: string
  staffId: string
  actorName: string
  manualShop: unknown
  defaultGeofenceRadius?: number | null
  hasValidGps?: boolean
  position?: { latitude: number | null; longitude: number | null } | null
}): Promise<Record<string, any>> {
  // deno-lint-ignore no-explicit-any
  const parsed = parseManualBranchInput(params.manualShop) as any
  if (parsed.error) {
    throw new ApiError(400, parsed.error, {
      verified: false,
      code: 'invalid-manual-branch',
      errors: { shop: parsed.error },
    })
  }
  const value = parsed.value as {
    shopName: string
    town: string
    area: string
    address: string
  }

  const firstWord = value.shopName.split(' ')[0].replace(/[%_\\]/g, '\\$&')
  const escapedExact = value.shopName.replace(/[%_\\]/g, '\\$&')
  const candidates = await found(
    db.from('shops')
      .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
      .eq('company_id', params.companyId)
      .eq('status', 'active')
      .ilike('shop_name', `${firstWord}%`),
  )
  const existing = findMatchingExistingShop(candidates, value, params.position ?? null)
  if (existing) {
    return existing
  }

  // Require valid phone GPS before creating a brand-new shop so failed GPS attempts never leave orphan shops.
  if (params.hasValidGps === false) {
    const permittedRadiusM = resolvePermittedRadius(null, {
      defaultGeofenceRadius: params.defaultGeofenceRadius,
    })
    throw new ApiError(
      400,
      "Could not read your phone's GPS coordinates. Turn on Location Services and try again.",
      {
        verified: false,
        code: 'gps-unavailable',
        permittedRadiusM,
      },
    )
  }

  const exactAllStatuses = await found(
    db.from('shops')
      .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
      .eq('company_id', params.companyId)
      .ilike('shop_name', escapedExact),
  )
  const inactiveMatch = exactAllStatuses.find(
    // deno-lint-ignore no-explicit-any
    (r: Record<string, any>) =>
      String(r.shop_name ?? '').trim().toLowerCase() === value.shopName.toLowerCase() &&
      String(r.town ?? '').trim().toLowerCase() === value.town.toLowerCase() &&
      String(r.area ?? '').trim().toLowerCase() === value.area.toLowerCase(),
  )
  if (inactiveMatch) {
    if (inactiveMatch.status !== 'active') {
      await applyChange([
        { table: 'shops', op: 'update', match: { shop_id: inactiveMatch.shop_id }, row: { status: 'active' } },
      ])
      inactiveMatch.status = 'active'
    }
    return inactiveMatch
  }

  const companyRow = await must(
    db.from('companies').select('staff_id_prefix').eq('id', params.companyId).maybeSingle(),
  )
  const companyPrefix =
    String(companyRow?.staff_id_prefix || params.companyId)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .slice(0, 8) || 'cmp'
  const randomHex = crypto.randomUUID().replace(/-/g, '').slice(0, 10)
  const shopId = `shop-${companyPrefix}-manual-${randomHex}`
  const defaultRadius = resolvePermittedRadius(null, {
    defaultGeofenceRadius: params.defaultGeofenceRadius,
  })
  const nowIso = new Date().toISOString()

  const newShopRow = {
    shop_id: shopId,
    company_id: params.companyId,
    shop_name: value.shopName,
    town: value.town,
    area: value.area,
    address: value.address,
    latitude: null,
    longitude: null,
    location_source: null,
    geofence_radius: defaultRadius,
    status: 'active',
    source: 'Employee manual entry',
    created_by: params.actorName || params.staffId,
    created_at: nowIso,
  }

  try {
    await applyChange(
      [{ table: 'shops', op: 'insert', row: newShopRow }],
      {
        source: 'Branch Verification',
        action: 'Shop created (employee manual entry)',
        category: 'Shifts & Shops',
        actorName: params.actorName || params.staffId,
        actorRole: 'Employee',
        companyIds: [params.companyId],
        affected: shopFromRow(newShopRow).displayName,
        description: `Added manually by ${params.actorName || params.staffId} (${params.staffId}) during field branch verification. Live GPS sent to HR for confirmation.`,
      },
    )
  } catch (error) {
    if (error instanceof ApiError && error.extra?.code === 'conflict') {
      const racedRows = await found(
        db.from('shops')
          .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
          .eq('company_id', params.companyId)
          .ilike('shop_name', escapedExact),
      )
      const raced = findMatchingExistingShop(racedRows, value)
      if (raced) return raced
    }
    throw error
  }

  return newShopRow
}

export async function linkShopToEmployeeListIfRoom(params: {
  staffId: string
  companyId: string
  shopId: string
  actorName: string
  nowIso: string
}): Promise<boolean> {
  try {
    const existingList = await found(
      db.from('employee_shops').select('shop_id, position').eq('staff_id', params.staffId).order('position'),
    )
    // deno-lint-ignore no-explicit-any
    const alreadyLinked = existingList.some((r: Record<string, any>) => r.shop_id === params.shopId)
    if (alreadyLinked || existingList.length >= 7) {
      return alreadyLinked
    }
    const nextPos =
      existingList.length > 0
        // deno-lint-ignore no-explicit-any
        ? Math.max(...existingList.map((r: Record<string, any>) => Number(r.position) || 0)) + 1
        : 1
    if (nextPos < 1 || nextPos > 7) return false
    const ops: unknown[] = [
      {
        table: 'employee_shops',
        op: 'insert',
        row: {
          staff_id: params.staffId,
          shop_id: params.shopId,
          company_id: params.companyId,
          position: nextPos,
          assigned_at: params.nowIso,
          assigned_by: params.actorName || params.staffId,
        },
      },
    ]
    if (nextPos === 1) {
      ops.push({
        table: 'employees',
        op: 'update',
        match: { staff_id: params.staffId },
        row: { assigned_shop_id: params.shopId },
      })
    }
    await applyChange(ops)
    return true
  } catch (err) {
    console.warn('non-fatal employee_shops link skipped for manual shop', params.staffId, params.shopId, err)
    return false
  }
}

/**
 * When a selected branch fails with `outside-branch-radius`, checks:
 *  1. Whether the employee is physically inside another active branch of the SAME retail chain
 *     (e.g. HR/employee picked "China Mall" Amasaman while standing at "China Mall Spintex"),
 *     and if so auto-switches to that verified branch;
 *  2. Otherwise returns up to 3 nearby mapped company shops within 600 m so the UI can offer 1-tap selection.
 */
// deno-lint-ignore no-explicit-any
export async function resolveChainSwitchOrNearby(params: {
  companyId: string
  // deno-lint-ignore no-explicit-any
  shop: Record<string, any>
  // deno-lint-ignore no-explicit-any
  evaluation: Record<string, any>
  position: { latitude: number; longitude: number; accuracy: number | null }
  // deno-lint-ignore no-explicit-any
  monitoringSettings: Record<string, any> | null
  allowChainAutoSwitch?: boolean
}) {
  const { companyId, position, monitoringSettings, allowChainAutoSwitch = true } = params
  let shop = params.shop
  let evaluation = params.evaluation
  let autoMatchedBranch = false
  // deno-lint-ignore no-explicit-any
  let nearbyBranches: Array<Record<string, any>> = []

  if (evaluation.code !== 'outside-branch-radius') {
    return { shop, evaluation, autoMatchedBranch, nearbyBranches }
  }

  try {
    if (allowChainAutoSwitch) {
      const firstWord = String(shop.shop_name ?? '')
        .trim()
        .split(/\s+/)[0]
        ?.replace(/[%_\\]/g, '\\$&')
      if (firstWord && firstWord.length >= 3) {
        const sameBrandCandidates = await found(
          db.from('shops')
            .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
            .eq('company_id', companyId)
            .eq('status', 'active')
            .ilike('shop_name', `${firstWord}%`),
        )
        // deno-lint-ignore no-explicit-any
        const hit = findSameChainVerifiedBranch(sameBrandCandidates, shop, position, monitoringSettings) as any
        if (hit?.shop && hit?.evaluation?.ok) {
          shop = hit.shop
          evaluation = hit.evaluation
          autoMatchedBranch = true
          return { shop, evaluation, autoMatchedBranch, nearbyBranches }
        }
      }
    }

    const latDelta = 0.008 // ~880 m bounding box
    const lngDelta = 0.008
    const bboxRows = await found(
      db.from('shops')
        .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
        .eq('company_id', companyId)
        .eq('status', 'active')
        .gte('latitude', position.latitude - latDelta)
        .lte('latitude', position.latitude + latDelta)
        .gte('longitude', position.longitude - lngDelta)
        .lte('longitude', position.longitude + lngDelta)
        .limit(25),
    )
    // deno-lint-ignore no-explicit-any
    nearbyBranches = findNearbyCompanyBranches(bboxRows, position, {
      excludeShopId: shop.shop_id,
      maxDistanceM: 600,
      limit: 3,
      monitoringSettings,
    }) as Array<Record<string, any>>
  } catch (err) {
    console.warn('chain/nearby branch lookup skipped', companyId, shop?.shop_id, err)
  }

  return { shop, evaluation, autoMatchedBranch, nearbyBranches }
}

export const publicRoutes = new Hono()

/** The server clock, so a workplace display can correct its own. */
publicRoutes.get('/public/time', (c) => c.json({ now: new Date().toISOString() }))

/** Live QR display settings and active/expiry state for an active workplace tablet/screen. */
publicRoutes.get('/public/display-state/:id', async (c) => {
  await rateLimit(`display-state:ip:${clientIp(c)}`, ...LIMITS.displayState)
  const [d, settings] = await Promise.all([
    activeDisplay(c.req.param('id')),
    loadSettings(),
  ])
  return c.json({
    now: new Date().toISOString(),
    active: Boolean(d && !d.expired),
    expired: Boolean(d?.expired),
    expiresAt: d?.expiresAt ?? null,
    codeStepSeconds: settings.displayQr.codeStepSeconds,
    passMinutes: settings.displayQr.passMinutes,
    name: d?.name ?? null,
    companyName: SHARED_DISPLAY_COMPANIES_LABEL,
  })
})

/**
 * Turn a device into a workplace display with the one-time link HR created.
 * Each use issues a new secret, so a display set up again replaces the old one.
 */
publicRoutes.post('/displays/claim', async (c) => {
  await rateLimit(`display-claim:ip:${clientIp(c)}`, ...LIMITS.displayClaim)
  const body = await readJson(c)
  const token = typeof body.token === 'string' && /^[A-Za-z0-9_-]{20,100}$/.test(body.token) ? body.token : null
  const hash = token ? await sha256Hex(token) : null
  const display = hash
    ? await must(db.from('workplace_displays').select('*').eq('setup_token_hash', hash).maybeSingle())
    : null
  if (!display || display.status !== 'active' || !display.setup_expires_at || Date.parse(display.setup_expires_at) <= Date.now()) {
    throw new ApiError(410, 'This setup link has expired or was already used. Ask HR for a new one.')
  }
  if (display.expires_at && Date.parse(display.expires_at) <= Date.now()) {
    throw new ApiError(410, DISPLAY_EXPIRED, { code: 'site-display-expired' })
  }
  const now = new Date().toISOString()
  const claimed = await must(
    db.from('workplace_displays')
      .update({ setup_token_hash: null, setup_expires_at: null, paired_at: now })
      .eq('id', display.id)
      .eq('setup_token_hash', hash)
      .eq('status', 'active')
      .gt('setup_expires_at', now)
      .select('id'),
  )
  if (!claimed?.length) {
    throw new ApiError(404, 'This setup link has expired or was already used. Ask HR for a new one.')
  }

  const secret = randomToken()
  try {
    await applyChange([
      { table: 'display_secrets', op: 'upsert', conflict: ['display_id'], row: { display_id: display.id, secret, created_at: now } },
    ], {
      source: 'Workplace displays',
      action: 'Workplace display set up',
      category: 'System Settings',
      actorName: 'Display device',
      companyIds: [...SHARED_DISPLAY_COMPANY_IDS],
      affected: display.name,
      description: `A device was set up as the shared QR display "${display.name}" (${SHARED_DISPLAY_COMPANIES_LABEL}). Any device set up for it before stops working.`,
    })
  } catch (error) {
    await db.from('workplace_displays')
      .update({ setup_token_hash: hash, setup_expires_at: display.setup_expires_at, paired_at: display.paired_at })
      .eq('id', display.id)
    throw error
  }
  const [ready, settings] = await Promise.all([
    activeDisplay(display.id),
    loadSettings(),
  ])
  return c.json({
    displayId: display.id,
    name: display.name,
    companyId: display.company_id,
    companyName: ready?.companyName ?? SHARED_DISPLAY_COMPANIES_LABEL,
    secret,
    expiresAt: display.expires_at ?? null,
    codeStepSeconds: settings.displayQr.codeStepSeconds,
    passMinutes: settings.displayQr.passMinutes,
  })
})

/** Swap a fresh code from a workplace display for a pass the check-in page keeps. */
publicRoutes.post('/attendance/site-pass', async (c) => {
  await rateLimit(`site-pass:ip:${clientIp(c)}`, ...LIMITS.sitePass)
  const body = await readJson(c)
  const cleanCode = extractSiteCode(body.code)
  const code = parseSiteCode(cleanCode)
  const [display, settings] = await Promise.all([
    code ? activeDisplay(code.displayId) : Promise.resolve(null),
    loadSettings(),
  ])
  if (!display) throw new ApiError(400, 'This QR code is not a workplace check-in code.', { code: 'site-invalid' })
  if (display.expired) throw new ApiError(410, DISPLAY_EXPIRED, { code: 'site-display-expired' })
  const nowMs = Date.now()
  const result = await checkSiteCode(cleanCode, display.secret, nowMs, settings.displayQr.codeStepSeconds)
  if (result === 'invalid') throw new ApiError(400, 'This QR code is not a workplace check-in code.', { code: 'site-invalid' })
  if (result === 'expired') throw new ApiError(410, 'This QR code has expired. Scan the code on the screen again.', { code: 'site-expired' })
  const displayExpiresMs = display.expiresAt ? Date.parse(display.expiresAt) : null
  const { pass, expiresAt } = await makeSitePass(
    display.id,
    display.secret,
    nowMs,
    settings.displayQr.passMinutes,
    displayExpiresMs,
  )
  return c.json({
    pass,
    expiresAt,
    siteName: display.name,
    companyId: display.companyId,
    companyName: SHARED_DISPLAY_COMPANIES_LABEL,
    displayExpiresAt: display.expiresAt ?? null,
  })
})

/** Active shops for the registration form and branch selector. Raw coordinates stay on the server. */
publicRoutes.get('/public/shops', async (c) => {
  await rateLimit(`shops:ip:${clientIp(c)}`, ...LIMITS.shops)
  const companyId = c.req.query('companyId')
  if (!companyId) throw new ApiError(400, 'Choose a company first.')
  const shops = await allRows(
    'shops',
    ['shop_name', 'shop_id'],
    // deno-lint-ignore no-explicit-any
    (q: any) => q.eq('company_id', companyId).eq('status', 'active'),
  )
  return c.json({
    shops: shops.map((s) => ({
      shopId: s.shop_id,
      companyId: s.company_id,
      shopName: s.shop_name,
      town: s.town,
      area: s.area,
      address: s.address,
      locationLabel: s.location_label ?? '',
      hasLocation: s.latitude != null && s.longitude != null,
      geofenceRadius: s.geofence_radius ?? DEFAULT_BRANCH_RADIUS_M,
    })),
  })
})

publicRoutes.post('/employees/register', async (c) => {
  await rateLimit(`register:ip:${clientIp(c)}`, ...LIMITS.register)
  const body = await readJson(c)

  // deno-lint-ignore no-explicit-any
  const parsed = parseRegistration(body) as any
  if (parsed.errors) throw invalid(parsed.errors)
  const form = parsed.value

  // Validate photo format, company existence, and picked shops BEFORE hitting Rekognition or Storage.
  faceSample(body)
  const company = await must(db.from('companies').select('id').eq('id', form.companyId).maybeSingle())
  if (!company) throw new ApiError(409, 'Unknown company')
  if (form.shopIds.length) {
    const known = await found(
      db.from('shops').select('shop_id').in('shop_id', form.shopIds).eq('company_id', form.companyId).eq('status', 'active'),
    )
    if (known.length !== form.shopIds.length) {
      throw invalid({ shop: 'Choose shops from your company’s shop list.' })
    }
  }

  const face = await enrolNewFace(body, form.companyId)
  const employee = await registerEmployee(form, face)

  return c.json({
    staffId: employee.staff_id,
    status: employee.status,
    companyId: employee.company_id,
    companyName: employee.company_name,
    fullName: employee.full_name,
    position: employee.position,
    paymentMethod: employee.payment_method,
    assignedShopId: employee.assigned_shop_id,
    assignedShopIds: await shopListOf(employee.staff_id as string),
    registeredAt: employee.registered_at,
  }, 201)
})

async function findEmployee(staffId: string | null) {
  if (!staffId) return null
  return await must(
    db.from('employees')
      .select('staff_id, company_id, company_name, full_name, phone, position, status, assigned_shop_id')
      .eq('staff_id', staffId)
      .maybeSingle(),
  )
}

async function eventsToday(staffId: string, date: string) {
  return await found(
    db.from('attendance_events').select('type, occurred_at').eq('employee_id', staffId).eq('date', date),
  )
}

async function isHoliday(date: string) {
  const custom = await found(db.from('holidays').select('date, name'))
  return Boolean(holidayNameFor(date, custom))
}

async function failedAttemptsToday(staffId: string, date: string) {
  const row = await must(
    db.from('face_attempts').select('failed').eq('employee_id', staffId).eq('date', date).maybeSingle(),
  )
  return row?.failed ?? 0
}

/** Where an employee stands at the kiosk today, under the hours and rules in Settings. */
async function kioskDay(
  employee: { staff_id: string; full_name: string; status: string; company_id: string; position: string },
  now: Date,
  site: Site | null,
) {
  const date = accraDateKey(now)
  const [events, failed, holiday, settings] = await Promise.all([
    eventsToday(employee.staff_id, date),
    failedAttemptsToday(employee.staff_id, date),
    isHoliday(date),
    loadSettings(),
  ])
  const hours = hoursInForce(settings, employee.company_id, date)
  const rules = attendanceRulesInForce(settings, date)
  const gate = attendanceGate({
    fullName: employee.full_name,
    status: employee.status,
    eventTypes: events.map((e) => e.type),
    now,
    holiday,
    hours,
    rules,
    site,
    companyId: employee.company_id,
    // Field staff work at shops, which have no display; live tracking covers them.
    siteRequired: Boolean(settings.workplaceCodeRequired[employee.company_id]) && !needsShopList(employee.position),
  })
  return { date, events, failed, gate, hours, rules, settings, dayOff: !isWorkingDay(now, { holiday, hours }) }
}

/** Only what the kiosk needs before a face scan: no photo and no contact details. */
publicRoutes.get('/attendance/lookup/:staffId', async (c) => {
  await rateLimit(`lookup:ip:${clientIp(c)}`, ...LIMITS.lookup)
  const employee = await findEmployee(normalizeStaffId(c.req.param('staffId')))
  if (!employee) throw new ApiError(404, NOT_FOUND)

  const site = await siteFromPass(c.req.query('pass'))
  const { failed, gate } = await kioskDay(employee, new Date(), site)
  return c.json({
    siteName: site?.name ?? null,
    staffId: employee.staff_id,
    fullName: employee.full_name,
    companyName: employee.company_name,
    nextAction: gate.nextAction,
    windowStatus: gate.windowStatus,
    blockedReason: gate.blockedReason,
    attemptsLeft: Math.max(MAX_FACE_ATTEMPTS - failed, 0),
  })
})

/** Branch verification context for Sales Reps, Merchandisers ("Mechanizers"), and Supervisors. */
publicRoutes.get('/attendance/branch-context/:staffId', async (c) => {
  await rateLimit(`lookup:ip:${clientIp(c)}`, ...LIMITS.lookup)
  const employee = await findEmployee(normalizeStaffId(c.req.param('staffId')))
  if (!employee) throw new ApiError(404, NOT_FOUND)
  if (!isEmployeeActive(employee)) {
    throw new ApiError(409, 'This Staff ID is inactive. Please contact HR.', { code: 'inactive' })
  }

  const [site, settings, assignedShops] = await Promise.all([
    siteFromPass(c.req.query('pass')),
    loadSettings(),
    assignedShopSummaries(employee.staff_id, employee.company_id, [employee.assigned_shop_id as string | null]),
  ])

  return c.json({
    staffId: employee.staff_id,
    fullName: employee.full_name,
    companyId: employee.company_id,
    companyName: employee.company_name,
    position: employee.position,
    category: categoryForPosition(employee.position),
    requiresBranchVerification: !site && needsShopList(employee.position) && settings.monitoring.gpsRequired !== false,
    defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
    assignedShops,
  })
})

/** Server-enforced smartphone GPS vs branch coordinates & permitted radius verification. */
publicRoutes.post('/attendance/verify-branch', async (c) => {
  await rateLimit(`verify-branch:ip:${clientIp(c)}`, ...LIMITS.verifyBranchByIp)
  const body = await readJson(c)
  const staffId = normalizeStaffId(body.staffId)
  if (staffId) await rateLimit(`verify-branch:staff:${staffId}`, ...LIMITS.verifyBranchByStaff)

  const employee = await findEmployee(staffId)
  if (!employee) throw new ApiError(404, NOT_FOUND)
  if (!isEmployeeActive(employee)) {
    throw new ApiError(409, 'This Staff ID is inactive. Please contact HR.', { code: 'inactive' })
  }

  const rawLat = parseCoord(body.latitude)
  const rawLng = parseCoord(body.longitude)
  const parsedAccuracy = parseAccuracy(body.accuracy)
  const hasValidCoords = isValidGpsCoords(rawLat, rawLng)

  const shopId = typeof body.shopId === 'string' ? body.shopId.trim().slice(0, 200) : ''
  const hasManualShop = body.manualShop !== undefined && body.manualShop !== null
  if (!shopId && !hasManualShop) {
    throw new ApiError(400, 'Select a branch to verify your location.', {
      verified: false,
      code: 'missing-branch',
    })
  }

  const settings = await loadSettings()
  // deno-lint-ignore no-explicit-any
  let shop: Record<string, any> | null = null
  if (hasManualShop) {
    shop = await resolveOrCreateManualShop({
      companyId: employee.company_id,
      staffId: employee.staff_id,
      actorName: employee.full_name,
      manualShop: body.manualShop,
      defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
      hasValidGps: hasValidCoords,
      position: hasValidCoords ? { latitude: rawLat, longitude: rawLng } : null,
    })
  } else {
    shop = await must(
      db.from('shops')
        .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
        .eq('shop_id', shopId)
        .eq('company_id', employee.company_id)
        .eq('status', 'active')
        .maybeSingle(),
    )
    if (!shop) {
      throw new ApiError(404, 'Selected branch was not found in your company directory.', {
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
  // deno-lint-ignore no-explicit-any
  let nearbyBranches: Array<Record<string, any>> = []
  if (evaluation.code === 'outside-branch-radius' && hasValidCoords && rawLat != null && rawLng != null) {
    const resolved = await resolveChainSwitchOrNearby({
      companyId: employee.company_id,
      shop,
      evaluation,
      position: { latitude: rawLat, longitude: rawLng, accuracy: parsedAccuracy },
      monitoringSettings: settings.monitoring,
      allowChainAutoSwitch: !hasManualShop,
    })
    shop = resolved.shop
    // deno-lint-ignore no-explicit-any
    evaluation = resolved.evaluation as any
    autoMatchedBranch = resolved.autoMatchedBranch
    nearbyBranches = resolved.nearbyBranches
  }

  const now = new Date()
  const todayDate = accraDateKey(now)
  const normalizedContext = normalizeBranchContext(body.context, 'standalone')

  if (evaluation.code === 'verified-unmapped-captured' && hasValidCoords && rawLat != null && rawLng != null) {
    await upsertUnmappedShopProposal({
      shopId: shop.shop_id,
      companyId: employee.company_id,
      staffId: employee.staff_id,
      latitude: rawLat,
      longitude: rawLng,
      accuracyM: evaluation.accuracyM,
      now,
    })
  }

  if (
    (evaluation.code === 'verified' ||
      evaluation.code === 'verified-near-branch' ||
      evaluation.code === 'verified-unmapped-captured' ||
      evaluation.code === 'outside-branch-radius') &&
    rawLat != null &&
    rawLng != null &&
    evaluation.distanceM != null
  ) {
    await insertBranchVerificationLog({
      staffId: employee.staff_id,
      companyId: employee.company_id,
      shopId: shop.shop_id,
      shopName: shop.shop_name,
      context: normalizedContext,
      verified: evaluation.verified,
      distanceM: evaluation.distanceM,
      permittedRadiusM: evaluation.permittedRadiusM,
      accuracyM: evaluation.accuracyM,
      latitude: rawLat,
      longitude: rawLng,
      occurredAt: now.toISOString(),
      date: todayDate,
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

  let addedToAssignedShops = false
  if (
    (body.manualShop != null || autoMatchedBranch) &&
    body.addToAssignedShops !== false &&
    needsShopList(employee.position)
  ) {
    addedToAssignedShops = await linkShopToEmployeeListIfRoom({
      staffId: employee.staff_id,
      companyId: employee.company_id,
      shopId: shop.shop_id,
      actorName: employee.full_name || employee.staff_id,
      nowIso: now.toISOString(),
    })
  }

  try {
    await bridgeVerificationGpsToTracker(
      makeTrackerBridgeDeps(employee.company_id, settings),
      {
        staffId: employee.staff_id,
        companyId: employee.company_id,
        date: todayDate,
        now,
        requireFacePassed: false,
        position: {
          latitude: rawLat,
          longitude: rawLng,
          accuracy: parsedAccuracy,
          isMock: body.isMock,
        },
      },
    )
  } catch (error) {
    console.error('could not bridge branch verification gps to live tracker', employee.staff_id, error)
  }

  const { branchPass, expiresAt } = await makeBranchPass(
    {
      staffId: employee.staff_id,
      shopId: shop.shop_id,
      distanceM: evaluation.distanceM!,
      permittedRadiusM: Math.max(evaluation.permittedRadiusM, evaluation.distanceM ?? 0),
      nowMs: now.getTime(),
    },
    branchPassSecret(),
  )

  // deno-lint-ignore no-explicit-any
  const evalAny = evaluation as any

  if (normalizedContext === 'standalone') {
    const companyPhone = String(settings.companies?.[employee.company_id]?.phone ?? '')
    later(
      dispatchPlannedSmsNotifications(
        planVerificationEventSms({
          prefs: settings.smsNotifications,
          companyPhone,
          employee,
          kind: 'branch-location',
          code: evaluation.code,
          shopName: shop.shop_name,
          distanceM: evaluation.distanceM,
          occurredAt: now.toISOString(),
        }),
      ),
    )
  }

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

const EXPIRED_LINK = 'This verification link has expired or was already used.'

async function openCheck(tokenText: string) {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(tokenText)) throw new ApiError(410, EXPIRED_LINK)
  const hash = await sha256Hex(tokenText)
  const row = await must(
    db.from('verification_tokens')
      .select('event_id, expires_at, used_at, verification_events(employee_id, company_id, shop_id, date, verification_number, latitude, longitude, gps_accuracy)')
      .eq('token_hash', hash)
      .maybeSingle(),
  )
  if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) throw new ApiError(410, EXPIRED_LINK)
  const event = row.verification_events as unknown as {
    employee_id: string
    company_id: string
    shop_id: string | null
    date: string
    verification_number: number
    latitude: number | null
    longitude: number | null
    gps_accuracy: number | null
  }
  return { hash, eventId: row.event_id, expiresAt: row.expires_at, event }
}

// deno-lint-ignore no-explicit-any
function makeTrackerBridgeDeps(defaultCompanyId: string, settings: any) {
  return {
    findOpenSession: async (staffId: string, dateKey: string) =>
      await must(
        db
          .from('tracking_sessions')
          .select('id, staff_id, company_id, date, clock_in_at, clock_out_at, closes_at, status')
          .eq('staff_id', staffId)
          .eq('date', dateKey)
          .eq('status', 'open')
          .maybeSingle(),
      ),
    ensureOpenSession: async ({
      staffId,
      companyId,
      date: dateKey,
      now: nowDate,
    }: {
      staffId: string
      companyId?: string
      date: string
      now: Date
    }) => {
      const cid = companyId || defaultCompanyId
      if (!cid) return null
      const hours = hoursInForce(settings, cid, dateKey)
      const rules = attendanceRulesInForce(settings, dateKey)
      const scheduledCloses = sessionClosesAt(dateKey, hours, rules)
      const fallbackCloses = new Date(nowDate.getTime() + 2 * 3600_000).toISOString()
      const closesAt =
        Date.parse(scheduledCloses) > nowDate.getTime() + 60_000 ? scheduledCloses : fallbackCloses

      const existing = await must(
        db
          .from('tracking_sessions')
          .select('id, staff_id, company_id, date, clock_in_at, clock_out_at, closes_at, status, closed_reason')
          .eq('staff_id', staffId)
          .eq('date', dateKey)
          .maybeSingle(),
      )
      if (existing) {
        // Never reopen a session that was closed by clock-out, face lockout, or deactivation.
        if (
          existing.status === 'closed' &&
          (existing.closed_reason === 'clock-out' ||
            existing.closed_reason === 'face-lockout' ||
            existing.closed_reason === 'deactivated')
        ) {
          return null
        }
        const nextClockIn =
          Date.parse(existing.clock_in_at) <= nowDate.getTime()
            ? existing.clock_in_at
            : new Date(nowDate.getTime() - 1000).toISOString()
        const nextClosesAt =
          Date.parse(existing.closes_at) > nowDate.getTime() + 60_000 ? existing.closes_at : closesAt
        const updated = await db
          .from('tracking_sessions')
          .update({
            status: 'open',
            clock_in_at: nextClockIn,
            clock_out_at: null,
            closed_at: null,
            closed_reason: null,
            closes_at: nextClosesAt,
          })
          .eq('id', existing.id)
          .select('id, staff_id, company_id, date, clock_in_at, clock_out_at, closes_at, status')
          .maybeSingle()
        return updated.error ? null : updated.data
      }

      // Only auto-create a `tracking_sessions` row when the employee has already checked in today
      // (e.g. via QR display or HR), so pre-check-in branch verification leaves the `(staff_id, date)`
      // slot free for `openTrackingSession` to issue the phone's trackingToken at clock-in.
      const todayEvents = await found(
        db.from('attendance_events').select('type').eq('employee_id', staffId).eq('date', dateKey),
      )
      const hasCheckIn = todayEvents.some((e: { type: string }) => e.type === 'check-in')
      const hasEnded = todayEvents.some((e: { type: string }) => e.type === 'check-out' || e.type === 'face-lockout')
      if (!hasCheckIn || hasEnded) return null

      const tokenHash = await sha256Hex(randomToken(32))
      const inserted = await db
        .from('tracking_sessions')
        .insert({
          staff_id: staffId,
          company_id: cid,
          date: dateKey,
          clock_in_at: new Date(nowDate.getTime() - 1000).toISOString(),
          closes_at: closesAt,
          token_hash: tokenHash,
          status: 'open',
        })
        .select('id, staff_id, company_id, date, clock_in_at, clock_out_at, closes_at, status')
        .maybeSingle()
      return inserted.error ? null : inserted.data
    },
    upsertTrackingLatest: async ({
      staffId,
      companyId,
      date: dateKey,
      latitude,
      longitude,
      accuracy,
      recorded_at,
    }: {
      staffId: string
      companyId?: string
      date: string
      latitude: number
      longitude: number
      accuracy: number | null
      recorded_at: string
    }) => {
      const cid = companyId || defaultCompanyId
      if (!cid) return
      const closedRow = await must(
        db.from('tracking_sessions').select('status').eq('staff_id', staffId).eq('date', dateKey).maybeSingle(),
      )
      const sessionStatus = closedRow?.status === 'closed' ? 'closed' : 'open'
      await must(
        db.from('tracking_latest').upsert(
          {
            staff_id: staffId,
            company_id: cid,
            date: dateKey,
            latitude,
            longitude,
            accuracy,
            recorded_at,
            session_status: sessionStatus,
            updated_at: recorded_at,
          },
          { onConflict: 'staff_id' },
        ),
      )
    },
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
    recordPoints: async ({
      sessionId,
      points,
      flags,
      latest,
    }: {
      sessionId: string
      points: unknown
      flags: unknown
      latest: unknown
    }) =>
      await rpc<number>('record_points', {
        p_session: sessionId,
        p_points: points,
        p_flags: flags,
        p_latest: latest,
      }),
  }
}

/** What the SMS link page shows. */
// deno-lint-ignore no-explicit-any
async function getVerifyCheck(c: any) {
  await rateLimit(`verify:ip:${clientIp(c)}`, ...LIMITS.verify)
  const check = await openCheck(c.req.param('token'))
  const [employee, settings] = await Promise.all([
    found(
      db.from('employees')
        .select('full_name, status, company_id, assigned_shop_id')
        .eq('staff_id', check.event.employee_id)
        .single(),
    ),
    loadSettings(),
  ])
  if (employee.status !== 'ACTIVE') throw new ApiError(410, EXPIRED_LINK)
  const companyId = (employee.company_id as string) || check.event.company_id
  const assignedShops = await assignedShopSummaries(check.event.employee_id, companyId, [
    check.event.shop_id,
    employee.assigned_shop_id as string | null,
  ])
  return c.json({
    fullName: employee.full_name,
    companyId,
    verificationNumber: check.event.verification_number,
    checksPerDay: settings.monitoring.checksPerDay,
    expiresAt: check.expiresAt,
    faceRequired: settings.monitoring.faceRequired,
    gpsRequired: settings.monitoring.gpsRequired,
    defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
    assignedShops,
  })
}

/**
 * Live GPS capture as soon as the worker opens `/verify/:token` (before face scan),
 * or when clicking Verify Location against a selected `shopId` / `manualShop`, WITHOUT spending `used_at`.
 */
// deno-lint-ignore no-explicit-any
async function pingVerifyCheck(c: any) {
  await rateLimit(`verify:ip:${clientIp(c)}`, ...LIMITS.verify)
  const check = await openCheck(c.req.param('token'))
  const [employee, settings] = await Promise.all([
    must(
      db
        .from('employees')
        .select('full_name, status, company_id, position')
        .eq('staff_id', check.event.employee_id)
        .maybeSingle(),
    ),
    loadSettings(),
  ])
  if (!employee || employee.status !== 'ACTIVE') throw new ApiError(410, EXPIRED_LINK)

  const body = await readJson(c)
  const companyId = (employee.company_id as string) || check.event.company_id
  const rawShopId = typeof body.shopId === 'string' ? body.shopId.trim().slice(0, 200) : ''
  const hasManualShop = body.manualShop !== undefined && body.manualShop !== null
  const rawLat = parseCoord(body.latitude)
  const rawLng = parseCoord(body.longitude)
  const hasValidCoords = isValidGpsCoords(rawLat, rawLng)
  const accuracy = parseAccuracy(body.accuracy)

  if (!rawShopId && !hasManualShop && !hasValidCoords) {
    throw new ApiError(400, 'Valid live GPS coordinates are required.')
  }

  // deno-lint-ignore no-explicit-any
  let shop: Record<string, any> | null = null
  if (hasManualShop) {
    shop = await resolveOrCreateManualShop({
      companyId,
      staffId: check.event.employee_id,
      actorName: (employee.full_name as string) || check.event.employee_id,
      manualShop: body.manualShop,
      defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
      hasValidGps: hasValidCoords,
    })
  } else if (rawShopId) {
    shop = await must(
      db.from('shops')
        .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
        .eq('shop_id', rawShopId)
        .eq('company_id', companyId)
        .eq('status', 'active')
        .maybeSingle(),
    )
    if (!shop) {
      throw new ApiError(404, 'Selected branch was not found in your company directory.', {
        verified: false,
        code: 'unknown-branch',
      })
    }
  }

  if (hasValidCoords) {
    await applyChange([
      {
        table: 'verification_events',
        op: 'update',
        match: { event_id: check.eventId },
        row: {
          latitude: rawLat,
          longitude: rawLng,
          gps_accuracy: accuracy,
        },
      },
    ])
  }

  const nowDate = new Date()
  const checkDate = check.event.date ?? accraDateKey(nowDate)
  let bridged = false
  if (hasValidCoords) {
    try {
      const outcome = await bridgeVerificationGpsToTracker(
        makeTrackerBridgeDeps(companyId, settings),
        {
          staffId: check.event.employee_id,
          companyId,
          date: checkDate,
          now: nowDate,
          requireFacePassed: false,
          position: {
            latitude: rawLat,
            longitude: rawLng,
            accuracy: body.accuracy,
            isMock: body.isMock,
          },
        },
      )
      bridged = outcome.bridged
    } catch (error) {
      console.error('could not bridge sms ping gps to live tracker', check.eventId, error)
    }
  }

  if (shop) {
    const evaluation = evaluateBranchLocation({
      position: {
        latitude: (hasValidCoords ? rawLat : null) as number,
        longitude: (hasValidCoords ? rawLng : null) as number,
        accuracy,
      },
      shop,
      monitoringSettings: settings.monitoring,
      allowUnmappedCapture: true,
      useRangeVerification: true,
    })

    if (evaluation.code === 'verified-unmapped-captured' && hasValidCoords && rawLat != null && rawLng != null) {
      await upsertUnmappedShopProposal({
        shopId: shop.shop_id,
        companyId,
        staffId: check.event.employee_id,
        latitude: rawLat,
        longitude: rawLng,
        accuracyM: evaluation.accuracyM,
        now: nowDate,
      })
    }

    if (
      (evaluation.code === 'verified' ||
        evaluation.code === 'verified-unmapped-captured' ||
        evaluation.code === 'outside-branch-radius') &&
      hasValidCoords &&
      rawLat != null &&
      rawLng != null &&
      evaluation.distanceM != null
    ) {
      await insertBranchVerificationLog({
        staffId: check.event.employee_id,
        companyId,
        shopId: shop.shop_id,
        shopName: shop.shop_name,
        context: 'sms-check',
        verified: evaluation.verified,
        distanceM: evaluation.distanceM,
        permittedRadiusM: evaluation.permittedRadiusM,
        accuracyM: evaluation.accuracyM,
        latitude: rawLat,
        longitude: rawLng,
        occurredAt: nowDate.toISOString(),
        date: checkDate,
      })
    }

    if (!evaluation.ok) {
      throw new ApiError(
        evaluation.code === 'outside-branch-radius' ? 403 : 400,
        evaluation.message,
        {
          verified: false,
          code: evaluation.code,
          shopId: shop.shop_id,
          shopName: shop.shop_name,
          distanceM: evaluation.distanceM,
          permittedRadiusM: evaluation.permittedRadiusM,
        },
      )
    }

    const { branchPass, expiresAt } = await makeBranchPass(
      {
        staffId: check.event.employee_id,
        shopId: shop.shop_id,
        distanceM: evaluation.distanceM!,
        permittedRadiusM: evaluation.permittedRadiusM,
        nowMs: nowDate.getTime(),
      },
      branchPassSecret(),
    )

    return c.json({
      ok: true,
      verified: true,
      code: evaluation.code,
      locationCapturedForHr: Boolean(evaluation.locationCapturedForHr),
      branchPass,
      expiresAt,
      bridged,
      latitude: rawLat,
      longitude: rawLng,
      accuracy,
      shopId: shop.shop_id,
      shopName: shop.shop_name,
      town: shop.town ?? '',
      area: shop.area ?? '',
      distanceM: evaluation.distanceM,
      permittedRadiusM: evaluation.permittedRadiusM,
      accuracyM: evaluation.accuracyM,
      message: evaluation.message,
    })
  }

  return c.json({ ok: true, bridged, latitude: rawLat, longitude: rawLng, accuracy })
}

/** One answer per link. Evaluates selected branch radius when `shopId` or `manualShop` is provided, or nearest listed shop otherwise. */
// deno-lint-ignore no-explicit-any
async function submitVerifyCheck(c: any) {
  await rateLimit(`verify:ip:${clientIp(c)}`, ...LIMITS.verify)
  const check = await openCheck(c.req.param('token'))
  const employee = await must(
    db
      .from('employees')
      .select('staff_id, full_name, phone, status, company_id, company_name, position')
      .eq('staff_id', check.event.employee_id)
      .maybeSingle(),
  )
  if (!employee || employee.status !== 'ACTIVE') throw new ApiError(410, EXPIRED_LINK)
  const body = await readJson(c)
  const settings = await loadSettings()
  const companyId = (employee.company_id as string) || check.event.company_id

  const liveLat =
    typeof body.latitude === 'number' && Number.isFinite(body.latitude) && Math.abs(body.latitude) <= 90
      ? body.latitude
      : typeof check.event.latitude === 'number' && Number.isFinite(check.event.latitude)
        ? check.event.latitude
        : null
  const liveLng =
    typeof body.longitude === 'number' && Number.isFinite(body.longitude) && Math.abs(body.longitude) <= 180
      ? body.longitude
      : typeof check.event.longitude === 'number' && Number.isFinite(check.event.longitude)
        ? check.event.longitude
        : null
  const hasLiveCoords = isValidGpsCoords(liveLat, liveLng)
  const accuracy =
    typeof body.accuracy === 'number' && Number.isFinite(body.accuracy)
      ? Math.round(body.accuracy)
      : check.event.gps_accuracy ?? null

  const rawShopId = typeof body.shopId === 'string' ? body.shopId.trim().slice(0, 200) : ''
  const hasManualShop = body.manualShop !== undefined && body.manualShop !== null
  // deno-lint-ignore no-explicit-any
  let selectedShop: Record<string, any> | null = null
  let selectedEval: ReturnType<typeof evaluateBranchLocation> | null = null
  if (hasManualShop || rawShopId) {
    if (hasManualShop) {
      selectedShop = await resolveOrCreateManualShop({
        companyId,
        staffId: check.event.employee_id,
        actorName: (employee.full_name as string) || check.event.employee_id,
        manualShop: body.manualShop,
        defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
        hasValidGps: hasLiveCoords,
      })
    } else {
      selectedShop = await must(
        db.from('shops')
          .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
          .eq('shop_id', rawShopId)
          .eq('company_id', companyId)
          .eq('status', 'active')
          .maybeSingle(),
      )
      if (!selectedShop) {
        throw new ApiError(404, 'Selected branch was not found in your company directory.', {
          verified: false,
          code: 'unknown-branch',
        })
      }
    }
    selectedEval = evaluateBranchLocation({
      position: {
        latitude: liveLat as number,
        longitude: liveLng as number,
        accuracy,
      },
      shop: selectedShop,
      monitoringSettings: settings.monitoring,
      allowUnmappedCapture: true,
      useRangeVerification: true,
    })

    // Reject BEFORE consuming `used_at` so the employee can enable GPS or move into the branch and re-verify!
    if ((body.requireWithinRadius === true || hasManualShop) && !selectedEval.ok) {
      throw new ApiError(selectedEval.code === 'outside-branch-radius' ? 403 : 400, selectedEval.message, {
        verified: false,
        code: selectedEval.code,
        shopId: selectedShop.shop_id,
        shopName: selectedShop.shop_name,
        distanceM: selectedEval.distanceM,
        permittedRadiusM: selectedEval.permittedRadiusM,
      })
    }
  } else if (body.requireWithinRadius === true) {
    throw new ApiError(403, 'Select a branch and verify your location within its permitted radius.', {
      verified: false,
      code: 'outside-branch-radius',
    })
  }

  let facePassed = true
  if (settings.monitoring.faceRequired) {
    const face = faceSample(body)
    const enrolled = await must(
      db.from('face_templates').select('algorithm, template').eq('employee_id', check.event.employee_id).maybeSingle(),
    )
    facePassed = enrolled ? (await readable(() => compareFaces(enrolled, face, loadEnrolledPhoto))).match : false
  }

  // A photo that could not be read leaves the link open; from here it is spent.
  const nowDate = new Date()
  const now = nowDate.toISOString()
  const claimed = await found(
    db.from('verification_tokens').update({ used_at: now }).eq('token_hash', check.hash).is('used_at', null).gt('expires_at', now).select('event_id'),
  )
  if (!claimed.length) throw new ApiError(410, EXPIRED_LINK)

  let gps: { status: string; distance: number | null; shopId: string | null }
  if (selectedShop && selectedEval) {
    if (selectedEval.code === 'verified-unmapped-captured' && hasLiveCoords && liveLat != null && liveLng != null) {
      await upsertUnmappedShopProposal({
        shopId: selectedShop.shop_id,
        companyId,
        staffId: check.event.employee_id,
        latitude: liveLat,
        longitude: liveLng,
        accuracyM: selectedEval.accuracyM,
        now: nowDate,
      })
    }
    if (
      (selectedEval.code === 'verified' ||
        selectedEval.code === 'verified-unmapped-captured' ||
        selectedEval.code === 'outside-branch-radius') &&
      hasLiveCoords &&
      liveLat != null &&
      liveLng != null &&
      selectedEval.distanceM != null
    ) {
      await insertBranchVerificationLog({
        staffId: check.event.employee_id,
        companyId,
        shopId: selectedShop.shop_id,
        shopName: selectedShop.shop_name,
        context: 'sms-check',
        verified: selectedEval.verified,
        distanceM: selectedEval.distanceM,
        permittedRadiusM: selectedEval.permittedRadiusM,
        accuracyM: selectedEval.accuracyM,
        latitude: liveLat,
        longitude: liveLng,
        occurredAt: now,
        date: check.event.date ?? accraDateKey(nowDate),
      })
    }
    gps = {
      status: selectedEval.ok ? 'passed' : 'failed',
      distance: selectedEval.distanceM,
      shopId: selectedShop.shop_id,
    }
  } else {
    const listIds = await shopListOf(check.event.employee_id)
    const shopIds = [...new Set([...listIds, ...(check.event.shop_id ? [check.event.shop_id] : [])])]
    let shopRows = shopIds.length
      ? await found(db.from('shops').select('*').in('shop_id', shopIds))
      : []
    if (
      categoryForPosition(employee.position as string) === 'supervisor' &&
      !shopRows.some((s) => s.latitude != null && s.longitude != null)
    ) {
      const companyShops = await found(
        db
          .from('shops')
          .select('*')
          .eq('company_id', companyId)
          .eq('status', 'active')
          .not('latitude', 'is', null),
      )
      if (companyShops.length) shopRows = companyShops
    }
    const shops = shopRows.map(shopFromRow)
    const livePosition = liveLat != null && liveLng != null ? { latitude: liveLat, longitude: liveLng } : body

    gps = settings.monitoring.gpsRequired
      ? measureShopDistance(livePosition, shops)
      : { status: 'not-required', distance: null, shopId: null }
  }

  const result = verificationResult(facePassed, gps.status)

  await applyChange([{
    table: 'verification_events',
    op: 'update',
    match: { event_id: check.eventId },
    row: {
      shop_id: gps.shopId ?? check.event.shop_id,
      responded_at: now,
      face_verification_status: !settings.monitoring.faceRequired ? 'not-required' : facePassed ? 'passed' : 'failed',
      // The current matcher cannot tell a live person from a photo.
      liveness_status: 'not-checked',
      gps_verification_status: gps.status,
      latitude: liveLat,
      longitude: liveLng,
      distance_from_shop: gps.distance,
      gps_accuracy: accuracy,
      result,
    },
  }])

  // Bridge live GPS reading into today's Live Field Tracker (`location_points` + `tracking_latest`),
  // auto-opening a tracking session if none was opened yet so HR sees the live pin immediately.
  try {
    await bridgeVerificationGpsToTracker(
      makeTrackerBridgeDeps(companyId, settings),
      {
        staffId: check.event.employee_id,
        companyId,
        date: check.event.date ?? accraDateKey(nowDate),
        now: nowDate,
        facePassed,
        requireFacePassed: false,
        position: {
          latitude: liveLat,
          longitude: liveLng,
          accuracy: body.accuracy ?? accuracy,
          isMock: body.isMock,
        },
      },
    )
  } catch (error) {
    console.error('could not bridge sms verification gps to live tracker', check.eventId, error)
  }

  let notifyShopName = selectedShop?.shop_name ?? ''
  if (!notifyShopName && (gps.shopId || check.event.shop_id)) {
    const targetShop = await must(
      db.from('shops').select('shop_name').eq('shop_id', gps.shopId ?? check.event.shop_id).maybeSingle(),
    )
    notifyShopName = String(targetShop?.shop_name ?? '')
  }
  const verifyCompanyPhone = String(settings.companies?.[companyId]?.phone ?? '')
  later(
    dispatchPlannedSmsNotifications(
      planVerificationEventSms({
        prefs: settings.smsNotifications,
        companyPhone: verifyCompanyPhone,
        employee: { ...employee, staff_id: employee.staff_id ?? check.event.employee_id },
        kind: 'sms-check',
        result,
        shopName: notifyShopName,
        distanceM: gps.distance,
        occurredAt: now,
      }),
    ),
  )

  later(syncNotifications())
  return c.json({
    result,
    latitude: liveLat,
    longitude: liveLng,
    distanceFromShop: gps.distance,
    ...(selectedShop
      ? {
        shopId: selectedShop.shop_id,
        shopName: selectedShop.shop_name,
        permittedRadiusM: selectedEval?.permittedRadiusM ?? null,
        locationCapturedForHr: Boolean(selectedEval?.locationCapturedForHr),
      }
      : {}),
  })
}

publicRoutes.get('/verify/:token', getVerifyCheck)
publicRoutes.get('/public/verify/:token', getVerifyCheck)
publicRoutes.post('/verify/:token/ping', pingVerifyCheck)
publicRoutes.post('/public/verify/:token/ping', pingVerifyCheck)
publicRoutes.post('/verify/:token', submitVerifyCheck)
publicRoutes.post('/public/verify/:token', submitVerifyCheck)

/** Record a check-in or check-out. The time always comes from the server. */
publicRoutes.post('/attendance/events', async (c) => {
  await rateLimit(`events:ip:${clientIp(c)}`, ...LIMITS.eventsByIp)
  const body = await readJson(c)
  const staffId = normalizeStaffId(body.staffId)
  if (staffId) await rateLimit(`events:staff:${staffId}`, ...LIMITS.eventsByStaff)

  const employee = await findEmployee(staffId)
  if (!employee) throw new ApiError(404, 'Staff ID not found. Please register first.')

  const now = new Date()
  const site = await siteFromPass(body.sitePass)
  const { date, events, gate, dayOff, hours, rules, settings } = await kioskDay(employee, now, site)
  if (gate.blockedReason) throw new ApiError(409, gate.blockedReason, { code: 'blocked' })

  const rawShopId = typeof body.shopId === 'string' ? body.shopId.trim().slice(0, 200) : ''
  const hasManualShop = body.manualShop !== undefined && body.manualShop !== null
  const rawBranchPass = typeof body.branchPass === 'string' ? body.branchPass.trim() : ''
  const rawLat = parseCoord(body.latitude)
  const rawLng = parseCoord(body.longitude)
  const parsedAccuracy = parseAccuracy(body.accuracy)
  const hasLiveCoords = isValidGpsCoords(rawLat, rawLng)

  let verifiedShopId: string | null = null
  let verifiedShopName: string | null = null
  let verifiedDistanceM: number | null = null

  // Enforce branch radius BEFORE face scan so an out-of-radius attempt never burns a face attempt!
  if (!site && (rawShopId || hasManualShop || rawBranchPass || body.requireBranchVerification === true)) {
    const passCheck = rawBranchPass
      ? await verifyBranchPass(
        rawBranchPass,
        { staffId: employee.staff_id, shopId: rawShopId || undefined, nowMs: now.getTime() },
        branchPassSecret(),
      )
      : { valid: false as const }

    // deno-lint-ignore no-explicit-any
    let shop: Record<string, any> | null = null
    const targetShopId = rawShopId || (passCheck.valid ? passCheck.shopId : '')

    if (targetShopId) {
      shop = await must(
        db.from('shops')
          .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude, geofence_radius, status')
          .eq('shop_id', targetShopId)
          .eq('company_id', employee.company_id)
          .eq('status', 'active')
          .maybeSingle(),
      )
      if (!shop) {
        throw new ApiError(404, 'Selected branch was not found in your company directory.', {
          verified: false,
          code: 'unknown-branch',
        })
      }
    } else if (hasManualShop) {
      shop = await resolveOrCreateManualShop({
        companyId: employee.company_id,
        staffId: employee.staff_id,
        actorName: employee.full_name,
        manualShop: body.manualShop,
        defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
        hasValidGps: hasLiveCoords,
      })
    } else {
      throw new ApiError(403, 'Select your branch and click Verify Location before checking in or out.', {
        verified: false,
        code: 'outside-branch-radius',
      })
    }

    if (passCheck.valid && passCheck.shopId === shop.shop_id) {
      verifiedShopId = shop.shop_id
      verifiedShopName = shop.shop_name
      verifiedDistanceM = passCheck.distanceM
    } else {
      const evaluation = evaluateBranchLocation({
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

      if (evaluation.code === 'verified-unmapped-captured' && hasLiveCoords && rawLat != null && rawLng != null) {
        await upsertUnmappedShopProposal({
          shopId: shop.shop_id,
          companyId: employee.company_id,
          staffId: employee.staff_id,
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
        hasLiveCoords &&
        rawLat != null &&
        rawLng != null &&
        evaluation.distanceM != null
      ) {
        await insertBranchVerificationLog({
          staffId: employee.staff_id,
          companyId: employee.company_id,
          shopId: shop.shop_id,
          shopName: shop.shop_name,
          context: gate.nextAction === 'check-out' ? 'check-out' : 'check-in',
          verified: evaluation.verified,
          distanceM: evaluation.distanceM,
          permittedRadiusM: evaluation.permittedRadiusM,
          accuracyM: evaluation.accuracyM,
          latitude: rawLat,
          longitude: rawLng,
          occurredAt: now.toISOString(),
          date,
        })
      }

      if (!evaluation.ok) {
        throw new ApiError(evaluation.code === 'outside-branch-radius' ? 403 : 400, evaluation.message, {
          verified: false,
          code: evaluation.code,
          reasonCode: evaluation.code,
          shopId: shop.shop_id,
          shopName: shop.shop_name,
          distanceM: evaluation.distanceM,
          permittedRadiusM: evaluation.permittedRadiusM,
        })
      }

      verifiedShopId = shop.shop_id
      verifiedShopName = shop.shop_name
      verifiedDistanceM = evaluation.distanceM
    }
  }

  const face = faceSample(body)
  const enrolled = await must(
    db.from('face_templates').select('algorithm, template').eq('employee_id', employee.staff_id).maybeSingle(),
  )
  if (!enrolled) throw new ApiError(409, 'No registered face photo on file for this Staff ID. Please contact HR.')

  const { score, match } = await readable(() => compareFaces(enrolled, face, loadEnrolledPhoto))
  if (!match) {
    const failed = await rpc<number>('record_face_failure', {
      p_staff_id: employee.staff_id,
      p_max: MAX_FACE_ATTEMPTS,
    })
    const attemptsLeft = Math.max(MAX_FACE_ATTEMPTS - failed, 0)
    const lockedOut = attemptsLeft === 0
    const message = lockedOut
      ? `Face does not match this Staff ID. ${lockoutMessage(employee.full_name)}`
      : `Face does not match this Staff ID. You can only check in or out with your own registered face. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left today.`
    throw new ApiError(403, message, { code: 'face-mismatch', attemptsLeft, lockedOut })
  }

  // On check-out, record final branch coordinates into the still-open session before clock-out closes it.
  if (gate.nextAction === 'check-out' && verifiedShopId && hasLiveCoords) {
    try {
      const bridgeDeps = makeTrackerBridgeDeps(employee.company_id, settings)
      await bridgeVerificationGpsToTracker(
        { ...bridgeDeps, ensureOpenSession: undefined },
        {
          staffId: employee.staff_id,
          companyId: employee.company_id,
          date,
          now,
          requireFacePassed: false,
          position: {
            latitude: rawLat,
            longitude: rawLng,
            accuracy: parsedAccuracy,
            isMock: body.isMock,
          },
        },
      )
    } catch (error) {
      console.error('could not bridge check-out branch gps to live tracker', employee.staff_id, error)
    }
  }

  const checkIn = events.find((e) => e.type === 'check-in')
  const overtime = gate.nextAction === 'check-out' && dayOff
    ? overtimeHours(checkIn?.occurred_at, now.toISOString(), true)
    : null

  const photoPath = `${employee.company_id}/${date}/${employee.staff_id}-${gate.nextAction}-${crypto.randomUUID()}.jpg`
  await storePhoto(ATTENDANCE_BUCKET, photoPath, face.image)

  let event
  try {
    event = await rpc<Record<string, string | number | boolean | null>>('record_attendance_event', {
      p_staff_id: employee.staff_id,
      p_type: gate.nextAction,
      p_status: gate.windowStatus,
      p_score: score,
      p_photo_path: photoPath,
      p_weekend: dayOff,
      p_overtime_hours: overtime,
      p_display_id: site?.displayId ?? null,
    })
  } catch (error) {
    await discardPhoto(ATTENDANCE_BUCKET, photoPath)
    throw error
  }

  if (verifiedShopId && event?.id) {
    await must(
      db.from('attendance_events')
        .update({
          branch_shop_id: verifiedShopId,
          branch_distance_m: verifiedDistanceM,
        })
        .eq('id', event.id),
    )
  }

  // Field staff share their location until clock-out. A tracking failure never undoes the check-in.
  const tracking = event.type === 'check-in'
    ? await openTrackingSession(employee, { date: String(event.date), occurred_at: String(event.occurred_at) }, sessionClosesAt(date, hours, rules))
    : null

  if (event.type === 'check-in' && verifiedShopId && hasLiveCoords) {
    try {
      await bridgeVerificationGpsToTracker(
        makeTrackerBridgeDeps(employee.company_id, settings),
        {
          staffId: employee.staff_id,
          companyId: employee.company_id,
          date: String(event.date),
          now: new Date(String(event.occurred_at)),
          requireFacePassed: false,
          position: {
            latitude: rawLat,
            longitude: rawLng,
            accuracy: parsedAccuracy,
            isMock: body.isMock,
          },
        },
      )
    } catch (error) {
      console.error('could not bridge check-in branch gps to live tracker', employee.staff_id, error)
    }
  }

  if (event.type === 'check-in' && needsShopList(employee.position)) {
    try {
      await scheduleVerificationForToday({ now, staffIds: [employee.staff_id] })
      await rescheduleClockedInVerificationForToday({
        now,
        staffIds: [employee.staff_id],
        requireClockedIn: false,
      })
    } catch (error) {
      console.error('could not schedule verification checks on check-in', employee.staff_id, error)
    }
  }
  if (event.type === 'check-out') {
    later(
      must(
        db.from('verification_schedule')
          .update({ dispatched_at: now.toISOString(), result: 'cancelled' })
          .eq('employee_id', employee.staff_id)
          .eq('date', date)
          .is('dispatched_at', null),
      ),
    )
  }

  if (event.type === 'check-in' || event.type === 'check-out') {
    const companyPhone = String(settings.companies?.[employee.company_id]?.phone ?? '')
    later(
      dispatchPlannedSmsNotifications(
        planAttendanceEventSms({
          prefs: settings.smsNotifications,
          companyPhone,
          employee,
          event,
          branchShopName: verifiedShopName ?? '',
          isTrackedFieldRole: needsShopList(employee.position),
        }),
      ),
    )
  }

  return c.json({
    id: event.id,
    staffId: employee.staff_id,
    fullName: employee.full_name,
    companyName: employee.company_name,
    position: employee.position,
    type: event.type,
    status: event.status,
    date: event.date,
    time: event.occurred_at,
    weekend: event.weekend,
    overtimeHours: event.overtime_hours,
    ...(verifiedShopId
      ? {
        branchShopId: verifiedShopId,
        branchShopName: verifiedShopName ?? null,
        branchDistanceM: verifiedDistanceM ?? null,
      }
      : {}),
    ...(tracking ? {
      trackingToken: tracking.token,
      trackingClosesAt: tracking.closesAt,
      // Sales Reps and Supervisors record outlet visits; Merchandisers are tracked but do not.
      canRecordVisits: ['sales-rep', 'supervisor'].includes(categoryForPosition(employee.position)),
    } : {}),
  })
})
