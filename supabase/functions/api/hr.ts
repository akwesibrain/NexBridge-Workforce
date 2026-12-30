/**
 * HR routes. Every write checks the session and the company, validates on the
 * server, and saves together with its audit entry in one transaction.
 */

import { Hono } from 'npm:hono@4.6.14'
import type { Context } from 'npm:hono@4.6.14'
import { configuredFaceProvider } from '../_shared/faceMatcher.ts'
import {
  checkTxtConnectMessageStatus,
  cleanSmsApiKey,
  cleanSmsSenderId,
  getActiveSmsGatewayOverride,
  getSmsGatewayStatusSummary,
  primeSmsGatewayOverride,
  sendSmsDetailed,
  smsProvider,
  type SmsGatewayOverride,
} from '../_shared/smsSender.ts'
import { accraDateKey, formatAccraDate } from '../_shared/rules/accraTime.js'
import {
  buildGeocodeQuery,
  DEFAULT_BRANCH_RADIUS_M,
  resolveGeocodeLookup,
  validateHrManualShop,
} from '../_shared/rules/branchVerification.js'
import { normalizeStaffId } from '../_shared/rules/checkin.js'
import { nearbyDirectoryShops, parseReverseQuery, resolveReverseLookup } from '../_shared/rules/reverseGeocode.js'
import { formatShopCoordinates, shopFromRow } from '../_shared/rules/facts.js'
import { validateHoliday } from '../_shared/rules/holidays.js'
import { OPEN_STATUSES, RESOLUTION_ACTIONS } from '../_shared/rules/notificationTypes.js'
import { buildRecord, correctionTimes, employmentStartFor, previewManualEntries, recordKey, validateCorrection } from '../_shared/rules/records.js'
import { replaceFirstShop, validateCoordinates, validateEmployeeDetails, validateLeavingDate } from '../_shared/rules/registration.js'
import {
  attendanceRulesInForce,
  CHECKS_PER_SHIFT,
  diffValues,
  NOTIFICATION_GROUPS,
  validateAttendanceRules,
  validateCompany,
  validateDisplayQr,
  validateGeneral,
  validateMonitoring,
  validateNotificationPrefs,
  normalizeSmsNotificationPrefs,
  validateSmsNotificationPrefs,
  validateOvertimeRate,
  validateSecurity,
  validateVat,
  validateWorkingHours,
  versionFor,
} from '../_shared/rules/settings.js'
import { assertAllCompanies, assertAnyCompany, assertCompany, type HrEnv, type HrUser, requireHr } from './auth.ts'
import { hrEmployeeRoutes } from './employeeOnboarding.ts'
import { hrAccessRoutes } from './hrAccess.ts'
import { hrPasswordRoutes } from './hrPasswords.ts'
import { hrTrackingRoutes } from './trackingDays.ts'
import { currentShopList, firstShopOps, hrShopListRoutes, shopListOps } from './hrShopLists.ts'
import { needsShopList } from '../_shared/rules/categories.js'
import { loadFacts, loadSettings, syncNotifications } from './facts.ts'
import { dispatchDueVerificationChecks, reconcileVerificationForToday, scheduleVerificationForToday } from './jobs.ts'
import { ApiError, applyChange, db, found, invalid, later, must, rateLimit, readJson, rpc, sha256Hex } from './lib.ts'
import { runMonitoringTestSms } from './scheduleHelper.ts'
import { newDisplayId, randomToken, SHARED_DISPLAY_COMPANIES_LABEL, SHARED_DISPLAY_COMPANY_IDS } from '../_shared/rules/siteCode.js'
import { DISPLAY_EXPIRED } from './sites.ts'

export const hrRoutes = new Hono<HrEnv>()
hrRoutes.use('*', requireHr)
hrRoutes.route('/', hrEmployeeRoutes)
hrRoutes.route('/', hrAccessRoutes)
hrRoutes.route('/', hrPasswordRoutes)
hrRoutes.route('/', hrShopListRoutes)
hrRoutes.route('/', hrTrackingRoutes)

type Ctx = Context<HrEnv>
// deno-lint-ignore no-explicit-any
type RecordContext = any
// The rules are plain JavaScript, so a built record has no static type here.
type AttendanceRecord = Record<string, Record<string, unknown>>
const MAX_TEXT = 1000
const text = (value: unknown, max = MAX_TEXT) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
const hasErrors = (errors: object) => Object.keys(errors).length > 0
const newId = (prefix: string) => `${prefix}-${crypto.randomUUID().replace(/-/g, '').slice(0, 16).toUpperCase()}`
const NOTHING_CHANGED = { form: 'Nothing has changed.' }

function audit(hr: HrUser, fields: Record<string, unknown>) {
  return { actorName: hr.name, actorRole: hr.role, ...fields }
}

/* --------------------------------------------------------------------------
 * Session
 * ------------------------------------------------------------------------ */

hrRoutes.get('/me', async (c) => {
  await getActiveSmsGatewayOverride()
  return c.json({ user: c.get('hr'), smsProvider: smsProvider(), faceProvider: configuredFaceProvider() })
})

hrRoutes.post('/signed-in', async (c) => {
  const hr = c.get('hr')
  await must(db.from('hr_users').update({ last_login_at: new Date().toISOString() }).eq('id', hr.id))
  await applyChange([], audit(hr, {
    source: 'HR Users & Permissions',
    action: 'Signed in',
    category: 'HR Users & Permissions',
    companyIds: hr.companyIds,
    affected: hr.name,
  }))
  return c.json({ ok: true })
})

/* --------------------------------------------------------------------------
 * Employees
 * ------------------------------------------------------------------------ */

async function employeeFor(c: Ctx, staffId: string) {
  const id = normalizeStaffId(staffId)
  const row = id ? await must(db.from('employees').select('*').eq('staff_id', id).maybeSingle()) : null
  if (!row) throw new ApiError(404, 'Employee not found.', { errors: { form: 'Employee not found.' } })
  assertCompany(c, row.company_id, 'You are not authorised to change this employee’s details.')
  return row
}

hrRoutes.patch('/employees/:staffId', async (c) => {
  const hr = c.get('hr')
  const emp = await employeeFor(c, c.req.param('staffId'))
  const body = await readJson(c)
  const values = {
    joinedOn: text(body.joinedOn, 10),
    emergencyContactName: text(body.emergencyContactName, 200),
    emergencyContactPhone: text(body.emergencyContactPhone, 40),
  }
  const errors = validateEmployeeDetails(values, accraDateKey())
  if (hasErrors(errors)) throw invalid(errors)

  const registered = accraDateKey(new Date(emp.registered_at))
  const previous = {
    joinedOn: emp.joined_on ?? registered,
    emergencyContactName: emp.emergency_contact_name,
    emergencyContactPhone: emp.emergency_contact_phone,
  }
  const labels = { joinedOn: 'date joined', emergencyContactName: 'emergency contact name', emergencyContactPhone: 'emergency contact phone' }
  const changed = (Object.keys(values) as (keyof typeof values)[])
    .filter((key) => values[key] !== previous[key] || (key === 'joinedOn' && !emp.joined_on))
  if (!changed.length) throw invalid(NOTHING_CHANGED)

  const show = (v: typeof values) => ({
    'Date joined': v.joinedOn ? formatAccraDate(v.joinedOn) : 'Not set',
    'Emergency contact name': v.emergencyContactName || 'Not given',
    'Emergency contact phone': v.emergencyContactPhone || 'Not given',
  })
  await applyChange([{
    table: 'employees',
    op: 'update',
    match: { staff_id: emp.staff_id },
    row: {
      joined_on: values.joinedOn,
      emergency_contact_name: values.emergencyContactName,
      emergency_contact_phone: values.emergencyContactPhone,
      details_updated_at: new Date().toISOString(),
      details_updated_by: hr.name,
    },
  }], audit(hr, {
    source: 'Employees',
    action: 'Employee details updated',
    category: 'Employee Management',
    companyIds: [emp.company_id],
    affected: `${emp.full_name} (${emp.staff_id})`,
    description: `Updated: ${changed.map((key) => labels[key]).join(', ')}.`,
    previous: show(previous),
    next: show(values),
  }))
  later(syncNotifications())
  return c.json({ ok: true })
})

/**
 * Deactivate a leaver from their last working day, or undo that. A deactivated
 * Staff ID cannot use the kiosk, and later days are not attendance days.
 */
hrRoutes.post('/employees/:staffId/status', async (c) => {
  const hr = c.get('hr')
  const emp = await employeeFor(c, c.req.param('staffId'))
  const body = await readJson(c)
  const active = body.active === true
  if (active === (emp.status === 'ACTIVE')) {
    throw invalid({ form: active ? 'This employee is already active.' : 'This employee is already deactivated.' })
  }
  const leftOn = active ? null : text(body.leftOn, 10)
  if (!active) {
    const errors = validateLeavingDate(leftOn, employmentStartFor(emp.joined_on, emp.registered_at), accraDateKey())
    if (hasErrors(errors)) throw invalid(errors)
  }

  const nowIso = new Date().toISOString()
  const show = (status: string, day: string | null) => ({
    Status: status === 'ACTIVE' ? 'Active' : 'Deactivated',
    'Last working day': day ? formatAccraDate(day) : 'Not set',
  })
  await applyChange([{
    table: 'employees',
    op: 'update',
    match: { staff_id: emp.staff_id },
    row: {
      status: active ? 'ACTIVE' : 'INACTIVE',
      left_on: leftOn,
      details_updated_at: nowIso,
      details_updated_by: hr.name,
    },
  }], audit(hr, {
    source: 'Employees',
    action: active ? 'Employee reactivated' : 'Employee deactivated',
    category: 'Employee Management',
    companyIds: [emp.company_id],
    affected: `${emp.full_name} (${emp.staff_id})`,
    description: active
      ? 'The Staff ID can use the kiosk again. Days since the last working day count as attendance days again.'
      : `Last working day ${formatAccraDate(leftOn)}. The Staff ID can no longer use the kiosk.`,
    previous: show(emp.status, emp.left_on),
    next: show(active ? 'ACTIVE' : 'INACTIVE', leftOn),
  }))
  if (!active) {
    await Promise.all([
      must(
        db.from('tracking_sessions')
          .update({ status: 'closed', closed_reason: 'deactivated', clock_out_at: nowIso, closed_at: nowIso })
          .eq('staff_id', emp.staff_id)
          .eq('status', 'open'),
      ),
      must(
        db.from('tracking_latest')
          .update({ session_status: 'closed', updated_at: nowIso })
          .eq('staff_id', emp.staff_id)
          .eq('session_status', 'open'),
      ),
      must(
        db.from('setup_links')
          .update({ cancelled_at: nowIso })
          .eq('kind', 'face')
          .eq('staff_id', emp.staff_id)
          .is('used_at', null)
          .is('cancelled_at', null),
      ),
      must(
        db.from('verification_schedule')
          .update({ result: 'cancelled', dispatched_at: nowIso })
          .eq('employee_id', emp.staff_id)
          .is('dispatched_at', null),
      ),
    ])
  }
  later(syncNotifications())
  return c.json({ ok: true })
})

hrRoutes.post('/employees/:staffId/shop', async (c) => {
  const hr = c.get('hr')
  const emp = await employeeFor(c, c.req.param('staffId'))
  const body = await readJson(c)
  const shop = await must(db.from('shops').select('*').eq('shop_id', text(body.shopId, 200)).maybeSingle())
  if (!shop || shop.company_id !== emp.company_id) throw new ApiError(400, 'Choose a shop from this employee’s company.')
  if (emp.assigned_shop_id === shop.shop_id) throw new ApiError(400, 'The employee is already assigned to this shop.')

  const now = new Date().toISOString()
  const previous = emp.assigned_shop_id
    ? await must(db.from('shops').select('*').eq('shop_id', emp.assigned_shop_id).maybeSingle())
    : null
  // A field employee's list keeps its other shops; only the first is replaced.
  let ops
  if (needsShopList(emp.position)) {
    const list = await currentShopList(emp.staff_id)
    ops = shopListOps(emp, hr, replaceFirstShop(list, shop.shop_id), list)
  } else {
    ops = firstShopOps(emp, hr, shop.shop_id, now)
  }
  await applyChange(ops, audit(hr, {
    source: 'Employees',
    action: 'Employee shop assignment changed',
    category: 'Shifts & Shops',
    companyIds: [emp.company_id],
    affected: `${emp.full_name} (${emp.staff_id})`,
    description: `Effective ${now.slice(0, 10)}.`,
    previous: { shop: previous ? shopFromRow(previous).shopName : 'None' },
    next: { shop: shopFromRow(shop).shopName },
  }))
  later(syncNotifications())
  return c.json({ ok: true })
})

/* --------------------------------------------------------------------------
 * Attendance corrections and manual entries
 * ------------------------------------------------------------------------ */

function previousFrom(record: Record<string, unknown>) {
  return {
    clockIn: record.clockIn,
    clockOut: record.clockOut,
    clockInUnknown: record.clockInUnknown,
    clockOutUnknown: record.clockOutUnknown,
    source: record.source,
    status: record.status,
  }
}

function correctionAudit(hr: HrUser, emp: { companyId: string; fullName: string; employeeId: string }, date: string, action: string, manual: boolean, reason: string, remarks: string, previous: Record<string, unknown>, next: unknown) {
  const created = action === 'Manual record created' || action === 'Manual entry created'
  return audit(hr, {
    source: manual ? 'Attendance — Manual Entry' : 'Attendance',
    action: action === 'Manual entry replaced existing record'
      ? 'Attendance record replaced (manual entry)'
      : created
        ? manual ? 'Attendance record created (manual entry)' : 'Attendance record created'
        : 'Attendance record corrected',
    category: 'Attendance',
    companyIds: [emp.companyId],
    affected: `${emp.fullName} (${emp.employeeId}) · ${date}`,
    description: [reason, remarks].filter(Boolean).join('. '),
    previous: { clockIn: previous.clockIn, clockOut: previous.clockOut, status: previous.status },
    next,
  })
}

hrRoutes.post('/attendance/corrections', async (c) => {
  const hr = c.get('hr')
  const body = await readJson(c)
  const input = {
    employeeId: normalizeStaffId(body.employeeId) ?? '',
    date: text(body.date, 10),
    clockInTime: text(body.clockInTime, 5),
    clockOutTime: text(body.clockOutTime, 5),
    reason: text(body.reason, 200),
    remarks: text(body.remarks),
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw invalid({ date: 'Choose the attendance date.' })

  const now = new Date()
  const today = accraDateKey(now)
  const { ctx: facts, roster, settings } = await loadFacts({ from: input.date, to: input.date, staffIds: [input.employeeId], now })
  const ctx = facts as RecordContext
  const emp = roster[0]
  if (!emp) throw invalid({ employeeId: 'Choose an employee.' })
  assertCompany(c, emp.companyId, "You are not authorised for this employee's company.")

  const record: AttendanceRecord | null = input.date <= today ? buildRecord(emp, input.date, ctx) as RecordContext : null
  const minRemarks = attendanceRulesInForce(settings, today).minCorrectionRemarks
  const errors = validateCorrection(input, record, { minRemarks, today, nowMs: now.getTime() })
  if (hasErrors(errors) || !record) throw invalid(errors)

  const { clockIn, clockOut } = correctionTimes(input, record)
  const existing = ctx.corrections[recordKey(emp.employeeId, input.date)] ?? null
  const hadOriginal = Boolean(record.original.clockIn) || record.original.presentMarked
  const manualType = existing?.manualType ?? (hadOriginal ? 'corrected' : 'created')
  const action = existing || manualType !== 'created' ? 'Correction' : 'Manual record created'
  const previous = previousFrom(record)
  const stamp = now.toISOString()

  await applyChange([
    {
      table: 'attendance_corrections',
      op: 'upsert',
      conflict: ['employee_id', 'date'],
      row: {
        employee_id: emp.employeeId,
        date: input.date,
        company_id: emp.companyId,
        manual_type: manualType,
        entry_method: existing?.entryMethod ?? 'correction',
        clock_in: clockIn,
        clock_out: clockOut,
        updated_at: stamp,
      },
    },
    {
      table: 'attendance_correction_history',
      op: 'insert',
      row: {
        id: newId('COR'),
        employee_id: emp.employeeId,
        date: input.date,
        company_id: emp.companyId,
        action,
        changed_at: stamp,
        changed_by: hr.name,
        changed_by_role: hr.role,
        reason: input.reason,
        remarks: input.remarks,
        manual_type: manualType,
        previous,
        next: { clockIn, clockOut },
      },
    },
  ], correctionAudit(hr, emp, input.date, action, false, input.reason, input.remarks, previous, { clockIn, clockOut }))
  later(syncNotifications())
  return c.json({ ok: true })
})

const MAX_MANUAL_ROWS = 62

hrRoutes.post('/attendance/manual-entries', async (c) => {
  const hr = c.get('hr')
  const body = await readJson(c)
  const employeeId = normalizeStaffId(body.employeeId) ?? ''
  const replaceReason = text(body.replaceReason)
  const entries = (Array.isArray(body.entries) ? body.entries : []).map((e: Record<string, unknown>) => ({
    date: text(e?.date, 10),
    clockInTime: text(e?.clockInTime, 5),
    clockOutTime: text(e?.clockOutTime, 5),
    remarks: text(e?.remarks, 301),
    replace: e?.replace === true,
  }))
  if (!entries.length) throw invalid({ form: 'Add at least one attendance date.' })
  if (entries.length > MAX_MANUAL_ROWS) throw invalid({ form: `Enter at most ${MAX_MANUAL_ROWS} dates at a time.` })

  const valid = entries.map((e) => e.date).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()
  if (!valid.length) throw invalid({ form: 'Choose a date.' })
  const now = new Date()
  const { ctx: facts, roster } = await loadFacts({ from: valid[0], to: valid[valid.length - 1], staffIds: [employeeId], now })
  const ctx = facts as RecordContext
  const emp = roster[0]
  if (!emp) throw invalid({ form: 'Choose an employee.' })
  assertCompany(c, emp.companyId, "You are not authorised for this employee's company.")

  const rows = previewManualEntries(emp, entries, ctx)
  const invalidRows = rows.filter((r: { errors: object }) => hasErrors(r.errors))
  if (invalidRows.length) {
    throw invalid({ form: invalidRows[0].errors.form ?? `Fix ${invalidRows.length} row${invalidRows.length === 1 ? '' : 's'} before saving.` })
  }
  const needsReview = rows.filter((r: { state: string; replace: boolean }) => r.state.startsWith('exists') && !r.replace)
  if (needsReview.length) {
    throw invalid({ form: `${needsReview.length} date${needsReview.length === 1 ? ' already has' : 's already have'} an attendance record. Review each one and tick “Replace” to overwrite it, or remove the date.` })
  }
  const replacing = rows.filter((r: { state: string }) => r.state.startsWith('exists'))
  if (replacing.length && replaceReason.length < 10) {
    throw invalid({ replaceReason: 'Give a reason for replacing existing records (at least 10 characters).' })
  }

  const batchId = newId('MAN')
  const stamp = now.toISOString()
  const ops: unknown[] = []
  const audits: unknown[] = []
  rows.forEach((r: { date: string; state: string; remarks: string; record: Record<string, Record<string, unknown>> }) => {
    const { clockIn, clockOut } = correctionTimes(r, r.record)
    const existing = ctx.corrections[recordKey(employeeId, r.date)] ?? null
    const isReplace = r.state.startsWith('exists')
    const hadOriginal = Boolean(r.record.original.clockIn) || r.record.original.presentMarked
    const manualType = existing?.manualType ?? (hadOriginal ? 'corrected' : 'created')
    const action = isReplace ? 'Manual entry replaced existing record' : 'Manual entry created'
    const reason = isReplace ? replaceReason : 'Manual attendance entry'
    const previous = previousFrom(r.record)
    ops.push(
      {
        table: 'attendance_corrections',
        op: 'upsert',
        conflict: ['employee_id', 'date'],
        row: { employee_id: employeeId, date: r.date, company_id: emp.companyId, manual_type: manualType, entry_method: 'manual-entry', clock_in: clockIn, clock_out: clockOut, updated_at: stamp },
      },
      {
        table: 'attendance_correction_history',
        op: 'insert',
        row: {
          id: newId('COR'),
          employee_id: employeeId,
          date: r.date,
          company_id: emp.companyId,
          action,
          changed_at: stamp,
          changed_by: hr.name,
          changed_by_role: hr.role,
          reason,
          remarks: r.remarks,
          entry_method: 'manual-entry',
          entry_batch_id: batchId,
          manual_type: manualType,
          previous,
          next: { clockIn, clockOut },
        },
      },
    )
    audits.push(correctionAudit(hr, emp, r.date, action, true, reason, r.remarks, previous, { clockIn, clockOut }))
  })
  await applyChange(ops, audits)
  later(syncNotifications())
  return c.json({ created: rows.length - replacing.length, replaced: replacing.length, batchId })
})

/* --------------------------------------------------------------------------
 * Holidays
 * ------------------------------------------------------------------------ */

function formatDay(dateKey: string) {
  return formatAccraDate(dateKey, { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })
}

hrRoutes.post('/holidays', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const body = await readJson(c)
  const date = text(body.date, 10)
  const name = text(body.name, 200)
  const custom = await must(db.from('holidays').select('id, date, name')) ?? []
  const errors = validateHoliday({ date, name }, custom)
  if (hasErrors(errors)) throw invalid(errors)

  const holiday = { id: `hol-${crypto.randomUUID()}`, date, name, created_by: hr.name }
  await applyChange([{ table: 'holidays', op: 'insert', row: holiday }], audit(hr, {
    source: 'Settings',
    action: 'Holiday added',
    category: 'System Settings',
    companyIds: [],
    affected: `${name} — ${formatDay(date)}`,
    description: 'Applies to Retail and Operations. Not a working day; time worked counts as overtime.',
    previous: { holiday: 'None' },
    next: { holiday: name, date },
  }))
  later(syncNotifications())
  return c.json({ holiday: { id: holiday.id, date, name, createdBy: hr.name } }, 201)
})

hrRoutes.delete('/holidays/:id', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const holiday = await must(db.from('holidays').select('*').eq('id', c.req.param('id')).maybeSingle())
  if (!holiday) throw new ApiError(404, 'Only holidays set by HR can be removed.')
  await applyChange([{ table: 'holidays', op: 'delete', match: { id: holiday.id } }], audit(hr, {
    source: 'Settings',
    action: 'Holiday removed',
    category: 'System Settings',
    companyIds: [],
    affected: `${holiday.name} — ${formatDay(holiday.date)}`,
    description: 'The date is a normal working day again.',
    previous: { holiday: holiday.name, date: holiday.date },
    next: { holiday: 'None' },
  }))
  later(syncNotifications())
  return c.json({ ok: true })
})

/* --------------------------------------------------------------------------
 * Settings
 * ------------------------------------------------------------------------ */

const settingsAudit = (hr: HrUser, action: string, companyIds: string[], affected: string, description: string, change: { previous: unknown; next: unknown }) =>
  audit(hr, { action, category: 'System Settings', companyIds, affected, description, previous: change.previous, next: change.next })

function sectionChange(key: string, value: unknown, hr: HrUser) {
  return {
    table: 'settings_general',
    op: 'upsert',
    conflict: ['key'],
    row: { key, value, updated_at: new Date().toISOString(), updated_by: hr.name },
  }
}

const LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/

function logoValue(value: unknown, fallback: unknown) {
  if (value === undefined) return fallback ?? null
  if (value === null) return null
  if (typeof value === 'string' && value.length <= 700_000 && LOGO.test(value)) return value
  throw invalid({ logo: 'Use a PNG, JPEG or WebP image under 500 KB.' })
}

hrRoutes.put('/settings/general', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const body = await readJson(c)
  const values = {
    systemName: text(body.systemName, 80),
    description: text(body.description, 241),
    language: text(body.language, 10),
    dateFormat: text(body.dateFormat, 20),
    timeFormat: text(body.timeFormat, 4),
    landingPage: text(body.landingPage, 20),
  }
  const errors = validateGeneral(values)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const next = { ...settings.general, ...values, logo: logoValue(body.logo, settings.general.logo) }
  const change = diffValues(settings.general, next)
  if (!change.changed.length) throw invalid(NOTHING_CHANGED)
  await applyChange([sectionChange('general', next, hr)], settingsAudit(hr, 'General settings changed', [], 'General settings', `Changed: ${change.changed.join(', ')}`, change))
  return c.json({ ok: true })
})

/* --------------------------------------------------------------------------
 * Workplace QR displays
 * ------------------------------------------------------------------------ */

const SETUP_LINK_MINUTES = 60

async function displayFor(c: Ctx, id: string) {
  assertAnyCompany(c)
  const display = /^dsp-[a-f0-9]{16}$/.test(id)
    ? await must(db.from('workplace_displays').select('*').eq('id', id).maybeSingle())
    : null
  if (!display) throw new ApiError(404, 'Display not found.')
  return display
}

/** A one-time link that turns a device into this display, valid for an hour. */
async function setupLink() {
  const token = randomToken(24)
  return { token, hash: await sha256Hex(token), expiresAt: new Date(Date.now() + SETUP_LINK_MINUTES * 60000).toISOString() }
}

const displayAudit = (hr: HrUser, display: { name: string }, action: string, description: string) =>
  audit(hr, { source: 'Workplace displays', action, category: 'System Settings', companyIds: [...SHARED_DISPLAY_COMPANY_IDS], affected: display.name, description })

function parseNewDisplayExpiresAt(raw: unknown): string | null {
  if (raw == null || raw === '') return null
  if (typeof raw !== 'string') {
    throw invalid({ expiresAt: 'Choose a valid expiration date and time.' })
  }
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw invalid({ expiresAt: 'Choose a valid expiration date and time.' })
  }
  if (ms <= Date.now()) {
    throw invalid({ expiresAt: 'Expiration time must be in the future.' })
  }
  return new Date(ms).toISOString()
}

function parsePatchDisplayExpiresAt(raw: unknown): string | null {
  if (raw == null || raw === '') return null
  if (typeof raw !== 'string') {
    throw invalid({ expiresAt: 'Choose a valid expiration date and time.' })
  }
  const ms = Date.parse(raw)
  if (!Number.isFinite(ms)) {
    throw invalid({ expiresAt: 'Choose a valid expiration date and time.' })
  }
  return new Date(ms).toISOString()
}

hrRoutes.post('/displays', async (c) => {
  const hr = c.get('hr')
  assertAnyCompany(c)
  const body = await readJson(c)
  const requestedCompanyId = text(body.companyId, 40)
  const companyId = requestedCompanyId && hr.companyIds.includes(requestedCompanyId)
    ? requestedCompanyId
    : (hr.companyIds[0] || 'retail')
  assertCompany(c, companyId)
  const name = text(body.name, 60)
  if (name.length < 2) throw invalid({ name: 'Name the display after its place, for example "Tema warehouse entrance".' })
  const displayExpiresAt = parseNewDisplayExpiresAt(body.expiresAt)
  const existing = await found(db.from('workplace_displays').select('name').eq('status', 'active'))
  if (existing.some((row) => row.name.toLowerCase() === name.toLowerCase())) throw invalid({ name: 'A workplace display with that name already exists.' })

  const id = newDisplayId()
  const link = await setupLink()
  const row = {
    id,
    company_id: companyId,
    name,
    expires_at: displayExpiresAt,
    setup_token_hash: link.hash,
    setup_expires_at: link.expiresAt,
    created_by: hr.name,
  }
  await applyChange([{ table: 'workplace_displays', op: 'insert', row }], displayAudit(hr, row, 'Workplace display added', `Added the shared QR display "${name}" for Retail and Operations. It works once a device is set up with its link.`))
  return c.json({ id, setupToken: link.token, expiresAt: link.expiresAt, displayExpiresAt: row.expires_at ?? null })
})

hrRoutes.put('/displays/qr-settings', async (c) => {
  const hr = c.get('hr')
  assertAnyCompany(c)
  const body = await readJson(c)
  const errors = validateDisplayQr(body)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const displayQr = {
    codeStepSeconds: Number(body.codeStepSeconds),
    passMinutes: Number(body.passMinutes),
  }
  const change = diffValues(settings.displayQr, displayQr)
  await applyChange(
    [sectionChange('display_qr', displayQr, hr)],
    settingsAudit(
      hr,
      'Workplace QR expiry settings changed',
      [...SHARED_DISPLAY_COMPANY_IDS],
      'Workplace QR expiry',
      `QR refresh set to ${displayQr.codeStepSeconds}s; phone pass validity set to ${displayQr.passMinutes} min.`,
      change.changed.length ? change : { previous: settings.displayQr, next: displayQr },
    ),
  )
  return c.json({ ok: true, displayQr })
})

hrRoutes.patch('/displays/:id', async (c) => {
  const hr = c.get('hr')
  const display = await displayFor(c, c.req.param('id'))
  if (display.status !== 'active') throw new ApiError(409, 'This display was switched off. Add a new display instead.')
  const body = await readJson(c)

  const hasExpiry = Object.prototype.hasOwnProperty.call(body, 'expiresAt')
  const nextExpiresAt = hasExpiry ? parsePatchDisplayExpiresAt(body.expiresAt) : (display.expires_at ?? null)

  let nextName = display.name as string
  if (body.name !== undefined) {
    nextName = text(body.name, 60)
    if (nextName.length < 2) {
      throw invalid({ name: 'Name the display after its place, for example "Tema warehouse entrance".' })
    }
    if (nextName.toLowerCase() !== String(display.name).toLowerCase()) {
      const activeNames = await found(db.from('workplace_displays').select('id, name').eq('status', 'active'))
      if (activeNames.some((row) => row.id !== display.id && row.name.toLowerCase() === nextName.toLowerCase())) {
        throw invalid({ name: 'A workplace display with that name already exists.' })
      }
    }
  }

  await applyChange(
    [
      {
        table: 'workplace_displays',
        op: 'update',
        match: { id: display.id },
        row: { expires_at: nextExpiresAt, name: nextName },
      },
    ],
    displayAudit(
      hr,
      { name: nextName },
      'Workplace display updated',
      nextExpiresAt
        ? `Updated "${nextName}" expiration to ${nextExpiresAt}.`
        : `Cleared expiration on "${nextName}" (never expires until switched off).`,
    ),
  )
  return c.json({ ok: true, id: display.id, expiresAt: nextExpiresAt })
})

hrRoutes.post('/displays/:id/claim-here', async (c) => {
  const hr = c.get('hr')
  const display = await displayFor(c, c.req.param('id'))
  if (display.status !== 'active') throw new ApiError(409, 'This display was switched off. Add a new display instead.')
  if (display.expires_at && Date.parse(display.expires_at) <= Date.now()) {
    throw new ApiError(410, DISPLAY_EXPIRED, { code: 'site-display-expired' })
  }
  const now = new Date().toISOString()
  const secret = randomToken()
  const settings = await loadSettings()
  await applyChange(
    [
      {
        table: 'display_secrets',
        op: 'upsert',
        conflict: ['display_id'],
        row: { display_id: display.id, secret, created_at: now },
      },
      {
        table: 'workplace_displays',
        op: 'update',
        match: { id: display.id },
        row: { paired_at: now, setup_token_hash: null, setup_expires_at: null },
      },
    ],
    displayAudit(
      hr,
      display,
      'Workplace display opened on HR device',
      `Activated the shared QR display "${display.name}" (${SHARED_DISPLAY_COMPANIES_LABEL}) directly on the current device.`,
    ),
  )
  return c.json({
    displayId: display.id,
    name: display.name,
    companyId: display.company_id,
    companyName: SHARED_DISPLAY_COMPANIES_LABEL,
    secret,
    expiresAt: display.expires_at ?? null,
    codeStepSeconds: settings.displayQr.codeStepSeconds,
    passMinutes: settings.displayQr.passMinutes,
  })
})

hrRoutes.post('/displays/:id/setup-link', async (c) => {
  const hr = c.get('hr')
  const display = await displayFor(c, c.req.param('id'))
  if (display.status !== 'active') throw new ApiError(409, 'This display was switched off. Add a new display instead.')
  const link = await setupLink()
  await applyChange([{
    table: 'workplace_displays',
    op: 'update',
    match: { id: display.id },
    row: { setup_token_hash: link.hash, setup_expires_at: link.expiresAt },
  }], displayAudit(hr, display, 'Display setup link created', 'A new one-time setup link was created. The device in use keeps working until another device is set up with it.'))
  return c.json({ id: display.id, setupToken: link.token, expiresAt: link.expiresAt })
})

hrRoutes.post('/displays/:id/revoke', async (c) => {
  const hr = c.get('hr')
  const display = await displayFor(c, c.req.param('id'))
  if (display.status !== 'active') throw new ApiError(409, 'This display is already switched off.')
  await applyChange([
    { table: 'display_secrets', op: 'delete', match: { display_id: display.id } },
    { table: 'workplace_displays', op: 'update', match: { id: display.id }, row: { status: 'revoked', setup_token_hash: null, setup_expires_at: null } },
  ], displayAudit(hr, display, 'Workplace display switched off', 'Its QR codes stop working immediately. Past check-ins keep the display name.'))
  return c.json({ ok: true })
})

hrRoutes.put('/displays/required/:companyId', async (c) => {
  const hr = c.get('hr')
  const companyId = c.req.param('companyId')
  assertCompany(c, companyId, 'You are not authorised to change this company’s settings.')
  const body = await readJson(c)
  const required = body.required === true
  const current = await must(db.from('settings_company').select('require_workplace_code').eq('company_id', companyId).maybeSingle())
  if (!current) throw new ApiError(404, 'Company not found.')
  if (current.require_workplace_code === required) throw invalid(NOTHING_CHANGED)
  if (required) {
    const ready = await found(db.from('workplace_displays').select('id, display_secrets(display_id)').eq('status', 'active'))
    if (!ready.some((row) => (Array.isArray(row.display_secrets) ? row.display_secrets.length : row.display_secrets))) {
      throw invalid({ form: 'Set up at least one shared workplace display first, or nobody in the office could check in.' })
    }
  }
  const label = (on: boolean) => ({ 'Workplace QR code': on ? 'Required for office staff' : 'Not required' })
  await applyChange([{ table: 'settings_company', op: 'update', match: { company_id: companyId }, row: { require_workplace_code: required } }], audit(hr, {
    source: 'Workplace displays',
    action: required ? 'Workplace QR code required' : 'Workplace QR code no longer required',
    category: 'System Settings',
    companyIds: [companyId],
    affected: companyId,
    description: required
      ? 'Office staff must scan the QR code on a workplace display to check in or out. Field staff are not affected.'
      : 'Office staff can check in without scanning a workplace display.',
    previous: label(!required),
    next: label(required),
  }))
  return c.json({ ok: true })
})

hrRoutes.put('/settings/company/:companyId', async (c) => {
  const hr = c.get('hr')
  const companyId = c.req.param('companyId')
  assertCompany(c, companyId, 'You are not authorised to change this company’s settings.')
  const body = await readJson(c)
  const values = {
    displayName: text(body.displayName, 80),
    code: text(body.code, 5),
    phone: text(body.phone, 40),
    email: text(body.email, 200),
    address: text(body.address, 300),
    status: text(body.status, 10),
  }
  const errors = validateCompany(values)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const previous = settings.companies[companyId]
  if (!previous) throw new ApiError(404, 'Company not found.')
  const next = { ...previous, ...values, logo: logoValue(body.logo, previous.logo) }
  const change = diffValues(previous, next)
  if (!change.changed.length) throw invalid(NOTHING_CHANGED)
  await applyChange(
    [{ table: 'settings_company', op: 'update', match: { company_id: companyId }, row: { profile: next } }],
    settingsAudit(hr, 'Company settings changed', [companyId], next.displayName, `Changed: ${change.changed.join(', ')}. Employee IDs and attendance records are unchanged.`, change),
  )
  return c.json({ ok: true })
})

async function saveVersion(kind: string, companyId: string | null, effectiveFrom: string, values: unknown, hr: HrUser) {
  let query = db.from('settings_versions').select('id').eq('kind', kind).eq('effective_from', effectiveFrom)
  query = companyId ? query.eq('company_id', companyId) : query.is('company_id', null)
  const existing = await must(query.maybeSingle())
  const row = { values, changed_by: hr.name, changed_at: new Date().toISOString() }
  return existing
    ? { table: 'settings_versions', op: 'update', match: { id: existing.id }, row }
    : { table: 'settings_versions', op: 'insert', row: { kind, company_id: companyId, effective_from: effectiveFrom, ...row } }
}

hrRoutes.put('/settings/attendance', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const body = await readJson(c)
  const effectiveFrom = text(body.effectiveFrom, 10)
  const v = (body.values ?? {}) as Record<string, unknown>
  const errors = validateAttendanceRules(v, effectiveFrom, accraDateKey())
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const previous = versionFor(settings.attendanceVersions, effectiveFrom).values
  // Lateness comes from the late-coming time in Working Hours, so there is no
  // separate grace period here.
  const { graceMinutes: _unused, ...kept } = previous
  const next = {
    ...kept,
    clockOutWindowMinutes: Number(v.clockOutWindowMinutes),
    minCorrectionRemarks: Number(v.minCorrectionRemarks),
    missingClockIn: v.missingClockIn,
    incompleteHandling: v.incompleteHandling,
    correctionApproval: v.correctionApproval,
  }
  const change = diffValues(previous, next)
  if (!change.changed.length) throw invalid(NOTHING_CHANGED)
  await applyChange(
    [await saveVersion('attendance', null, effectiveFrom, next, hr)],
    settingsAudit(hr, 'Attendance rules changed', [], 'Attendance rules', `Effective from ${effectiveFrom}. Changed: ${change.changed.join(', ')}. Earlier attendance keeps the rules in force at the time.`, change),
  )
  later(syncNotifications())
  return c.json({ ok: true })
})

hrRoutes.put('/settings/working-hours/:companyId', async (c) => {
  const hr = c.get('hr')
  const companyId = c.req.param('companyId')
  assertCompany(c, companyId, 'You are not authorised to change this company’s working hours.')
  const body = await readJson(c)
  const effectiveFrom = text(body.effectiveFrom, 10)
  const v = (body.values ?? {}) as Record<string, unknown>
  const errors = validateWorkingHours(v, effectiveFrom, accraDateKey())
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const versions = settings.workingHoursVersions[companyId]
  if (!versions) throw new ApiError(404, 'Company not found.')
  const previous = versionFor(versions, effectiveFrom).values
  const next = {
    workingDays: [...new Set(v.workingDays as number[])].sort((a, b) => a - b),
    startTime: v.startTime,
    lateAfter: v.lateAfter,
    endTime: v.endTime,
    overtimeStart: v.overtimeStart,
    breakStart: v.breakStart,
    breakMinutes: Number(v.breakMinutes),
  }
  const change = diffValues(previous, next)
  if (!change.changed.length) throw invalid(NOTHING_CHANGED)
  await applyChange(
    [await saveVersion('working-hours', companyId, effectiveFrom, next, hr)],
    settingsAudit(hr, 'Working hours changed', [companyId], `${settings.companies[companyId].displayName} default hours`, `Effective from ${effectiveFrom}.`, change),
  )
  later(syncNotifications())
  return c.json({ ok: true })
})

hrRoutes.put('/settings/overtime/:companyId', async (c) => {
  const hr = c.get('hr')
  const companyId = c.req.param('companyId')
  assertCompany(c, companyId, 'You are not authorised to change this company’s overtime rate.')
  const body = await readJson(c)
  const effectiveFrom = text(body.effectiveFrom, 10)
  const errors = validateOvertimeRate(body.rate, effectiveFrom, accraDateKey())
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const versions = settings.payVersions[companyId]
  if (!versions) throw new ApiError(404, 'Company not found.')
  const previous = versionFor(versions, effectiveFrom).values
  const next = { overtimeRate: Number(body.rate) }
  if (previous.overtimeRate === next.overtimeRate) throw invalid(NOTHING_CHANGED)
  await applyChange(
    [await saveVersion('pay', companyId, effectiveFrom, next, hr)],
    settingsAudit(hr, 'Overtime rate changed', [companyId], `${settings.companies[companyId].displayName} overtime rate`, `GH₵${previous.overtimeRate} → GH₵${next.overtimeRate} per hour, effective ${effectiveFrom}. Earlier days keep the rate in force at the time.`, { previous: { overtimeRate: previous.overtimeRate }, next }),
  )
  return c.json({ ok: true })
})

hrRoutes.put('/settings/vat/:companyId', async (c) => {
  const hr = c.get('hr')
  const companyId = c.req.param('companyId')
  assertCompany(c, companyId, 'You are not authorised to change this company’s VAT rate.')
  const body = await readJson(c)
  const errors = validateVat(body.rate)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  if (!settings.vat[companyId]) throw new ApiError(404, 'Company not found.')
  const previous = settings.vat[companyId].rate
  const next = Number(body.rate)
  if (previous === next) throw invalid(NOTHING_CHANGED)
  await applyChange(
    [{ table: 'settings_company', op: 'update', match: { company_id: companyId }, row: { vat_rate: next, vat_updated_by: hr.name, vat_updated_at: new Date().toISOString() } }],
    settingsAudit(hr, 'VAT rate changed', [companyId], `${settings.companies[companyId].displayName} VAT`, `${previous}% → ${next}%. VAT is a separate tax setting and is not deducted from overtime pay.`, { previous: { vatRate: previous }, next: { vatRate: next } }),
  )
  return c.json({ ok: true })
})

async function saveMonitoringSettings(c: Ctx) {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const v = await readJson(c)
  const errors = validateMonitoring(v)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const checksPerDay = Number(v.checksPerDay ?? settings.monitoring.checksPerDay ?? CHECKS_PER_SHIFT)
  const defaultGeofenceRadius = Number(v.defaultGeofenceRadius)
  const nearBranchRadius = Number(
    v.nearBranchRadius ?? settings.monitoring.nearBranchRadius ?? Math.max(500, defaultGeofenceRadius * 2),
  )
  const gpsAccuracyCushion = Number(v.gpsAccuracyCushion ?? settings.monitoring.gpsAccuracyCushion ?? 100)
  const applyRadiusToAllShops = v.applyRadiusToAllShops === true
  const next = {
    ...settings.monitoring,
    checksPerDay,
    defaultGeofenceRadius,
    nearBranchRadius,
    gpsAccuracyCushion,
    responseWindowMinutes: Number(v.responseWindowMinutes),
    repeatedExceptionThreshold: Number(v.repeatedExceptionThreshold),
    faceRequired: Boolean(v.faceRequired),
    gpsRequired: Boolean(v.gpsRequired),
    smsEnabled: Boolean(v.smsEnabled),
    locationProvider: v.locationProvider ?? settings.monitoring.locationProvider ?? 'none',
  }
  const change = diffValues(settings.monitoring, next)
  if (!change.changed.length && !applyRadiusToAllShops) throw invalid(NOTHING_CHANGED)

  const ops: unknown[] = []
  if (change.changed.length) {
    ops.push(sectionChange('monitoring', next, hr))
  }
  if (applyRadiusToAllShops) {
    for (const companyId of hr.companyIds) {
      ops.push({
        table: 'shops',
        op: 'update',
        match: { company_id: companyId },
        row: { geofence_radius: defaultGeofenceRadius },
      })
    }
  }

  const changedSummary = [
    ...change.changed,
    ...(applyRadiusToAllShops ? [`applied ${defaultGeofenceRadius} m radius to all shops`] : []),
  ]
  await applyChange(
    ops,
    settingsAudit(
      hr,
      'Monitoring settings changed',
      applyRadiusToAllShops ? hr.companyIds : [],
      'Field Staff Monitoring settings',
      `Changed: ${changedSummary.join(', ')}.`,
      change.changed.length
        ? change
        : { previous: { shopRadiusBulk: 'individual' }, next: { shopRadiusBulk: `${defaultGeofenceRadius} m` } },
    ),
  )

  let scheduled = 0
  let cancelled = 0
  let dispatched = 0
  try {
    const now = new Date()
    if (next.smsEnabled) {
      const gen = await scheduleVerificationForToday({ now })
      scheduled += gen.scheduled ?? 0
    }
    const rec = await reconcileVerificationForToday({ now })
    scheduled += rec.scheduled ?? 0
    cancelled += rec.cancelled ?? 0
    if (next.smsEnabled) {
      const disp = await dispatchDueVerificationChecks(now)
      dispatched = disp.sent ?? 0
    }
  } catch (error) {
    console.error('post-monitoring-save schedule/dispatch failed', error)
  }
  return c.json({ ok: true, scheduled, cancelled, dispatched })
}

hrRoutes.put('/settings/monitoring', saveMonitoringSettings)
hrRoutes.post('/settings/monitoring', saveMonitoringSettings)

hrRoutes.get('/settings/sms-gateway', async (c) => {
  await assertAllCompanies(c)
  await getActiveSmsGatewayOverride(true)
  return c.json(await getSmsGatewayStatusSummary(undefined, { includeBalance: true }))
})

hrRoutes.get('/settings/sms-gateway/status/:messageId', async (c) => {
  await assertAllCompanies(c)
  const msgId = c.req.param('messageId') ?? ''
  return c.json(await checkTxtConnectMessageStatus(msgId))
})

hrRoutes.put('/settings/sms-gateway', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const body = await readJson(c)
  const allowedProviders = new Set(['txtconnect', 'arkesel', 'mnotify', 'log', 'none'])
  const rawProvider = String(body.provider ?? '').trim().toLowerCase()
  if (!allowedProviders.has(rawProvider)) {
    throw invalid({ provider: 'Choose TxtConnect, Arkesel, mNotify, or Off.' })
  }

  const keepExistingKey = body.keepExistingKey === true && (!body.apiKey || !String(body.apiKey).trim())
  const cleanedKey = cleanSmsApiKey(typeof body.apiKey === 'string' ? body.apiKey : '')
  const cleanedSender = cleanSmsSenderId(typeof body.senderId === 'string' ? body.senderId : '')

  if (['txtconnect', 'arkesel', 'mnotify'].includes(rawProvider)) {
    const currentStatus = await getSmsGatewayStatusSummary()
    if (!cleanedSender) {
      throw invalid({ senderId: 'Enter your approved SMS Sender ID (up to 11 letters/digits).' })
    }
    if (!cleanedKey && !(keepExistingKey && currentStatus.hasApiKey)) {
      throw invalid({ apiKey: 'Paste the SMS API Key from your SMS provider dashboard.' })
    }
  }

  await rpc('save_sms_gateway_config', {
    p_provider: rawProvider,
    p_api_key: cleanedKey || null,
    p_sender_id: cleanedSender || null,
    p_keep_existing_key: keepExistingKey,
    p_updated_by: hr.name,
  })
  const fresh = await rpc<SmsGatewayOverride>('get_sms_gateway_config').catch(() => null)
  primeSmsGatewayOverride(fresh)

  await applyChange(
    [],
    audit(hr, {
      source: 'Settings',
      action: 'SMS gateway updated',
      category: 'System Settings',
      companyIds: [],
      affected: `${rawProvider}${cleanedSender ? ` (${cleanedSender})` : ''}`,
      description: `Updated SMS gateway provider to "${rawProvider}"${cleanedSender ? ` with Sender ID "${cleanedSender}"` : ''}.`,
    }),
  )

  return c.json({ ok: true, ...(await getSmsGatewayStatusSummary(undefined, { includeBalance: true })) })
})

hrRoutes.post('/settings/monitoring/test-sms', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  await rateLimit(`test-sms:${hr.id}`, 5, 600)
  const raw = await c.req.json().catch(() => ({}))
  const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

  const result = await runMonitoringTestSms(body, {
    sendSmsDetailed,
    fallbackCompanyPhones: async () => {
      const settings = await loadSettings()
      return Object.values(settings.companies ?? {})
        // deno-lint-ignore no-explicit-any
        .map((company: any) => String(company?.phone ?? ''))
        .filter(Boolean)
    },
    recordAudit: async ({ recipientTail, delivery }) => {
      await applyChange(
        [],
        audit(hr, {
          source: 'Settings',
          action: 'Monitoring test SMS',
          category: 'System Settings',
          companyIds: [],
          affected: recipientTail,
          description: delivery.ok
            ? `Test SMS accepted by ${delivery.provider}.`
            : `Test SMS failed (${delivery.provider}): ${delivery.reason ?? 'unknown error'}.`,
        }),
      )
    },
  })
  return c.json(result)
})

hrRoutes.put('/settings/notifications', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const prefs = await readJson(c)
  const errors = validateNotificationPrefs(prefs)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const change = diffValues(settings.notifications, prefs)
  if (!change.changed.length) throw invalid(NOTHING_CHANGED)
  const labels = NOTIFICATION_GROUPS as Record<string, { label: string }>
  await applyChange(
    [sectionChange('notifications', { ...settings.notifications, ...prefs }, hr)],
    settingsAudit(hr, 'Notification settings changed', [], 'Notification preferences', `Changed: ${change.changed.map((key) => labels[key].label).join(', ')}. Applies to notifications raised from now on.`, change),
  )
  return c.json({ ok: true })
})

hrRoutes.put('/settings/sms-notifications', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const raw = await readJson(c)
  const errors = validateSmsNotificationPrefs(raw)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const next = normalizeSmsNotificationPrefs(raw)
  const change = diffValues(settings.smsNotifications, next)
  if (!change.changed.length) throw invalid(NOTHING_CHANGED)
  await applyChange(
    [sectionChange('sms_notifications', next, hr)],
    settingsAudit(
      hr,
      'SMS notification rules changed',
      [],
      'SMS event notifications',
      `Updated SMS notification rules (${change.changed.join(', ')}).`,
      change,
    ),
  )
  return c.json({ ok: true, smsNotifications: next })
})

hrRoutes.put('/settings/security', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const v = await readJson(c)
  const errors = validateSecurity(v)
  if (hasErrors(errors)) throw invalid(errors)
  const settings = await loadSettings()
  const next = {
    ...settings.security,
    sessionTimeoutMinutes: Number(v.sessionTimeoutMinutes),
    loginAttemptLimit: Number(v.loginAttemptLimit),
    passwordMinLength: Number(v.passwordMinLength),
    passwordRequireMixed: Boolean(v.passwordRequireMixed),
  }
  const change = diffValues(settings.security, next)
  if (!change.changed.length) throw invalid(NOTHING_CHANGED)
  await applyChange([sectionChange('security', next, hr)], settingsAudit(hr, 'Security preferences changed', [], 'Security settings', `Changed: ${change.changed.join(', ')}.`, change))
  return c.json({ ok: true })
})

/* --------------------------------------------------------------------------
 * Shops
 * ------------------------------------------------------------------------ */

const LOCATION_SOURCES: Record<string, string> = {
  geocoded: 'found by location lookup and confirmed by HR',
  'map-adjusted': 'placed on the map by HR',
  manual: 'entered by HR',
  captured: 'captured at the shop and confirmed by HR',
}

/** A pending suggestion for this shop, with the name of the person who took the reading. */
async function pendingProposal(id: string, shopId: string | null = null) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null
  let query = db.from('shop_location_proposals').select('*').eq('id', id).eq('status', 'pending')
  if (shopId) query = query.eq('shop_id', shopId)
  const proposal = await must(query.maybeSingle())
  if (!proposal) return null
  const employee = await must(db.from('employees').select('full_name').eq('staff_id', proposal.staff_id).maybeSingle())
  return { ...proposal, proposer: employee?.full_name || proposal.staff_id }
}

const MAX_ASSIGNED_SHOPS = 7

function normalizeRequestedStaffIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const id = normalizeStaffId(item)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

async function appendShopToEmployeesOps(
  companyId: string,
  shopId: string,
  shopDisplayName: string,
  rawStaffIds: unknown,
  hr: HrUser,
  mode: 'append' | 'primary' = 'append',
) {
  const staffIds = normalizeRequestedStaffIds(rawStaffIds)
  if (!staffIds.length) {
    return { ops: [] as unknown[], audits: [] as Record<string, unknown>[], assignedStaffIds: [] as string[] }
  }

  const empRows = await found(
    db.from('employees')
      .select('staff_id, company_id, full_name, position, assigned_shop_id, status')
      .eq('company_id', companyId)
      .in('staff_id', staffIds),
  )
  // deno-lint-ignore no-explicit-any
  const byId = new Map<string, Record<string, any>>(empRows.map((row: Record<string, any>) => [String(row.staff_id), row]))

  const ops: unknown[] = []
  const audits: Record<string, unknown>[] = []
  const assignedStaffIds: string[] = []

  for (const staffId of staffIds) {
    const emp = byId.get(staffId)
    if (!emp || emp.status !== 'ACTIVE') {
      throw invalid({ assignStaffIds: `Active employee ${staffId} was not found in this company.` })
    }
    if (!needsShopList(emp.position)) {
      throw invalid({ assignStaffIds: `${emp.full_name} (${emp.staff_id}) is not in a field shop role.` })
    }

    const storedList = await currentShopList(emp.staff_id)
    const prev = storedList.length
      ? storedList
      : (emp.assigned_shop_id ? [String(emp.assigned_shop_id)] : [])
    const alreadyHas = prev.includes(shopId)

    if (!alreadyHas && prev.length >= MAX_ASSIGNED_SHOPS) {
      throw invalid({
        assignStaffIds: `${emp.full_name} (${emp.staff_id}) already has the maximum of ${MAX_ASSIGNED_SHOPS} assigned shops.`,
      })
    }

    const next = mode === 'primary'
      ? [shopId, ...prev.filter((id) => id !== shopId)]
      : (alreadyHas ? prev : [...prev, shopId])

    const changed = next.length !== prev.length || next.some((id, idx) => id !== prev[idx])
    if (!changed) {
      assignedStaffIds.push(emp.staff_id)
      continue
    }

    ops.push(
      ...shopListOps(
        {
          staff_id: emp.staff_id,
          company_id: emp.company_id,
          full_name: emp.full_name,
          position: emp.position,
          assigned_shop_id: emp.assigned_shop_id ?? null,
        },
        hr,
        next,
        prev,
      ),
    )
    audits.push(
      audit(hr, {
        source: 'Shop Directory',
        action: 'Employee shop list changed',
        category: 'Shifts & Shops',
        companyIds: [companyId],
        affected: `${emp.full_name} (${emp.staff_id})`,
        description: `Assigned ${shopDisplayName} (${next.length} of ${MAX_ASSIGNED_SHOPS} shops on list).`,
        previous: { shopCount: prev.length },
        next: { shopCount: next.length, addedShop: shopDisplayName },
      }),
    )
    assignedStaffIds.push(emp.staff_id)
  }

  return { ops, audits, assignedStaffIds }
}

hrRoutes.post('/shops/:shopId/assign', async (c) => {
  const hr = c.get('hr')
  const row = await must(db.from('shops').select('*').eq('shop_id', c.req.param('shopId')).maybeSingle())
  if (!row || row.status !== 'active') throw invalid({ form: 'Shop not found.' })
  assertCompany(c, row.company_id)
  const shop = shopFromRow(row)
  const body = await readJson(c)
  const rawIds = body.staffIds ?? body.assignStaffIds
  const mode = body.mode === 'primary' ? 'primary' : 'append'
  const requested = normalizeRequestedStaffIds(rawIds)
  if (!requested.length) {
    throw invalid({ assignStaffIds: 'Choose at least one field employee to assign to this shop.' })
  }

  const assignment = await appendShopToEmployeesOps(row.company_id, row.shop_id, shop.displayName, requested, hr, mode)
  if (assignment.ops.length) {
    await applyChange(assignment.ops, assignment.audits)
    later(syncNotifications())
  }
  return c.json({ ok: true, assignedStaffIds: assignment.assignedStaffIds })
})

hrRoutes.patch('/shops/:shopId/location', async (c) => {
  const hr = c.get('hr')
  const row = await must(db.from('shops').select('*').eq('shop_id', c.req.param('shopId')).maybeSingle())
  if (!row) throw invalid({ form: 'Shop not found.' })
  assertCompany(c, row.company_id)
  const shop = shopFromRow(row)
  const body = await readJson(c)
  const now = new Date().toISOString()

  // Optional per-shop geofence radius update (25–2000 m)
  let nextRadius: number | null = null
  if (body.geofenceRadius !== undefined && body.geofenceRadius !== null && body.geofenceRadius !== '') {
    const parsedRadius = typeof body.geofenceRadius === 'boolean' || typeof body.geofenceRadius === 'object'
      ? NaN
      : Number(body.geofenceRadius)
    if (!Number.isInteger(parsedRadius) || parsedRadius < 25 || parsedRadius > 2000) {
      throw invalid({ geofenceRadius: 'Geofence radius must be a whole number between 25 and 2000 metres.' })
    }
    nextRadius = parsedRadius
  }

  // Accepting a reading taken at the shop: the coordinates come from the
  // suggestion itself, never from the request.
  const proposalId = text(body.proposalId, 40)
  const proposal = proposalId ? await pendingProposal(proposalId, row.shop_id) : null
  if (proposalId && !proposal) throw invalid({ form: 'That suggestion is no longer waiting. Reload and try again.' })

  const hasCoordsPayload = Boolean(proposal) || (body.latitude !== undefined && body.latitude !== null && body.latitude !== '')
  let locationSource = 'captured'
  let label: string | null = null
  let coordinates: { latitude: number; longitude: number } | null = null
  if (proposal) {
    coordinates = { latitude: proposal.latitude, longitude: proposal.longitude }
    label = `Captured at the shop by ${proposal.proposer} (±${proposal.accuracy_m} m)`
  } else if (hasCoordsPayload || nextRadius == null) {
    const errors: Record<string, string> = { ...validateCoordinates(body.latitude, body.longitude) }
    if (body.latitude === '' || body.latitude == null) errors.latitude = errors.latitude ?? 'Choose a location first.'
    locationSource = text(body.locationSource, 20)
    // "captured" is only ever set by accepting a suggestion.
    if (!LOCATION_SOURCES[locationSource] || locationSource === 'captured') errors.form = 'Say how the location was set.'
    if (hasErrors(errors)) throw invalid(errors)
    coordinates = { latitude: Number(body.latitude), longitude: Number(body.longitude) }
    label = text(body.locationLabel, 300) || null
  }

  const assignment = await appendShopToEmployeesOps(
    row.company_id,
    row.shop_id,
    shop.displayName,
    body.assignStaffIds,
    hr,
    body.assignMode === 'primary' ? 'primary' : 'append',
  )

  const next: Record<string, unknown> = {
    ...(coordinates
      ? {
          ...coordinates,
          location_source: locationSource,
          location_label: label,
          location_confirmed_by: hr.name,
          location_confirmed_at: now,
        }
      : {}),
    ...(nextRadius != null ? { geofence_radius: nextRadius } : {}),
  }
  const decided = { decided_by: hr.name, decided_at: now }
  const ops: unknown[] = [{ table: 'shops', op: 'update', match: { shop_id: row.shop_id }, row: next }, ...assignment.ops]
  if (proposal) {
    // The other readings for this shop are settled by this decision too.
    ops.push(
      { table: 'shop_location_proposals', op: 'update', match: { shop_id: row.shop_id, status: 'pending' }, row: { status: 'dismissed', ...decided } },
      { table: 'shop_location_proposals', op: 'update', match: { id: proposal.id }, row: { status: 'accepted', ...decided } },
    )
  }
  const locationAudit = audit(hr, {
    source: 'Shop Directory',
    action: coordinates
      ? (shop.latitude == null ? 'Shop location set' : 'Shop location changed')
      : 'Shop geofence radius changed',
    category: 'Shifts & Shops',
    companyIds: [row.company_id],
    affected: shop.displayName,
    description: [
      coordinates ? `Location ${LOCATION_SOURCES[locationSource]}.${label ? ` ${label}` : ''}` : '',
      nextRadius != null && nextRadius !== row.geofence_radius ? `Geofence radius ${row.geofence_radius} m → ${nextRadius} m.` : '',
    ].filter(Boolean).join(' '),
    previous: { coordinates: formatShopCoordinates(shop), geofenceRadius: `${row.geofence_radius} m` },
    next: {
      coordinates: coordinates ? formatShopCoordinates(next) : formatShopCoordinates(shop),
      geofenceRadius: `${nextRadius ?? row.geofence_radius} m`,
    },
  })
  await applyChange(ops, assignment.audits.length ? [locationAudit, ...assignment.audits] : locationAudit)
  if (assignment.ops.length) later(syncNotifications())
  return c.json({ ok: true, assignedStaffIds: assignment.assignedStaffIds })
})

/** HR decides a reading taken at the shop is not the shop's location. The shop is not changed. */
hrRoutes.post('/shop-location-proposals/:id/dismiss', async (c) => {
  const hr = c.get('hr')
  const proposal = await pendingProposal(c.req.param('id'))
  if (!proposal) throw invalid({ form: 'That suggestion is no longer waiting. Reload and try again.' })
  assertCompany(c, proposal.company_id)
  const row = await must(db.from('shops').select('*').eq('shop_id', proposal.shop_id).maybeSingle())
  await applyChange([{
    table: 'shop_location_proposals',
    op: 'update',
    match: { id: proposal.id },
    row: { status: 'dismissed', decided_by: hr.name, decided_at: new Date().toISOString() },
  }], audit(hr, {
    source: 'Shop Directory',
    action: 'Suggested shop location dismissed',
    category: 'Shifts & Shops',
    companyIds: [proposal.company_id],
    affected: row ? shopFromRow(row).displayName : proposal.shop_id,
    description: `Reading taken at the shop by ${proposal.proposer} (±${proposal.accuracy_m} m) was not used.`,
  }))
  return c.json({ ok: true })
})

/** HR creates a shop directly in the Shop Directory, with optional confirmed GPS coordinates. */
// Removing a shop marks it inactive: it leaves the directory, registration and
// check-in, while past attendance, visits and verifications keep pointing at it.
// Refused while any employee still has it on their shop list.
hrRoutes.delete('/shops/:shopId', async (c) => {
  const hr = c.get('hr')
  const row = await must(db.from('shops').select('*').eq('shop_id', c.req.param('shopId')).maybeSingle())
  if (!row) throw invalid({ form: 'Shop not found.' })
  assertCompany(c, row.company_id, 'You are not authorised to remove shops for this company.')
  if (row.status !== 'active') return c.json({ ok: true, alreadyRemoved: true })

  const onLists = await must(db.from('employee_shops').select('staff_id').eq('shop_id', row.shop_id))
  if (onLists.length) {
    const ids = onLists.map((r: { staff_id: string }) => r.staff_id)
    const people = await must(db.from('employees').select('staff_id, full_name').in('staff_id', ids))
    const names = people.map((p: { staff_id: string; full_name: string }) => `${p.full_name} (${p.staff_id})`)
    throw invalid({
      form: `This shop is on ${ids.length} employee${ids.length === 1 ? "'s" : "s'"} shop list: ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` and ${names.length - 5} more` : ''}. Move them to another shop first, then remove it.`,
    })
  }

  const shop = shopFromRow(row)
  await applyChange(
    [{ table: 'shops', op: 'update', match: { shop_id: row.shop_id }, row: { status: 'inactive' } }],
    audit(hr, {
      source: 'Shop Directory',
      action: 'Shop removed',
      category: 'Shifts & Shops',
      companyIds: [row.company_id],
      affected: shop.displayName,
      description: 'Removed from the shop directory. Past attendance, visits and verifications at this shop are kept.',
      previous: { status: 'active', coordinates: formatShopCoordinates(shop) },
      next: { status: 'inactive' },
    }),
  )
  return c.json({ ok: true })
})

hrRoutes.post('/shops', async (c) => {
  const hr = c.get('hr')
  const body = await readJson(c)
  const requestedCompanyId = text(body.companyId, 60)
  if (!requestedCompanyId) {
    throw invalid({ companyId: 'Choose a company first.' })
  }
  assertCompany(c, requestedCompanyId, 'You are not authorised to add shops for this company.')

  const [company, settings] = await Promise.all([
    must(db.from('companies').select('id, staff_id_prefix').eq('id', requestedCompanyId).maybeSingle()),
    loadSettings(),
  ])
  if (!company) {
    throw new ApiError(404, 'Company not found.', { errors: { companyId: 'Company not found.' } })
  }

  // deno-lint-ignore no-explicit-any
  const parsed = validateHrManualShop(body, {
    defaultGeofenceRadius: settings.monitoring.defaultGeofenceRadius ?? DEFAULT_BRANCH_RADIUS_M,
  }) as any
  if (parsed.errors) throw invalid(parsed.errors)
  const v = parsed.value as {
    companyId: string
    shopName: string
    town: string
    area: string
    address: string
    geofenceRadius: number
    latitude: number | null
    longitude: number | null
    locationSource: string | null
    locationLabel: string | null
  }

  const escapedName = v.shopName.replace(/[%_\\]/g, '\\$&')
  const sameNameRows = await found(
    db.from('shops')
      .select('shop_id, shop_name, town, area')
      .eq('company_id', v.companyId)
      .ilike('shop_name', escapedName),
  )
  const isDuplicate = sameNameRows.some(
    // deno-lint-ignore no-explicit-any
    (row: Record<string, any>) =>
      String(row.shop_name ?? '').trim().toLowerCase() === v.shopName.toLowerCase() &&
      String(row.town ?? '').trim().toLowerCase() === v.town.toLowerCase() &&
      String(row.area ?? '').trim().toLowerCase() === v.area.toLowerCase(),
  )
  if (isDuplicate) {
    const placeLabel = [v.area, v.town].filter(Boolean).join(', ')
    throw invalid({
      shopName: `"${v.shopName}" in ${placeLabel} already exists in this company's Shop Directory.`,
    })
  }

  const prefix = String(company.staff_id_prefix || v.companyId)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 8) || 'shop'
  const slugPart = `${v.shopName} ${v.area || v.town}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32)
  const shopId = `shop-${prefix}-${slugPart || 'manual'}-${crypto.randomUUID().replace(/-/g, '').slice(0, 8)}`
  const now = new Date().toISOString()
  const hasCoords = v.latitude != null && v.longitude != null

  const row = {
    shop_id: shopId,
    company_id: v.companyId,
    shop_name: v.shopName,
    town: v.town,
    area: v.area,
    address: v.address,
    geofence_radius: v.geofenceRadius,
    latitude: hasCoords ? v.latitude : null,
    longitude: hasCoords ? v.longitude : null,
    location_source: hasCoords ? v.locationSource : null,
    location_label: hasCoords ? v.locationLabel : null,
    location_confirmed_by: hasCoords ? hr.name : null,
    location_confirmed_at: hasCoords ? now : null,
    status: 'active',
    source: 'HR',
    created_by: hr.name,
    created_at: now,
  }

  const formatted = shopFromRow(row)
  const assignment = await appendShopToEmployeesOps(
    v.companyId,
    shopId,
    formatted.displayName,
    body.assignStaffIds,
    hr,
    body.assignMode === 'primary' ? 'primary' : 'append',
  )
  const shopAddedAudit = audit(hr, {
    source: 'Shop Directory',
    action: 'Shop added',
    category: 'Shifts & Shops',
    companyIds: [v.companyId],
    affected: formatted.displayName,
    description: hasCoords
      ? `Added manually with GPS coordinates (${LOCATION_SOURCES[v.locationSource ?? 'manual']}), ${v.geofenceRadius} m geofence.`
      : `Added manually without GPS coordinates yet (${v.geofenceRadius} m geofence).`,
    previous: { shop: 'None' },
    next: {
      shop: formatted.displayName,
      coordinates: formatShopCoordinates(row),
      geofenceRadius: `${v.geofenceRadius} m`,
    },
  })
  try {
    await applyChange(
      [{ table: 'shops', op: 'insert', row }, ...assignment.ops],
      assignment.audits.length ? [shopAddedAudit, ...assignment.audits] : shopAddedAudit,
    )
    if (assignment.ops.length) later(syncNotifications())
  } catch (error) {
    if (error instanceof ApiError && error.extra?.code === 'conflict') {
      const placeLabel = [v.area, v.town].filter(Boolean).join(', ')
      throw invalid({
        shopName: `"${v.shopName}" in ${placeLabel} already exists in this company's Shop Directory.`,
      })
    }
    throw error
  }

  const stored = await must(db.from('shops').select('*').eq('shop_id', shopId).maybeSingle())
  return c.json({ shop: shopFromRow(stored ?? row), assignedStaffIds: assignment.assignedStaffIds }, 201)
})

/** Finds candidate locations for HR to confirm. Nothing is saved on the shop here. */
// Coordinates → the named place there and its town, area and address, so HR
// adding a shop does not have to type them. Shops already in the directory
// within 100 m are returned too, so HR can spot a duplicate.
hrRoutes.get('/geocode/reverse', async (c) => {
  const hr = c.get('hr')
  const parsed = parseReverseQuery(c.req.query('lat'), c.req.query('lon')) as any
  if (!parsed.ok) return c.json({ status: 'invalid', candidates: [], message: parsed.message })
  const { latitude, longitude } = parsed

  // Shops already in the directory nearby (about ±220 m box, then exact distance).
  let nearQuery = db
    .from('shops')
    .select('shop_id, shop_name, town, area, latitude, longitude')
    .eq('status', 'active')
    .gte('latitude', latitude - 0.002).lte('latitude', latitude + 0.002)
    .gte('longitude', longitude - 0.002).lte('longitude', longitude + 0.002)
    .limit(40)
  if (Array.isArray(hr.companyIds) && hr.companyIds.length > 0) nearQuery = nearQuery.in('company_id', hr.companyIds)
  const existingShops = nearbyDirectoryShops(await found(nearQuery), latitude, longitude)

  const settings = await loadSettings()
  if ((settings.monitoring.locationProvider ?? 'none') === 'none') {
    return c.json({ status: 'not-configured', candidates: [], existingShops, message: 'Automatic location lookup is switched off in Settings.' })
  }
  await rateLimit(`geocode:${hr.id}`, 30, 60)
  const outcome = await resolveReverseLookup({ latitude, longitude })
  return c.json({ ...outcome, existingShops })
})

hrRoutes.get('/geocode', async (c) => {
  const hr = c.get('hr')
  const settings = await loadSettings()
  if ((settings.monitoring.locationProvider ?? 'none') === 'none') {
    return c.json({ status: 'not-configured', results: [], message: 'Automatic location lookup is not configured.' })
  }

  // deno-lint-ignore no-explicit-any
  const parsed = buildGeocodeQuery({
    q: c.req.query('q'),
    shopName: c.req.query('shopName'),
    area: c.req.query('area'),
    town: c.req.query('town'),
    address: c.req.query('address'),
  }) as any
  if (!parsed.ok) {
    return c.json({
      status: parsed.status,
      results: [],
      message: parsed.message,
    })
  }

  await rateLimit(`geocode:${hr.id}`, 30, 60)

  const dayAgo = new Date(Date.now() - 86400000).toISOString()
  const outcome = await resolveGeocodeLookup({
    query: parsed.query,
    key: parsed.key,
    searchTerm: parsed.searchTerm,
    readCache: async (cacheKey: string) => {
      const cached = await must(
        db.from('geocode_cache')
          .select('results')
          .eq('query_key', cacheKey)
          .gte('fetched_at', dayAgo)
          .maybeSingle(),
      )
      return Array.isArray(cached?.results) ? cached.results : null
    },
    writeCache: async (cacheKey: string, results: unknown[]) => {
      await applyChange([
        {
          table: 'geocode_cache',
          op: 'upsert',
          conflict: ['query_key'],
          row: { query_key: cacheKey, results, fetched_at: new Date().toISOString() },
        },
      ])
    },
    searchFallbackShops: async (term: string) => {
      const escaped = term.replace(/[%_\\]/g, '\\$&')
      if (!escaped) return []
      let queryBuilder = db
        .from('shops')
        .select('shop_id, company_id, shop_name, town, area, address, latitude, longitude')
        .eq('status', 'active')
        .not('latitude', 'is', null)
        .not('longitude', 'is', null)
        .ilike('shop_name', `%${escaped}%`)
        .limit(16)
      if (Array.isArray(hr.companyIds) && hr.companyIds.length > 0) {
        queryBuilder = queryBuilder.in('company_id', hr.companyIds)
      }
      return await found(queryBuilder)
    },
  })

  return c.json(outcome)
})

/* --------------------------------------------------------------------------
 * Sales monitoring alerts
 * ------------------------------------------------------------------------ */

const ALERT_STATUSES = ['new', 'under-review', 'resolved']

function reviewChange(exceptionId: string, companyId: string, status: string, note: string, hr: HrUser, at: string) {
  return {
    table: 'monitoring_alert_reviews',
    op: 'upsert',
    conflict: ['exception_id'],
    row: { exception_id: exceptionId, company_id: companyId, status, resolution_note: note, reviewed_at: at, reviewed_by: hr.name },
  }
}

hrRoutes.patch('/monitoring/alerts/:exceptionId', async (c) => {
  const hr = c.get('hr')
  const exceptionId = c.req.param('exceptionId')
  const [employeeId, dateKey, type] = exceptionId.split(':')
  const emp = await employeeFor(c, employeeId)
  const body = await readJson(c)
  const status = text(body.status, 20)
  if (!ALERT_STATUSES.includes(status)) throw invalid({ status: 'Choose a status.' })
  const note = text(body.resolutionNote)
  const existing = await must(db.from('monitoring_alert_reviews').select('status').eq('exception_id', exceptionId).maybeSingle())
  const at = new Date().toISOString()
  await applyChange([reviewChange(exceptionId, emp.company_id, status, note, hr, at)], audit(hr, {
    source: 'Sales Rep Monitoring',
    action: status === 'resolved' ? 'Monitoring alert resolved' : 'Monitoring alert review updated',
    category: 'Sales Rep Monitoring',
    companyIds: [emp.company_id],
    affected: `${emp.full_name} (${emp.staff_id}) · ${dateKey} · ${type}`,
    description: note,
    previous: { status: existing?.status ?? 'new' },
    next: { status },
  }))
  return c.json({ status, resolutionNote: note, reviewedAt: at })
})

/* --------------------------------------------------------------------------
 * Notifications
 * ------------------------------------------------------------------------ */

type Row = Record<string, unknown>
type Outcome = { patch?: Row; action: string; note?: string; comment?: boolean; review?: [string, string] }

function isOpen(row: Row) {
  return OPEN_STATUSES.includes(row.status as string)
}

async function decide(row: Row, body: Row, hr: HrUser): Promise<Outcome> {
  const stamp = new Date().toISOString()
  switch (body.action) {
    case 'read':
    case 'unread': {
      const read = body.action === 'read'
      if (row.read === read) throw new ApiError(409, `Already marked as ${body.action}.`, { code: 'no-change' })
      return { patch: { read }, action: read ? 'Marked as read' : 'Marked as unread' }
    }
    case 'assign': {
      const assignee = await must(db.from('hr_users').select('id, name, role_id, company_ids, status').eq('id', text(body.assigneeId, 64)).maybeSingle())
      if (!assignee) throw new ApiError(400, 'Choose who to assign.')
      if (assignee.status !== 'active' || !assignee.company_ids.includes(row.company_id)) {
        throw new ApiError(400, `${assignee.name} is not authorised for ${row.company_name}.`)
      }
      const current = row.assigned_to as Row | null
      if (current?.id === assignee.id) throw new ApiError(400, `Already assigned to ${assignee.name}.`)
      const role = assignee.role_id === 'hr-manager' ? 'HR Manager' : assignee.role_id
      return {
        patch: { assigned_to: { id: assignee.id, name: assignee.name, role } },
        action: 'Assigned',
        note: `${current?.name ?? 'Unassigned'} → ${assignee.name} (${role})`,
      }
    }
    case 'comment': {
      const comment = text(body.text)
      if (comment.length < 3) throw new ApiError(400, 'Write a comment first.')
      return { action: 'Comment', note: comment, comment: true }
    }
    case 'review': {
      if (row.status === 'under-review') throw new ApiError(400, 'Already under review.')
      if (!isOpen(row)) throw new ApiError(400, 'Reopen the notification first.')
      const note = text(body.note)
      return { patch: { status: 'under-review', read: true }, action: 'Status changed to Under Review', note, review: ['under-review', note] }
    }
    case 'resolve': {
      if (!isOpen(row)) throw new ApiError(400, 'This notification is already closed.')
      const actionTaken = text(body.actionTaken, 100)
      const notes = text(body.notes)
      if (!RESOLUTION_ACTIONS.includes(actionTaken)) throw new ApiError(400, 'Choose the action taken.')
      if (notes.length < 5) throw new ApiError(400, 'Add resolution notes (at least 5 characters).')
      return {
        patch: { status: 'resolved', read: true, resolution: { actionTaken, notes, by: hr.name, byRole: hr.role, at: stamp } },
        action: 'Resolved',
        note: `${actionTaken}: ${notes}`,
        review: ['resolved', `${actionTaken}: ${notes}`],
      }
    }
    case 'dismiss': {
      if (!isOpen(row)) throw new ApiError(400, 'This notification is already closed.')
      const reason = text(body.reason)
      if (reason.length < 5) throw new ApiError(400, 'A reason is required to dismiss (at least 5 characters).')
      return {
        patch: { status: 'dismissed', read: true, dismissal: { reason, by: hr.name, byRole: hr.role, at: stamp } },
        action: 'Dismissed',
        note: reason,
        review: ['resolved', `Dismissed in Notifications: ${reason}`],
      }
    }
    case 'reopen': {
      if (isOpen(row)) throw new ApiError(400, 'This notification is already open.')
      const reason = text(body.reason)
      if (reason.length < 5) throw new ApiError(400, 'Say why it is being reopened (at least 5 characters).')
      return { patch: { status: 'under-review' }, action: 'Reopened', note: reason, review: ['under-review', `Reopened: ${reason}`] }
    }
    default:
      throw new ApiError(400, 'Unknown action.')
  }
}

function notificationAudit(hr: HrUser, row: Row, action: string, note: string) {
  return audit(hr, {
    source: 'Notifications & Exceptions',
    action: `Notification: ${action}`,
    category: 'Notifications & Exceptions',
    companyIds: [row.company_id],
    affected: `${row.title} · ${row.employee_name ?? ''}${row.employee_id ? ` (${row.employee_id})` : ''}`,
    description: note,
  })
}

function historyRow(row: Row, action: string, by: string, note: string, comment = false) {
  return { table: 'notification_history', op: 'insert', row: { notification_id: row.id, company_id: row.company_id, action, by, note, is_comment: comment } }
}

/** Run detection on demand, for the Refresh button. */
hrRoutes.post('/notifications/sync', async (c) => {
  await rateLimit(`sync:${c.get('hr').id}`, 6, 60)
  return c.json(await syncNotifications())
})

hrRoutes.post('/notifications/mark-read', async (c) => {
  const hr = c.get('hr')
  const body = await readJson(c)
  const ids = (Array.isArray(body.ids) ? body.ids : []).filter((id) => typeof id === 'string').slice(0, 1000) as string[]
  const rows = ids.length
    ? await found(db.from('notifications').select('*').in('id', ids).eq('read', false).in('company_id', hr.companyIds))
    : []
  if (rows.length) {
    await applyChange(
      rows.flatMap((row) => [
        { table: 'notifications', op: 'update', match: { id: row.id }, row: { read: true } },
        historyRow(row, 'Marked as read', hr.name, 'Mark all as read.'),
      ]),
      rows.map((row) => notificationAudit(hr, row, 'Marked as read', 'Mark all as read.')),
    )
  }
  return c.json({ count: rows.length })
})

hrRoutes.post('/notifications/:id', async (c) => {
  const hr = c.get('hr')
  const row = await must(db.from('notifications').select('*').eq('id', c.req.param('id')).maybeSingle())
  if (!row || !hr.companyIds.includes(row.company_id)) throw new ApiError(404, 'Notification not found.')
  const body = await readJson(c)
  let outcome: Outcome
  try {
    outcome = await decide(row, body, hr)
  } catch (error) {
    if (error instanceof ApiError && error.extra.code === 'no-change') return c.json({ ok: true })
    throw error
  }
  const note = outcome.note ?? ''
  const at = new Date().toISOString()
  const patch: Row = { ...outcome.patch }
  const ops: unknown[] = [historyRow(row, outcome.action, hr.name, note, outcome.comment)]
  if (outcome.review && row.sales_exception_id) {
    ops.push(reviewChange(row.sales_exception_id, row.company_id, outcome.review[0], outcome.review[1], hr, at))
    patch.sales_synced_at = at
  }
  if (Object.keys(patch).length) ops.push({ table: 'notifications', op: 'update', match: { id: row.id }, row: patch })
  await applyChange(ops, notificationAudit(hr, row, outcome.action, note))
  return c.json({ ok: true })
})

/* --------------------------------------------------------------------------
 * Exports
 * ------------------------------------------------------------------------ */

const EXPORT_CATEGORIES = ['System Settings', 'Attendance', 'Employee Management', 'Sales Rep Monitoring']

/** Files are built in the browser from data HR can already read; this logs it. */
hrRoutes.post('/audit/exports', async (c) => {
  const hr = c.get('hr')
  const body = await readJson(c)
  const action = text(body.action, 80)
  const category = text(body.category, 40)
  if (!action.endsWith('exported') || !EXPORT_CATEGORIES.includes(category)) throw new ApiError(400, 'Unknown export.')
  const companyIds = (Array.isArray(body.companyIds) ? body.companyIds : []).filter((id) => hr.companyIds.includes(id as string))
  await applyChange([], audit(hr, {
    source: text(body.source, 40) || 'Exports',
    action,
    category,
    companyIds,
    affected: text(body.affected, 200),
    description: text(body.description, 500),
  }))
  return c.json({ ok: true })
})

hrRoutes.post('/settings/export', async (c) => {
  const hr = c.get('hr')
  await assertAllCompanies(c)
  const settings = await loadSettings()
  const at = new Date().toISOString()
  await applyChange([sectionChange('data', { ...settings.data, lastConfigExportAt: at }, hr)], audit(hr, {
    source: 'Data Management',
    action: 'Configuration exported',
    category: 'System Settings',
    companyIds: [],
    affected: 'System configuration',
    description: 'Configuration downloaded as JSON.',
    previous: { lastConfigExportAt: settings.data.lastConfigExportAt ?? null },
    next: { lastConfigExportAt: at },
  }))
  return c.json({ at })
})
