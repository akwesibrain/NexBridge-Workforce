import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { categoryForPosition, needsShopList } from '../supabase/functions/_shared/rules/categories.js'
import { employeeFromRow, rosterEntry, shopFromRow } from '../supabase/functions/_shared/rules/facts.js'
import {
  scheduleCheckMinutes,
  scheduleRemainingCheckMinutes,
  smsEventFromRow,
} from '../supabase/functions/_shared/rules/monitoring.js'
import { detectFromRoster } from '../supabase/functions/_shared/rules/notifications.js'
import { buildRecord, createRecordContext } from '../supabase/functions/_shared/rules/records.js'
import { requiresShop } from '../supabase/functions/_shared/rules/registration.js'
import { MAX_POINTS_PER_DAY } from '../supabase/functions/_shared/rules/tracking.js'
import {
  isUnicodeSms,
  parseTxtConnectResponse,
  sanitizeSmsAscii,
  sendSms,
  sendSmsDetailed,
  smsConfigured,
  smsProvider,
} from '../supabase/functions/_shared/smsSender.ts'
import { ApiError } from '../supabase/functions/api/guards.ts'
import {
  bridgeVerificationGpsToTracker,
  buildVerificationSmsMessage,
  ensureTodayVerificationSchedule,
  planVerificationScheduleRows,
  runMonitoringTestSms,
} from '../supabase/functions/api/scheduleHelper.ts'

const ROOT = resolve(import.meta.dirname, '..')
const readRepoFile = (relPath) => readFileSync(resolve(ROOT, relPath), 'utf8')

const TUE = '2026-11-10'
const SAT = '2026-11-14'

const HOURS = {
  effectiveFrom: '2000-01-01',
  workingDays: [1, 2, 3, 4, 5],
  startTime: '08:00',
  lateAfter: '09:00',
  endTime: '17:00',
  overtimeStart: '17:01',
  breakStart: '12:30',
  breakMinutes: 0,
}

const DEFAULT_SETTINGS = {
  workingHoursVersions: {},
  monitoring: {
    smsEnabled: true,
    faceRequired: true,
    gpsRequired: true,
    responseWindowMinutes: 15,
    defaultGeofenceRadius: 100,
    repeatedExceptionThreshold: 3,
  },
}

function makeRecordCtx({ now, events = [], smsDay } = {}) {
  return createRecordContext({
    now,
    events,
    corrections: {},
    customHolidays: [],
    leaves: [],
    shopsById: new Map([['SHP-01', { shopId: 'SHP-01', latitude: 5.6037, longitude: -0.187 }]]),
    hoursFor: () => HOURS,
    attendanceRulesFor: () => ({ clockOutWindowMinutes: 120 }),
    smsDay,
  })
}

/* --------------------------------------------------------------------------
 * 1. SQL migration invariants (`20261114200000_sms_and_jobs_fix.sql`)
 * ------------------------------------------------------------------------ */

describe('1. SQL migration 20261114200000_sms_and_jobs_fix.sql', () => {
  const sql = readRepoFile('supabase/migrations/20261114200000_sms_and_jobs_fix.sql')

  it('defines app_private.set_jobs_secret as SECURITY DEFINER with privilege revokes and vault upsert', () => {
    expect(sql).toContain('create or replace function app_private.set_jobs_secret(p_secret text) returns void')
    expect(sql).toContain('security definer')
    expect(sql).toContain("set search_path = ''")
    expect(sql).toContain("where name = 'jobs_secret'")
    expect(sql).toContain("perform vault.update_secret(v_id, v_clean, 'jobs_secret');")
    expect(sql).toContain("perform vault.create_secret(v_clean, 'jobs_secret');")
    expect(sql).toContain(
      'revoke all on function app_private.set_jobs_secret(text) from public, anon, authenticated, service_role;',
    )
  })

  it('updates app_private.call_job to emit a WARNING when jobs_secret is missing and schedules hourly cron', () => {
    expect(sql).toContain('create or replace function app_private.call_job(p_path text) returns void')
    expect(sql).toContain("raise warning 'app_private.call_job: jobs_secret missing in vault.secrets';")
    expect(sql).toContain(
      'revoke all on function app_private.call_job(text) from public, anon, authenticated, service_role;',
    )
    expect(sql).toContain("perform cron.unschedule('generate-verification-schedule');")
    expect(sql).toContain("'generate-verification-schedule'")
    expect(sql).toContain("'30 4-17 * * *'")
    expect(sql).toContain("$$select app_private.call_job('generate-schedule')$$")
  })
})

/* --------------------------------------------------------------------------
 * 2. Role matching (`"Sales rep"` lowercase `'r'` and field/shop-list roles)
 * ------------------------------------------------------------------------ */

describe('2. Role matching for "Sales rep" and field roles across rules', () => {
  it('matches "Sales rep" (lowercase r), "Sales Representative", "Merchandiser", and "Supervisor"', () => {
    for (const pos of ['Sales rep', 'Sales Rep', 'sales rep', 'Sales Representative', 'Sales Rep (Field)']) {
      expect(categoryForPosition(pos)).toBe('sales-rep')
      expect(needsShopList(pos)).toBe(true)
      expect(requiresShop(pos)).toBe(true)
    }

    expect(categoryForPosition('Merchandiser')).toBe('merchandiser')
    expect(categoryForPosition('Merchandiser (Weekend)')).toBe('merchandiser')
    expect(needsShopList('Merchandiser (Weekend)')).toBe(true)
    expect(requiresShop('Merchandiser (Weekend)')).toBe(true)

    expect(categoryForPosition('Supervisor')).toBe('supervisor')
    expect(needsShopList('Supervisor')).toBe(true)
    expect(requiresShop('Supervisor')).toBe(true)

    for (const nonField of ['Accountant', 'Warehouse Clerk', 'Driver', 'HR Manager', '']) {
      expect(needsShopList(nonField)).toBe(false)
      expect(requiresShop(nonField)).toBe(false)
    }
  })

  it('marks OPS-0001 ("Sales rep") as isFieldRole in rosterEntry and attaches SMS checks in buildRecord', () => {
    const shop = shopFromRow({
      shop_id: 'SHP-01',
      company_id: 'ops',
      shop_name: 'Madina Market',
      town: 'Accra',
      area: 'Madina',
      address: 'Madina Zongo Junction',
      latitude: 5.6789,
      longitude: -0.1665,
      geofence_radius: 100,
      status: 'ACTIVE',
      source: 'hr',
    })
    const shopsById = new Map([['SHP-01', shop]])
    const emp = employeeFromRow({
      staff_id: 'OPS-0001',
      status: 'ACTIVE',
      company_id: 'ops',
      company_name: 'Deetech',
      full_name: 'Ama Mensah',
      position: 'Sales rep',
      phone: '0241234567',
      assigned_shop_id: 'SHP-01',
      joined_on: '2026-01-10',
      registered_at: '2026-01-10T08:00:00Z',
    })

    const entry = rosterEntry(emp, shopsById)
    expect(entry.isFieldRole).toBe(true)
    expect(entry.shopId).toBe('SHP-01')

    const smsEvent = smsEventFromRow({
      event_id: 'OPS-0001-2026-11-14-v1',
      employee_id: 'OPS-0001',
      shop_id: 'SHP-01',
      date: SAT,
      verification_number: 1,
      dispatched_at: '2026-11-14T12:00:00.000Z',
      responded_at: '2026-11-14T12:04:00.000Z',
      delivery_status: 'delivered',
      face_verification_status: 'passed',
      liveness_status: 'not-checked',
      gps_verification_status: 'recorded',
      distance_from_shop: 24,
      gps_accuracy: 12,
      result: 'verified',
    })

    const now = new Date('2026-11-14T14:00:00.000Z')
    const ctx = makeRecordCtx({
      now,
      events: [{ staffId: 'OPS-0001', date: SAT, type: 'check-in', time: '2026-11-14T10:31:00.000Z' }],
      smsDay: () => ({ events: [smsEvent] }),
    })

    const rec = buildRecord(entry, SAT, ctx)
    expect(rec.isFieldRole).toBe(true)
    expect(rec.smsEvents).toHaveLength(1)
    expect(rec.smsEvents[0].eventId).toBe('OPS-0001-2026-11-14-v1')
    expect(rec.distanceFromShop).toBe(24)
  })

  it('flags "rep-no-shop" in detectFromRoster for an active "Sales rep" with no assigned shops', () => {
    const detections = []
    detectFromRoster(
      {
        employeeId: 'OPS-0002',
        fullName: 'Kofi Owusu',
        companyId: 'ops',
        companyName: 'Deetech',
        position: 'Sales rep',
        isFieldRole: true,
        shopId: null,
        photoPath: 'ops/kofi.jpg',
        employmentStart: '2026-01-01',
        employmentEnd: null,
      },
      (item) => detections.push(item),
      new Map(),
    )
    expect(detections).toHaveLength(1)
    expect(detections[0].type).toBe('rep-no-shop')
  })
})

/* --------------------------------------------------------------------------
 * 3. Remaining-shift & mid-day scheduling (`scheduleRemainingCheckMinutes` + `scheduleHelper.ts`)
 * ------------------------------------------------------------------------ */

describe('3. Remaining-shift & mid-day verification scheduling', () => {
  it('uses full-shift 3-check schedule before shift start (04:30 UTC)', () => {
    const full = scheduleCheckMinutes(480, 1020, () => 0.5)
    const preShift = scheduleRemainingCheckMinutes(480, 1020, 270, () => 0.5, 5)
    expect(preShift).toEqual(full)
    expect(preShift).toHaveLength(3)
    expect(preShift[0]).toBeGreaterThanOrEqual(480)
    expect(preShift[2]).toBeLessThan(1020)
  })

  it('schedules 3 checks when >300 mins remain, 2 checks when 120..299 mins remain, 1 check when 15..119 mins remain, and 0 when <15 mins remain', () => {
    // 08:05 UTC (485 mins) -> window [490, 1020) = 530 mins -> 3 checks
    const morning = scheduleRemainingCheckMinutes(480, 1020, 485, () => 0.25, 5)
    expect(morning).toHaveLength(3)
    expect(morning.every((m) => m >= 490 && m < 1020)).toBe(true)
    expect(morning).toEqual([...morning].sort((a, b) => a - b))

    // 12:15 UTC (735 mins) -> window [740, 1020) = 280 mins -> 2 checks
    const midday = scheduleRemainingCheckMinutes(480, 1020, 735, () => 0.4, 5)
    expect(midday).toHaveLength(2)
    expect(midday.every((m) => m >= 740 && m < 1020)).toBe(true)
    expect(midday[0]).toBeLessThan(midday[1])

    // 16:15 UTC (975 mins) -> window [980, 1020) = 40 mins -> 1 check
    const late = scheduleRemainingCheckMinutes(480, 1020, 975, () => 0.5, 5)
    expect(late).toHaveLength(1)
    expect(late[0]).toBeGreaterThanOrEqual(980)
    expect(late[0]).toBeLessThan(1020)

    // 16:50 UTC (1010 mins) -> window [1015, 1020) = 5 mins (<15) -> 0 checks
    expect(scheduleRemainingCheckMinutes(480, 1020, 1010, () => 0.5, 5)).toEqual([])
  })

  it('reproduces live OPS-0001 scenario: Saturday check-in at 10:31 UTC + SMS enabled at 11:35 UTC schedules future-only rows', () => {
    const now = new Date('2026-11-14T11:35:00.000Z')
    const roster = [
      {
        employeeId: 'OPS-0001',
        companyId: 'ops',
        position: 'Sales rep',
        isFieldRole: true,
        shopId: 'SHP-01',
        employmentStart: '2026-01-01',
        employmentEnd: null,
      },
      // Unclocked colleague on Saturday (rest-day) should be skipped
      {
        employeeId: 'OPS-0002',
        companyId: 'ops',
        position: 'Sales rep',
        isFieldRole: true,
        shopId: 'SHP-01',
        employmentStart: '2026-01-01',
        employmentEnd: null,
      },
    ]
    const ctx = makeRecordCtx({
      now,
      events: [{ staffId: 'OPS-0001', date: SAT, type: 'check-in', time: '2026-11-14T10:31:00.000Z' }],
    })

    const rows = planVerificationScheduleRows({
      now,
      roster,
      settings: DEFAULT_SETTINGS,
      ctx,
      lists: new Map([
        ['OPS-0001', ['SHP-01']],
        ['OPS-0002', ['SHP-01']],
      ]),
      shopsById: new Map([['SHP-01', { latitude: 5.6037 }]]),
      existingEmployeeIds: [],
      random: () => 0.3,
      leadMinutes: 5,
    })

    // At 11:35 UTC (695 mins), window is [700, 1020) = 320 mins -> 3 future checks for OPS-0001 only
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(rows.every((r) => r.employee_id === 'OPS-0001')).toBe(true)
    expect(rows.map((r) => r.verification_number)).toEqual(rows.map((_, idx) => idx + 1))
    for (const row of rows) {
      expect(Date.parse(row.scheduled_at)).toBeGreaterThanOrEqual(Date.parse('2026-11-14T11:40:00.000Z'))
      expect(Date.parse(row.scheduled_at)).toBeLessThan(Date.parse('2026-11-14T17:00:00.000Z'))
    }
  })

  it('skips employees who already have verification_schedule rows today while scheduling field staff even without shop coordinates', () => {
    const now = new Date('2026-11-10T12:30:00.000Z')
    const roster = [
      {
        employeeId: 'OPS-0001',
        companyId: 'ops',
        position: 'Sales rep',
        isFieldRole: true,
        shopId: 'SHP-01',
        employmentStart: '2026-01-01',
        employmentEnd: null,
      },
      {
        employeeId: 'OPS-0003',
        companyId: 'ops',
        position: 'Merchandiser',
        isFieldRole: true,
        shopId: 'SHP-NO-GPS',
        employmentStart: '2026-01-01',
        employmentEnd: null,
      },
      {
        employeeId: 'OPS-0004',
        companyId: 'ops',
        position: 'Sales rep',
        isFieldRole: true,
        shopId: 'SHP-01',
        employmentStart: '2026-01-01',
        employmentEnd: null,
      },
    ]
    const ctx = makeRecordCtx({ now })
    const rows = planVerificationScheduleRows({
      now,
      roster,
      settings: DEFAULT_SETTINGS,
      ctx,
      lists: new Map([
        ['OPS-0001', ['SHP-01']],
        ['OPS-0003', ['SHP-NO-GPS']],
        ['OPS-0004', ['SHP-01']],
      ]),
      shopsById: new Map([
        ['SHP-01', { latitude: 5.6037 }],
        ['SHP-NO-GPS', { latitude: null }],
      ]),
      existingEmployeeIds: ['OPS-0001'],
      random: () => 0.5,
    })

    // OPS-0001 already scheduled; both OPS-0003 (no shop pin yet) and OPS-0004 get remaining-shift rows (2 checks each at 12:30 UTC)
    expect(rows).toHaveLength(4)
    expect(rows.filter((r) => r.employee_id === 'OPS-0003')).toHaveLength(2)
    expect(rows.filter((r) => r.employee_id === 'OPS-0004')).toHaveLength(2)
    expect(Date.parse(rows[0].scheduled_at)).toBeGreaterThanOrEqual(Date.parse('2026-11-10T12:35:00.000Z'))
  })

  it('ensureTodayVerificationSchedule respects smsConfigured / smsEnabled and upserts planned rows', async () => {
    const upserted = []
    const now = new Date('2026-11-10T13:00:00.000Z')

    const offProvider = await ensureTodayVerificationSchedule({
      smsConfigured: () => false,
      loadFacts: vi.fn(),
      listsFor: vi.fn(),
      existingScheduledEmployees: vi.fn(),
      upsertScheduleRows: vi.fn(),
    })
    expect(offProvider).toEqual({ skipped: 'SMS not configured', scheduled: 0 })

    const offSetting = await ensureTodayVerificationSchedule(
      {
        smsConfigured: () => true,
        loadFacts: async () => ({
          settings: { ...DEFAULT_SETTINGS, monitoring: { ...DEFAULT_SETTINGS.monitoring, smsEnabled: false } },
          ctx: makeRecordCtx({ now }),
          roster: [],
          shopsById: new Map(),
        }),
        listsFor: vi.fn(),
        existingScheduledEmployees: vi.fn(),
        upsertScheduleRows: vi.fn(),
      },
      { now },
    )
    expect(offSetting).toEqual({ skipped: 'SMS checks are turned off', scheduled: 0 })

    const activeRun = await ensureTodayVerificationSchedule(
      {
        smsConfigured: () => true,
        loadFacts: async () => ({
          settings: DEFAULT_SETTINGS,
          ctx: makeRecordCtx({ now }),
          roster: [
            {
              employeeId: 'OPS-0001',
              companyId: 'ops',
              position: 'Sales rep',
              isFieldRole: true,
              shopId: 'SHP-01',
              employmentStart: '2026-01-01',
              employmentEnd: null,
            },
          ],
          shopsById: new Map([['SHP-01', { latitude: 5.6037 }]]),
        }),
        listsFor: async () => new Map([['OPS-0001', ['SHP-01']]]),
        existingScheduledEmployees: async () => [],
        upsertScheduleRows: async (rows) => {
          upserted.push(...rows)
        },
        random: () => 0.5,
      },
      { now, staffIds: ['OPS-0001'] },
    )

    expect(activeRun.scheduled).toBe(2)
    expect(upserted).toHaveLength(2)
    expect(upserted[0].date).toBe(TUE)
  })
})

/* --------------------------------------------------------------------------
 * 4. `smsSender.ts` ASCII check, GSM sanitization & TxtConnect response parsing
 * ------------------------------------------------------------------------ */

describe('4. smsSender.ts ASCII encoding & TxtConnect delivery handling', () => {
  it('replaces corrupted char-range regex with clean ASCII detection and keeps SMS templates pure GSM/ASCII', () => {
    const smsSenderSrc = readRepoFile('supabase/functions/_shared/smsSender.ts')
    expect(smsSenderSrc).not.toContain('\ufffd')
    expect(smsSenderSrc).toContain('!/^[\\x00-\\x7F]*$/.test(message)')

    const verifyText = buildVerificationSmsMessage('https://app.example.com/', 'tok_abc123', 15)
    expect(verifyText).toBe(
      'NexBridge Workforce check: open https://app.example.com/verify/tok_abc123 within 15 minutes.',
    )
    expect(isUnicodeSms(verifyText)).toBe(false)
    expect(verifyText.length).toBeLessThanOrEqual(160)

    expect(isUnicodeSms('NexBridge Workforce — check')).toBe(true)
    const sanitized = sanitizeSmsAscii('NexBridge Workforce — “check”…')
    expect(sanitized).toBe('NexBridge Workforce - "check"...')
    expect(isUnicodeSms(sanitized)).toBe(false)
  })

  it('handles all TxtConnect v1 / dev response shapes accurately', () => {
    expect(
      parseTxtConnectResponse(200, true, {
        data: { status_code: '000', in_error: false },
        messageId: 'msg-001',
      }),
    ).toEqual({
      ok: true,
      provider: 'txtconnect',
      status: 200,
      messageId: 'msg-001',
    })

    expect(parseTxtConnectResponse(200, true, { data: { status_code: 0, in_error: false } })).toEqual({
      ok: true,
      provider: 'txtconnect',
      status: 200,
    })

    expect(parseTxtConnectResponse(200, true, { status: 'success', data: { id: 'tx-99' } })).toEqual({
      ok: true,
      provider: 'txtconnect',
      status: 200,
      messageId: 'tx-99',
    })

    const rejected = parseTxtConnectResponse(200, true, {
      data: { status_code: '102', in_error: true, message: 'Insufficient balance' },
    })
    expect(rejected.ok).toBe(false)
    expect(rejected.reason).toContain('Insufficient balance')
    expect(rejected.reason).toContain('102')

    const httpFail = parseTxtConnectResponse(401, false, { error: 'Invalid API key' })
    expect(httpFail).toEqual({
      ok: false,
      provider: 'txtconnect',
      status: 401,
      reason: 'Invalid API key',
    })
  })

  it('sends plain ASCII SMS with unicode: false via TxtConnect and supports log/none providers', async () => {
    expect(smsProvider({ SMS_PROVIDER: '' })).toBe('none')
    expect(smsConfigured({ SMS_PROVIDER: 'none' })).toBe(false)
    expect(smsConfigured({ SMS_PROVIDER: 'txtconnect' })).toBe(true)

    const noneRes = await sendSmsDetailed('0241234567', 'Hello', { env: { SMS_PROVIDER: 'none' } })
    expect(noneRes).toEqual({ ok: false, provider: 'none', reason: 'SMS provider is not configured.' })

    const logRes = await sendSmsDetailed('0241234567', 'Hello', { env: { SMS_PROVIDER: 'log' } })
    expect(logRes).toEqual({ ok: true, provider: 'log', status: 200 })

    const missingCreds = await sendSmsDetailed('0241234567', 'Hello', {
      env: { SMS_PROVIDER: 'txtconnect', TXTCONNECT_API_KEY: '', TXTCONNECT_SENDER_ID: '' },
    })
    expect(missingCreds.ok).toBe(false)
    expect(missingCreds.reason).toContain('TXTCONNECT_API_KEY')

    let capturedBody = null
    let capturedHeaders = null
    const mockFetch = vi.fn(async (_url, init) => {
      capturedHeaders = init.headers
      capturedBody = JSON.parse(init.body)
      return new Response(
        JSON.stringify({ data: { status_code: '000', in_error: false }, messageId: 'txt-777' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const txtRes = await sendSmsDetailed('024 123 4567', 'NexBridge Workforce test - plain ASCII.', {
      env: {
        SMS_PROVIDER: 'txtconnect',
        TXTCONNECT_API_KEY: 'secret-key',
        TXTCONNECT_SENDER_ID: 'DEETECH',
      },
      fetchImpl: mockFetch,
    })

    expect(txtRes).toEqual({
      ok: true,
      provider: 'txtconnect',
      status: 200,
      messageId: 'txt-777',
    })
    expect(capturedHeaders).toMatchObject({ Authorization: 'Bearer secret-key' })
    expect(capturedBody).toEqual({
      to: '233241234567',
      from: 'DEETECH',
      unicode: false,
      sms: 'NexBridge Workforce test - plain ASCII.',
    })

    // Backwards-compatible boolean wrapper
    expect(typeof sendSms).toBe('function')
  })
})

/* --------------------------------------------------------------------------
 * 5. HR test-SMS endpoint, post-save scheduling & face setup link `smsSent`
 * ------------------------------------------------------------------------ */

describe('5. POST /hr/settings/monitoring/test-sms & Edge route wiring', () => {
  it('delivers test SMS to supplied Ghana phone, masks recipient tail, and records audit', async () => {
    const audits = []
    let sentArgs = null
    const res = await runMonitoringTestSms(
      { phone: '024 123 4567' },
      {
        now: new Date('2026-11-14T12:00:00Z'),
        sendSmsDetailed: async (to, message) => {
          sentArgs = { to, message }
          return { ok: true, provider: 'txtconnect', status: 200, messageId: 'm-1' }
        },
        recordAudit: async (entry) => {
          audits.push(entry)
        },
      },
    )

    expect(sentArgs).toEqual({
      to: '024 123 4567',
      message: 'NexBridge Workforce test SMS - provider check on 2026-11-14.',
    })
    expect(isUnicodeSms(sentArgs.message)).toBe(false)
    expect(res).toEqual({
      ok: true,
      provider: 'txtconnect',
      status: 200,
      messageId: 'm-1',
      recipient: '...4567',
    })
    expect(audits).toHaveLength(1)
    expect(audits[0].recipientTail).toBe('...4567')
  })

  it('falls back to company phone when phone is omitted, and throws ApiError(400) on invalid phone', async () => {
    const fallbackRes = await runMonitoringTestSms(
      {},
      {
        now: new Date('2026-11-14T12:00:00Z'),
        fallbackCompanyPhones: async () => ['', '0559876543'],
        sendSmsDetailed: async () => ({ ok: true, provider: 'log', status: 200 }),
      },
    )
    expect(fallbackRes.ok).toBe(true)
    expect(fallbackRes.recipient).toBe('...6543')

    await expect(
      runMonitoringTestSms({ phone: 'not-a-phone' }, { sendSmsDetailed: vi.fn() }),
    ).rejects.toMatchObject({
      status: 400,
    })

    try {
      await runMonitoringTestSms({ phone: '123' }, { sendSmsDetailed: vi.fn() })
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError)
      expect(err.extra?.errors?.phone).toBeTruthy()
    }
  })

  it('wires monitoring settings save, test-sms, check-in scheduling, and setupLinks smsSent in Edge routes', () => {
    const hrSrc = readRepoFile('supabase/functions/api/hr.ts')
    expect(hrSrc).toContain("hrRoutes.put('/settings/monitoring', saveMonitoringSettings)")
    expect(hrSrc).toContain("hrRoutes.post('/settings/monitoring', saveMonitoringSettings)")
    expect(hrSrc).toContain('scheduleVerificationForToday({ now })')
    expect(hrSrc).toContain('dispatchDueVerificationChecks(now)')
    expect(hrSrc).toContain("hrRoutes.post('/settings/monitoring/test-sms'")
    expect(hrSrc).toContain('await assertAllCompanies(c)')
    expect(hrSrc).toContain('await rateLimit(`test-sms:${hr.id}`')

    const publicSrc = readRepoFile('supabase/functions/api/public.ts')
    expect(publicSrc).toContain('await scheduleVerificationForToday({ now, staffIds: [employee.staff_id] })')
    expect(publicSrc).toContain("publicRoutes.post('/verify/:token', submitVerifyCheck)")
    expect(publicSrc).toContain("publicRoutes.post('/public/verify/:token', submitVerifyCheck)")
    expect(publicSrc).toContain('bridgeVerificationGpsToTracker(')
    expect(publicSrc).toContain("rpc<number>('record_points'")

    const setupLinksSrc = readRepoFile('supabase/functions/api/setupLinks.ts')
    expect(setupLinksSrc).toContain('smsSent: boolean')
    expect(setupLinksSrc).toContain('smsSent: true')
    expect(setupLinksSrc).toContain('smsSent: false')
  })
})

/* --------------------------------------------------------------------------
 * 6. Bridge SMS Verification GPS -> Live Field Tracker (`location_points` + `tracking_latest`)
 * ------------------------------------------------------------------------ */

describe('6. Bridge SMS verification GPS into Live Field Tracker', () => {
  const openSession = {
    id: 'sess-101',
    staff_id: 'OPS-0001',
    company_id: 'ops',
    date: SAT,
    clock_in_at: '2026-11-14T10:31:00.000Z',
    clock_out_at: null,
    closes_at: '2026-11-14T19:00:00.000Z',
    status: 'open',
  }

  it('records verified GPS into location_points + tracking_latest when facePassed and session is open', async () => {
    let recordedArgs = null
    const now = new Date('2026-11-14T12:15:00.000Z')
    const outcome = await bridgeVerificationGpsToTracker(
      {
        findOpenSession: async () => openSession,
        findLastPoint: async () => ({
          latitude: 5.603,
          longitude: -0.187,
          recorded_at: '2026-11-14T12:00:00.000Z',
        }),
        countPoints: async () => 12,
        recordPoints: async (args) => {
          recordedArgs = args
          return 1
        },
      },
      {
        staffId: 'OPS-0001',
        date: SAT,
        now,
        facePassed: true,
        position: { latitude: 5.605, longitude: -0.186, accuracy: 14.4 },
      },
    )

    expect(outcome).toEqual({ bridged: true, stored: 1 })
    expect(recordedArgs).toEqual({
      sessionId: 'sess-101',
      points: [
        {
          latitude: 5.605,
          longitude: -0.186,
          accuracy: 14,
          recorded_at: '2026-11-14T12:15:00.000Z',
          is_mock: false,
          flagged: null,
        },
      ],
      flags: [],
      latest: {
        latitude: 5.605,
        longitude: -0.186,
        accuracy: 14,
        recorded_at: '2026-11-14T12:15:00.000Z',
      },
    })
  })

  it('flags mock or impossible-speed fixes while bridging, and skips failed/closed/missing-GPS submissions', async () => {
    const now = new Date('2026-11-14T12:01:00.000Z')
    let speedFlags = null
    await bridgeVerificationGpsToTracker(
      {
        findOpenSession: async () => openSession,
        // ~200 km jump in 60 seconds -> > 200 km/h
        findLastPoint: async () => ({
          latitude: 5.603,
          longitude: -0.187,
          recorded_at: '2026-11-14T12:00:00.000Z',
        }),
        countPoints: async () => 1,
        recordPoints: async (args) => {
          speedFlags = args.flags
          return 1
        },
      },
      {
        staffId: 'OPS-0001',
        date: SAT,
        now,
        facePassed: true,
        position: { latitude: 6.6885, longitude: -1.6244, accuracy: 20 },
      },
    )
    expect(speedFlags).toEqual([
      {
        kind: 'speed',
        points: 1,
        first_at: '2026-11-14T12:01:00.000Z',
        last_at: '2026-11-14T12:01:00.000Z',
      },
    ])

    // Skips when requireFacePassed is explicitly enabled and face verification fails
    expect(
      await bridgeVerificationGpsToTracker(
        { findOpenSession: vi.fn(), findLastPoint: vi.fn(), countPoints: vi.fn(), recordPoints: vi.fn() },
        {
          staffId: 'OPS-0001',
          date: SAT,
          now,
          facePassed: false,
          requireFacePassed: true,
          position: { latitude: 5.6, longitude: -0.18 },
        },
      ),
    ).toEqual({ bridged: false, stored: 0, reason: 'face-failed' })

    // Skips when GPS is missing
    expect(
      await bridgeVerificationGpsToTracker(
        { findOpenSession: vi.fn(), findLastPoint: vi.fn(), countPoints: vi.fn(), recordPoints: vi.fn() },
        { staffId: 'OPS-0001', date: SAT, now, facePassed: true, position: {} },
      ),
    ).toEqual({ bridged: false, stored: 0, reason: 'no-coordinates' })

    // Skips when no open session exists
    expect(
      await bridgeVerificationGpsToTracker(
        { findOpenSession: async () => null, findLastPoint: vi.fn(), countPoints: vi.fn(), recordPoints: vi.fn() },
        { staffId: 'OPS-0001', date: SAT, now, facePassed: true, position: { latitude: 5.6, longitude: -0.18 } },
      ),
    ).toEqual({ bridged: false, stored: 0, reason: 'no-open-session' })

    // Skips when daily cap is reached
    expect(
      await bridgeVerificationGpsToTracker(
        {
          findOpenSession: async () => openSession,
          findLastPoint: async () => null,
          countPoints: async () => MAX_POINTS_PER_DAY,
          recordPoints: vi.fn(),
        },
        { staffId: 'OPS-0001', date: SAT, now, facePassed: true, position: { latitude: 5.6, longitude: -0.18 } },
      ),
    ).toEqual({ bridged: false, stored: 0, reason: 'daily-cap-reached' })
  })
})
