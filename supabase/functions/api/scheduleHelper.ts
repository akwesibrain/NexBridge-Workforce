/**
 * Shared SMS verification scheduling, HR test-SMS helper, and SMS-verify ->
 * Live Field Tracker GPS bridge.
 *
 * Kept free of `npm:` and top-level `Deno` bindings so both Edge Function routes
 * and Vitest unit tests execute the exact same code.
 */

import { accraDateKey, accraIso, minutesFromAccraMidnight } from '../_shared/rules/accraTime.js'
import { needsShopList } from '../_shared/rules/categories.js'
import { scheduleCheckMinutes, scheduleRemainingCheckMinutes } from '../_shared/rules/monitoring.js'
import { buildRecord, outsideEmployment, shiftWindowMinutes } from '../_shared/rules/records.js'
import { CHECKS_PER_SHIFT, hoursInForce } from '../_shared/rules/settings.js'
import { smsRecipient } from '../_shared/rules/smsPhone.js'
import { distanceMetres, MAX_POINTS_PER_DAY, MAX_SPEED_KMH } from '../_shared/rules/tracking.js'
import { sanitizeSmsAscii, type SmsDeliveryResult } from '../_shared/smsSender.ts'
import { ApiError } from './guards.ts'

export { scheduleCheckMinutes, scheduleRemainingCheckMinutes }

const SKIPPED_DAYS = ['rest-day', 'holiday', 'on-leave']

export type ScheduleRow = {
  employee_id: string
  company_id: string
  date: string
  verification_number: number
  scheduled_at: string
  dispatched_at?: string | null
  result?: string | null
}

export type ExistingScheduleRow = {
  id?: string | number
  employee_id: string
  company_id?: string
  date: string
  verification_number: number
  scheduled_at?: string
  dispatched_at?: string | null
  result?: string | null
}

export type RosterPerson = {
  employeeId: string
  companyId: string
  position: string
  isFieldRole?: boolean
  shopId?: string | null
  employmentStart?: string | null
  employmentEnd?: string | null
}

function resolveChecksPerDay(settings: { monitoring?: { checksPerDay?: unknown } } | null | undefined): number {
  const raw = Number(settings?.monitoring?.checksPerDay ?? CHECKS_PER_SHIFT)
  if (!Number.isFinite(raw)) return CHECKS_PER_SHIFT
  return Math.max(1, Math.min(10, Math.round(raw)))
}

/** Cryptographically unpredictable random float in `[0, 1)`. */
export function secureRandom(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32
}

/** Plain GSM/ASCII verification SMS text (<= 160 chars, no Unicode em-dashes). */
export function buildVerificationSmsMessage(
  appUrl: string,
  token: string,
  responseWindowMinutes: number,
): string {
  const cleanUrl = appUrl.trim().replace(/\/$/, '')
  return sanitizeSmsAscii(
    `NexBridge Workforce check: open ${cleanUrl}/verify/${token} within ${responseWindowMinutes} minutes.`,
  )
}

/**
 * Pure planner for today's `verification_schedule` rows.
 *
 * - Skips employees who already have rows in `existingEmployeeIds` for `date`.
 * - Matches all active field positions (`Sales Rep`, `Supervisor` / `Suppervisor`,
 *   `Merchandiser`) EVEN WHEN they have 0 mapped shop pins on their list!
 * - Uses full-day scheduling before the shift starts and remaining-shift
 *   scheduling (`max(start, nowAccraMinutes + leadMinutes)` .. `end`) mid-day,
 *   honoring `settings.monitoring.checksPerDay` (`1..10`, default `3`).
 */
export function planVerificationScheduleRows({
  now,
  roster,
  settings,
  ctx,
  existingEmployeeIds = [],
  random = secureRandom,
  leadMinutes = 5,
}: {
  now: Date
  roster: RosterPerson[]
  // deno-lint-ignore no-explicit-any
  settings: any
  // deno-lint-ignore no-explicit-any
  ctx: any
  lists?: Map<string, string[]>
  shopsById?: Map<string, { latitude?: number | null } | undefined>
  existingEmployeeIds?: Iterable<string>
  random?: () => number
  leadMinutes?: number
}): ScheduleRow[] {
  const date = accraDateKey(now)
  const nowMinutes = minutesFromAccraMidnight(now.toISOString(), date)
  const alreadyScheduled = new Set(existingEmployeeIds)
  const checksPerDay = resolveChecksPerDay(settings)

  return roster
    .filter((emp) => {
      if (alreadyScheduled.has(emp.employeeId)) return false
      if (Boolean(emp.employmentEnd) || outsideEmployment(emp, date)) return false
      return Boolean(emp.isFieldRole || needsShopList(emp.position))
    })
    .filter((emp) => !SKIPPED_DAYS.includes(buildRecord(emp, date, ctx).status))
    .flatMap((emp) => {
      const { start, end } = shiftWindowMinutes(hoursInForce(settings, emp.companyId, date))
      return scheduleRemainingCheckMinutes(start, end, nowMinutes, random, leadMinutes, checksPerDay).map(
        (minutes: number, index: number) => ({
          employee_id: emp.employeeId,
          company_id: emp.companyId,
          date,
          verification_number: index + 1,
          scheduled_at: accraIso(date, minutes),
        }),
      )
    })
}

/**
 * Pure reconciliation planner when HR updates `monitoring` (`checksPerDay` `1..10`
 * or `smsEnabled`):
 * - Cancels undispatched `verification_schedule` rows for `today` where
 *   `verification_number > checksPerDay`.
 * - Schedules additional future checks numbered `maxExistingNumber + 1 .. checksPerDay`
 *   across `[max(shiftStart, nowMinutes + leadMinutes), shiftEnd)` whenever
 *   `smsEnabled` is true and an eligible field employee has fewer than
 *   `checksPerDay` active checks for today while shift time remains.
 */
export function planVerificationScheduleReconciliation({
  now,
  roster,
  settings,
  ctx,
  existingRows = [],
  random = secureRandom,
  leadMinutes = 5,
}: {
  now: Date
  roster: RosterPerson[]
  // deno-lint-ignore no-explicit-any
  settings: any
  // deno-lint-ignore no-explicit-any
  ctx: any
  existingRows?: ExistingScheduleRow[]
  random?: () => number
  leadMinutes?: number
}): {
  checksPerDay: number
  cancelAboveNumber: number
  rowsToCancel: ExistingScheduleRow[]
  rowsToUpsert: ScheduleRow[]
} {
  const date = accraDateKey(now)
  const nowMinutes = minutesFromAccraMidnight(now.toISOString(), date)
  const checksPerDay = resolveChecksPerDay(settings)

  const todayRows = existingRows.filter((row) => row.date === date)
  const rowsToCancel = todayRows.filter(
    (row) => row.dispatched_at == null && Number(row.verification_number) > checksPerDay,
  )

  if (!settings?.monitoring?.smsEnabled) {
    return {
      checksPerDay,
      cancelAboveNumber: checksPerDay,
      rowsToCancel,
      rowsToUpsert: [],
    }
  }

  const byEmployee = new Map<string, ExistingScheduleRow[]>()
  for (const row of todayRows) {
    const bucket = byEmployee.get(row.employee_id) ?? []
    bucket.push(row)
    byEmployee.set(row.employee_id, bucket)
  }

  const rowsToUpsert: ScheduleRow[] = []
  for (const emp of roster) {
    if (Boolean(emp.employmentEnd) || outsideEmployment(emp, date)) continue
    if (!(emp.isFieldRole || needsShopList(emp.position))) continue
    const record = buildRecord(emp, date, ctx)
    if (SKIPPED_DAYS.includes(record.status)) continue
    if (record.clockOut || record.faceLockoutReason) continue

    const empRows = byEmployee.get(emp.employeeId) ?? []
    const activeRows = empRows.filter(
      (r) => r.result !== 'cancelled' && Number(r.verification_number) <= checksPerDay,
    )
    const maxExistingNumber = activeRows.reduce(
      (max, r) => Math.max(max, Number(r.verification_number) || 0),
      0,
    )
    if (maxExistingNumber >= checksPerDay) continue

    const { start, end } = shiftWindowMinutes(hoursInForce(settings, emp.companyId, date))
    const fromMinutes =
      nowMinutes == null || Math.floor(nowMinutes) + leadMinutes <= start
        ? start
        : Math.max(start, Math.floor(nowMinutes) + leadMinutes)
    const remaining = end - fromMinutes
    if (remaining < 15) continue

    const additionalCount = checksPerDay - maxExistingNumber
    const minutesList = scheduleCheckMinutes(fromMinutes, end, random, additionalCount)
    minutesList.forEach((minutes: number, idx: number) => {
      rowsToUpsert.push({
        employee_id: emp.employeeId,
        company_id: emp.companyId,
        date,
        verification_number: maxExistingNumber + idx + 1,
        scheduled_at: accraIso(date, minutes),
        dispatched_at: null,
        result: null,
      })
    })
  }

  return {
    checksPerDay,
    cancelAboveNumber: checksPerDay,
    rowsToCancel,
    rowsToUpsert,
  }
}

export type ScheduleDeps = {
  smsConfigured: () => boolean
  loadFacts: (opts: { from: string; to: string; staffIds?: string[]; now: Date }) => Promise<{
    // deno-lint-ignore no-explicit-any
    settings: any
    // deno-lint-ignore no-explicit-any
    ctx: any
    roster: RosterPerson[]
    shopsById: Map<string, { latitude?: number | null } | undefined>
  }>
  listsFor: (staffIds: string[]) => Promise<Map<string, string[]>>
  existingScheduledEmployees: (date: string, staffIds?: string[]) => Promise<string[]>
  upsertScheduleRows: (rows: ScheduleRow[]) => Promise<void>
  random?: () => number
}

/**
 * Idempotently schedule verification checks for `now`'s Accra date (either for
 * all eligible field staff or a specific `staffIds` subset such as on check-in).
 */
export async function ensureTodayVerificationSchedule(
  deps: ScheduleDeps,
  options: { now?: Date; staffIds?: string[]; leadMinutes?: number } = {},
): Promise<{ skipped?: string; scheduled: number }> {
  if (!deps.smsConfigured()) return { skipped: 'SMS not configured', scheduled: 0 }
  const now = options.now ?? new Date()
  const date = accraDateKey(now)
  const { settings, ctx, roster, shopsById } = await deps.loadFacts({
    from: date,
    to: date,
    staffIds: options.staffIds,
    now,
  })
  if (!settings.monitoring?.smsEnabled) {
    return { skipped: 'SMS checks are turned off', scheduled: 0 }
  }

  const targetIds = roster.map((emp) => emp.employeeId)
  if (!targetIds.length) return { scheduled: 0 }

  const [lists, existingEmployeeIds] = await Promise.all([
    deps.listsFor(targetIds),
    deps.existingScheduledEmployees(date, options.staffIds),
  ])

  const rows = planVerificationScheduleRows({
    now,
    roster,
    settings,
    ctx,
    lists,
    shopsById,
    existingEmployeeIds,
    random: deps.random ?? secureRandom,
    leadMinutes: options.leadMinutes ?? 5,
  })

  if (rows.length) {
    await deps.upsertScheduleRows(rows)
  }
  return { scheduled: rows.length }
}

export type ReconcileDeps = {
  smsConfigured: () => boolean
  loadFacts: (opts: { from: string; to: string; staffIds?: string[]; now: Date }) => Promise<{
    // deno-lint-ignore no-explicit-any
    settings: any
    // deno-lint-ignore no-explicit-any
    ctx: any
    roster: RosterPerson[]
    shopsById: Map<string, { latitude?: number | null } | undefined>
  }>
  loadExistingScheduleRows: (date: string, staffIds?: string[]) => Promise<ExistingScheduleRow[]>
  cancelExcessRows: (args: { date: string; aboveNumber: number; nowIso: string; staffIds?: string[] }) => Promise<number>
  upsertReconciledRows: (rows: ScheduleRow[]) => Promise<void>
  random?: () => number
}

/**
 * Reconciles today's `verification_schedule` when `checksPerDay` (`1..10`) is
 * reduced or increased in HR Settings (or when an employee has fewer than
 * `checksPerDay` rows while shift time remains).
 */
export async function reconcileTodayVerificationSchedule(
  deps: ReconcileDeps,
  options: { now?: Date; staffIds?: string[]; leadMinutes?: number } = {},
): Promise<{ skipped?: string; scheduled: number; cancelled: number }> {
  const now = options.now ?? new Date()
  const nowIso = now.toISOString()
  const date = accraDateKey(now)
  const { settings, ctx, roster } = await deps.loadFacts({
    from: date,
    to: date,
    staffIds: options.staffIds,
    now,
  })

  const checksPerDay = resolveChecksPerDay(settings)
  // Always cancel excess undispatched rows if `checksPerDay` was lowered, even if SMS isn't configured yet.
  const cancelled = await deps.cancelExcessRows({
    date,
    aboveNumber: checksPerDay,
    nowIso,
    staffIds: options.staffIds,
  })

  if (!deps.smsConfigured()) return { skipped: 'SMS not configured', scheduled: 0, cancelled }
  if (!settings.monitoring?.smsEnabled) {
    return { skipped: 'SMS checks are turned off', scheduled: 0, cancelled }
  }

  const existingRows = await deps.loadExistingScheduleRows(date, options.staffIds)
  const plan = planVerificationScheduleReconciliation({
    now,
    roster,
    settings,
    ctx,
    existingRows,
    random: deps.random ?? secureRandom,
    leadMinutes: options.leadMinutes ?? 5,
  })

  if (plan.rowsToUpsert.length) {
    await deps.upsertReconciledRows(plan.rowsToUpsert)
  }
  return { scheduled: plan.rowsToUpsert.length, cancelled }
}

/**
 * Pure planner that heals `verification_schedule` on clock-in (or periodic cron):
 * When a field employee clocks in AFTER one or more pre-scheduled morning checks
 * were marked `cancelled` (or mid-day registration produced fewer than `checksPerDay`
 * checks), replaces cancelled + undispatched rows so the employee still receives up
 * to `checksPerDay` random checks spaced across their remaining shift.
 */
export function planClockInVerificationSchedule({
  now,
  roster,
  settings,
  ctx,
  existingRows = [],
  requireClockedIn = false,
  random = secureRandom,
  leadMinutes = 3,
}: {
  now: Date
  roster: RosterPerson[]
  // deno-lint-ignore no-explicit-any
  settings: any
  // deno-lint-ignore no-explicit-any
  ctx: any
  existingRows?: ExistingScheduleRow[]
  requireClockedIn?: boolean
  random?: () => number
  leadMinutes?: number
}): {
  staffIdsToClean: string[]
  rowsToUpsert: ScheduleRow[]
} {
  if (!settings?.monitoring?.smsEnabled) {
    return { staffIdsToClean: [], rowsToUpsert: [] }
  }

  const date = accraDateKey(now)
  const nowIso = now.toISOString()
  const nowMinutes = minutesFromAccraMidnight(nowIso, date) ?? 0
  const checksPerDay = resolveChecksPerDay(settings)

  const byEmployee = new Map<string, ExistingScheduleRow[]>()
  for (const row of existingRows) {
    if (row.date !== date) continue
    const list = byEmployee.get(row.employee_id) ?? []
    list.push(row)
    byEmployee.set(row.employee_id, list)
  }

  const staffIdsToClean: string[] = []
  const rowsToUpsert: ScheduleRow[] = []

  for (const emp of roster) {
    if (Boolean(emp.employmentEnd) || outsideEmployment(emp, date)) continue
    if (!(emp.isFieldRole || needsShopList(emp.position))) continue
    const record = buildRecord(emp, date, ctx)
    if (SKIPPED_DAYS.includes(record.status)) continue
    if (record.clockOut || record.faceLockoutReason) continue
    if (requireClockedIn && !record.clockIn) continue

    const empRows = byEmployee.get(emp.employeeId) ?? []
    const dispatchedReal = empRows.filter(
      (r) => r.dispatched_at != null && r.result !== 'cancelled',
    )
    const futureUndispatched = empRows.filter(
      (r) => r.dispatched_at == null && (!r.scheduled_at || Date.parse(r.scheduled_at) > now.getTime()),
    )

    if (dispatchedReal.length + futureUndispatched.length >= checksPerDay) {
      continue
    }

    const needed = checksPerDay - dispatchedReal.length
    if (needed <= 0) continue

    const { start, end } = shiftWindowMinutes(hoursInForce(settings, emp.companyId, date))
    const fromMinutes = Math.max(start, Math.floor(nowMinutes) + leadMinutes)
    const overtimeGrace = Number(settings?.attendanceVersions?.[0]?.values?.clockOutWindowMinutes ?? 120)
    const effectiveEnd = fromMinutes + 15 <= end ? end : Math.min(1439, end + overtimeGrace)
    const remaining = effectiveEnd - fromMinutes
    if (remaining < 12) continue

    const maxFitting = Math.max(1, Math.floor(remaining / 15))
    const count = Math.min(needed, maxFitting)

    const usedNumbers = new Set(dispatchedReal.map((r) => Number(r.verification_number)))
    const freeNumbers: number[] = []
    for (let n = 1; n <= checksPerDay && freeNumbers.length < count; n += 1) {
      if (!usedNumbers.has(n)) freeNumbers.push(n)
    }
    if (!freeNumbers.length) continue

    const minutesList = scheduleCheckMinutes(fromMinutes, effectiveEnd, random, freeNumbers.length)
    if (!minutesList.length) continue

    staffIdsToClean.push(emp.employeeId)
    minutesList.forEach((minutes: number, idx: number) => {
      rowsToUpsert.push({
        employee_id: emp.employeeId,
        company_id: emp.companyId,
        date,
        verification_number: freeNumbers[idx],
        scheduled_at: accraIso(date, minutes),
        dispatched_at: null,
        result: null,
      })
    })
  }

  return { staffIdsToClean, rowsToUpsert }
}

/* --------------------------------------------------------------------------
 * HR test-SMS helper (`POST /hr/settings/monitoring/test-sms`)
 * ------------------------------------------------------------------------ */

export type TestSmsDeps = {
  sendSmsDetailed: (to: string, message: string) => Promise<SmsDeliveryResult>
  fallbackCompanyPhones?: () => Promise<string[]>
  recordAudit?: (entry: {
    recipientTail: string
    delivery: SmsDeliveryResult
  }) => Promise<void>
  now?: Date
}

export async function runMonitoringTestSms(
  body: Record<string, unknown> | null | undefined,
  deps: TestSmsDeps,
): Promise<SmsDeliveryResult & { recipient: string }> {
  let rawPhone = typeof body?.phone === 'string' ? body.phone.trim().slice(0, 40) : ''
  if (!rawPhone && deps.fallbackCompanyPhones) {
    const candidates = await deps.fallbackCompanyPhones()
    rawPhone = candidates.find((p) => Boolean(smsRecipient(p))) ?? ''
  }

  const recipient = smsRecipient(rawPhone)
  if (!recipient) {
    const errors = { phone: 'Enter a valid Ghana or international phone number (e.g. 024 123 4567).' }
    throw new ApiError(400, errors.phone, { errors })
  }

  const dateKey = accraDateKey(deps.now ?? new Date())
  const message = sanitizeSmsAscii(
    `NexBridge Workforce test SMS - provider check on ${dateKey}.`,
  )
  const delivery = await deps.sendSmsDetailed(rawPhone, message)
  const recipientTail = `...${recipient.slice(-4)}`

  if (deps.recordAudit) {
    await deps.recordAudit({ recipientTail, delivery })
  }

  return {
    ...delivery,
    recipient: recipientTail,
  }
}

/* --------------------------------------------------------------------------
 * Bridge SMS verification GPS -> Live Field Tracker (`location_points` + `tracking_latest`)
 * ------------------------------------------------------------------------ */

export type OpenTrackingSession = {
  id: string
  staff_id: string
  company_id: string
  date: string
  clock_in_at: string
  clock_out_at: string | null
  closes_at: string
  status: string
}

export type StoredPoint = {
  latitude: number
  longitude: number
  recorded_at: string
}

export type TrackingPointRow = {
  latitude: number
  longitude: number
  accuracy: number | null
  recorded_at: string
  is_mock: boolean
  flagged: 'mock' | 'speed' | null
}

export type VerifyBridgeDeps = {
  findOpenSession: (staffId: string, date: string) => Promise<OpenTrackingSession | null>
  ensureOpenSession?: (args: {
    staffId: string
    companyId?: string
    date: string
    now: Date
  }) => Promise<OpenTrackingSession | null>
  upsertTrackingLatest?: (args: {
    staffId: string
    companyId?: string
    date: string
    latitude: number
    longitude: number
    accuracy: number | null
    recorded_at: string
  }) => Promise<void>
  findLastPoint: (sessionId: string) => Promise<StoredPoint | null>
  countPoints: (sessionId: string) => Promise<number>
  recordPoints: (args: {
    sessionId: string
    points: TrackingPointRow[]
    flags: Array<{ kind: 'mock' | 'speed'; points: number; first_at: string; last_at: string }>
    latest: { latitude: number; longitude: number; accuracy: number | null; recorded_at: string }
  }) => Promise<number>
}

function isValidCoord(value: unknown, limit: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit
}

function isWithinSessionWindow(session: OpenTrackingSession, nowMs: number): boolean {
  const clockInMs = Date.parse(session.clock_in_at)
  const closesMs = Date.parse(session.closes_at)
  const clockOutMs = session.clock_out_at ? Date.parse(session.clock_out_at) : Infinity
  return nowMs >= clockInMs && nowMs < closesMs && nowMs <= clockOutMs
}

/**
 * Records a live GPS fix from an SMS verification open (`/verify/:token/ping`)
 * or submission (`POST /verify/:token`) into `location_points` + `tracking_latest`.
 *
 * - `requireFacePassed` defaults to `false` so HR always receives the worker's
 *   real-time live location at the moment of the SMS check (both before face scan
 *   and regardless of face result).
 * - If no open `tracking_sessions` row exists (e.g. clocked in via QR/HR), calls
 *   `deps.ensureOpenSession` when provided to auto-create/open today's session.
 */
export async function bridgeVerificationGpsToTracker(
  deps: VerifyBridgeDeps,
  input: {
    staffId: string
    companyId?: string
    date: string
    now: Date
    facePassed?: boolean
    requireFacePassed?: boolean
    position: {
      latitude?: unknown
      longitude?: unknown
      accuracy?: unknown
      isMock?: unknown
    }
  },
): Promise<{ bridged: boolean; stored: number; reason?: string }> {
  const requireFacePassed = input.requireFacePassed ?? false
  if (requireFacePassed && !input.facePassed) {
    return { bridged: false, stored: 0, reason: 'face-failed' }
  }
  const { latitude, longitude, accuracy: rawAccuracy, isMock } = input.position ?? {}
  if (!isValidCoord(latitude, 90) || !isValidCoord(longitude, 180)) {
    return { bridged: false, stored: 0, reason: 'no-coordinates' }
  }

  const accuracy =
    typeof rawAccuracy === 'number' && Number.isFinite(rawAccuracy) && rawAccuracy >= 0
      ? Math.round(rawAccuracy)
      : null
  const recordedAt = input.now.toISOString()
  const nowMs = input.now.getTime()

  let session = await deps.findOpenSession(input.staffId, input.date)
  if ((!session || session.status !== 'open' || !isWithinSessionWindow(session, nowMs)) && deps.ensureOpenSession) {
    session = await deps.ensureOpenSession({
      staffId: input.staffId,
      companyId: input.companyId,
      date: input.date,
      now: input.now,
    })
  }

  if (!session || session.status !== 'open') {
    if (deps.upsertTrackingLatest) {
      await deps.upsertTrackingLatest({
        staffId: input.staffId,
        companyId: input.companyId,
        date: input.date,
        latitude,
        longitude,
        accuracy,
        recorded_at: recordedAt,
      })
      return { bridged: true, stored: 1, reason: 'latest-only' }
    }
    return { bridged: false, stored: 0, reason: 'no-open-session' }
  }

  if (!isWithinSessionWindow(session, nowMs)) {
    if (deps.upsertTrackingLatest) {
      await deps.upsertTrackingLatest({
        staffId: input.staffId,
        companyId: input.companyId ?? session.company_id,
        date: input.date,
        latitude,
        longitude,
        accuracy,
        recorded_at: recordedAt,
      })
      return { bridged: true, stored: 1, reason: 'latest-only' }
    }
    return { bridged: false, stored: 0, reason: 'outside-session-window' }
  }

  const [lastPoint, storedToday] = await Promise.all([
    deps.findLastPoint(session.id),
    deps.countPoints(session.id),
  ])
  if (storedToday >= MAX_POINTS_PER_DAY) {
    if (deps.upsertTrackingLatest) {
      await deps.upsertTrackingLatest({
        staffId: input.staffId,
        companyId: input.companyId ?? session.company_id,
        date: input.date,
        latitude,
        longitude,
        accuracy,
        recorded_at: recordedAt,
      })
    }
    return { bridged: false, stored: 0, reason: 'daily-cap-reached' }
  }

  let flagged: 'mock' | 'speed' | null = null
  if (lastPoint) {
    const seconds = (nowMs - Date.parse(lastPoint.recorded_at)) / 1000
    if (seconds >= 0) {
      const metres = distanceMetres(lastPoint, { latitude, longitude }) ?? 0
      const kmh = metres / 1000 / (Math.max(seconds, 1) / 3600)
      if (kmh > MAX_SPEED_KMH) flagged = 'speed'
    }
  }
  if (isMock === true) flagged = 'mock'

  const point: TrackingPointRow = {
    latitude,
    longitude,
    accuracy,
    recorded_at: recordedAt,
    is_mock: isMock === true,
    flagged,
  }
  const latest = {
    latitude,
    longitude,
    accuracy,
    recorded_at: recordedAt,
  }
  const flags = flagged ? [{ kind: flagged, points: 1, first_at: recordedAt, last_at: recordedAt }] : []

  const stored = await deps.recordPoints({
    sessionId: session.id,
    points: [point],
    flags,
    latest,
  })
  if (stored === 0 && deps.upsertTrackingLatest) {
    await deps.upsertTrackingLatest({
      staffId: input.staffId,
      companyId: input.companyId ?? session.company_id,
      date: input.date,
      latitude,
      longitude,
      accuracy,
      recorded_at: recordedAt,
    })
    return { bridged: true, stored: 1, reason: 'latest-only' }
  }
  return { bridged: stored > 0, stored }
}
