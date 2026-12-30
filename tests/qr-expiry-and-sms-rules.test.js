import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  CATEGORIES,
  categoryForPosition,
  isFieldSupervisor,
  needsShopList,
  TRACKED_CATEGORIES,
} from '../supabase/functions/_shared/rules/categories.js'
import { contextFromRows, employeeFromRow, rosterEntry } from '../supabase/functions/_shared/rules/facts.js'
import {
  measureShopDistance,
  scheduleCheckMinutes,
  scheduleRemainingCheckMinutes,
  smsEventFromRow,
  verificationResult,
} from '../supabase/functions/_shared/rules/monitoring.js'
import { buildRecord, createRecordContext } from '../supabase/functions/_shared/rules/records.js'
import { parseRegistration, requiresShop } from '../supabase/functions/_shared/rules/registration.js'
import {
  composeSettings,
  DEFAULT_DISPLAY_QR,
  hoursInForce,
  validateDisplayQr,
  validateMonitoring,
} from '../supabase/functions/_shared/rules/settings.js'
import {
  checkSiteCode,
  checkSitePass,
  codeStep,
  extractSiteCode,
  makeSiteCode,
  makeSitePass,
  msUntilNextStep,
  newDisplayId,
  randomToken,
} from '../supabase/functions/_shared/rules/siteCode.js'
import {
  bridgeVerificationGpsToTracker,
  planVerificationScheduleReconciliation,
  planVerificationScheduleRows,
  reconcileTodayVerificationSchedule,
} from '../supabase/functions/api/scheduleHelper.ts'

const ROOT = resolve(import.meta.dirname, '..')
const readRepoFile = (rel) => readFileSync(resolve(ROOT, rel), 'utf8')

const BASE_HOURS = {
  workingDays: [1, 2, 3, 4, 5, 6],
  startTime: '08:00',
  lateAfter: '08:15',
  endTime: '17:00',
  overtimeStart: '17:01',
  breakStart: '12:30',
  breakMinutes: 0,
}

const BASE_RULES = {
  clockOutWindowMinutes: 120,
  minCorrectionRemarks: 10,
  missingClockIn: 'absent-after-shift-end',
  incompleteHandling: 'flag-and-notify',
  correctionApproval: 'not-required',
}

function makeSettings(monitoringOverrides = {}, displayQrOverrides = {}) {
  return composeSettings({
    general: [
      { key: 'general', value: { systemName: 'NexBridge Workforce' } },
      {
        key: 'monitoring',
        value: {
          smsEnabled: true,
          faceRequired: true,
          gpsRequired: true,
          defaultGeofenceRadius: 100,
          responseWindowMinutes: 15,
          repeatedExceptionThreshold: 2,
          checksPerDay: 3,
          ...monitoringOverrides,
        },
      },
      {
        key: 'display_qr',
        value: { ...DEFAULT_DISPLAY_QR, ...displayQrOverrides },
      },
    ],
    companies: [
      { company_id: 'retail', profile: { displayName: 'Retail' }, vat_rate: '5.5', require_workplace_code: true },
      { company_id: 'operations', profile: { displayName: 'Operations' }, vat_rate: '5.5', require_workplace_code: true },
    ],
    versions: [
      { kind: 'attendance', company_id: null, effective_from: '2000-01-01', values: BASE_RULES, changed_by: 'System', changed_at: '2026-01-01T00:00:00Z' },
      { kind: 'working-hours', company_id: 'retail', effective_from: '2000-01-01', values: BASE_HOURS, changed_by: 'System', changed_at: '2026-01-01T00:00:00Z' },
      { kind: 'working-hours', company_id: 'operations', effective_from: '2000-01-01', values: BASE_HOURS, changed_by: 'System', changed_at: '2026-01-01T00:00:00Z' },
    ],
  })
}

function makeCtx(settings, now, events = []) {
  return createRecordContext({
    now,
    checksPerDay: settings.monitoring.checksPerDay,
    events,
    corrections: {},
    customHolidays: [],
    leaves: [],
    shopsById: new Map(),
    hoursFor: (cid, d) => hoursInForce(settings, cid, d),
    attendanceRulesFor: () => BASE_RULES,
  })
}

describe('configurable workplace QR code step, pass expiry, and URL code extraction', () => {
  it('supports custom codeStepSeconds (e.g. 120s, 300s, 3600s) while keeping 30s default', async () => {
    const id = newDisplayId()
    const secret = randomToken()
    const t0 = Date.parse('2026-11-15T10:00:05.000Z')

    expect(codeStep(t0)).toBe(Math.floor(t0 / 1000 / 30))
    expect(codeStep(t0, 120)).toBe(Math.floor(t0 / 1000 / 120))
    expect(msUntilNextStep(t0, 120)).toBe(115_000)

    const code120 = await makeSiteCode(id, secret, t0, 120)
    // Still valid 95s later within the same 120s step
    expect(await checkSiteCode(code120, secret, t0 + 95_000, 120)).toBe('valid')
    // Still valid 2 steps later (240s) due to CODE_GRACE_STEPS = 2
    expect(await checkSiteCode(code120, secret, t0 + 240_000, 120)).toBe('valid')
    // Expired 4 steps later (480s)
    expect(await checkSiteCode(code120, secret, t0 + 480_000, 120)).toBe('expired')
    // Rejected if verified against a mismatched 30s step window
    expect(await checkSiteCode(code120, secret, t0, 30)).not.toBe('valid')
  })

  it('supports custom passMinutes and caps phone pass expiry at display.expiresAt when sooner', async () => {
    const id = newDisplayId()
    const secret = randomToken()
    const nowMs = Date.parse('2026-11-15T10:00:00.000Z')

    const pass30m = await makeSitePass(id, secret, nowMs, 30)
    expect(Date.parse(pass30m.expiresAt) - nowMs).toBe(30 * 60_000)
    expect(await checkSitePass(pass30m.pass, secret, nowMs + 25 * 60_000)).toBe(true)
    expect(await checkSitePass(pass30m.pass, secret, nowMs + 30 * 60_000)).toBe(false)

    // Display expires in 3 minutes while passMinutes is 20 -> pass is capped at 3 minutes
    const displayExpiresMs = nowMs + 3 * 60_000
    const capped = await makeSitePass(id, secret, nowMs, 20, displayExpiresMs)
    expect(capped.expiresAt).toBe(new Date(displayExpiresMs).toISOString())
    expect(await checkSitePass(capped.pass, secret, nowMs + 2 * 60_000)).toBe(true)
    expect(await checkSitePass(capped.pass, secret, displayExpiresMs)).toBe(false)
  })

  it('extractSiteCode extracts clean dsp-... codes from raw codes and full or relative ?site= URLs', async () => {
    const id = newDisplayId()
    const secret = randomToken()
    const code = await makeSiteCode(id, secret, 1_760_000_000_000, 60)

    expect(extractSiteCode(code)).toBe(code)
    expect(extractSiteCode(`  ${code}  `)).toBe(code)
    expect(extractSiteCode(`https://workrecords.online/attendance?site=${encodeURIComponent(code)}`)).toBe(code)
    expect(extractSiteCode(`https://workrecords.online/attendance?foo=1&site=${code}#scan`)).toBe(code)
    expect(extractSiteCode(`/attendance?site=${code}`)).toBe(code)
    expect(extractSiteCode('?site=' + code)).toBe(code)
    expect(extractSiteCode('')).toBe('')
    expect(extractSiteCode(null)).toBe('')
  })
})

describe('displayQr and monitoring settings validation & composition', () => {
  it('validates displayQr bounds (codeStepSeconds 15..3600, passMinutes 2..120)', () => {
    expect(validateDisplayQr({ codeStepSeconds: 30, passMinutes: 10 })).toEqual({})
    expect(validateDisplayQr({ codeStepSeconds: 15, passMinutes: 2 })).toEqual({})
    expect(validateDisplayQr({ codeStepSeconds: 3600, passMinutes: 120 })).toEqual({})

    expect(validateDisplayQr({ codeStepSeconds: 10, passMinutes: 10 }).codeStepSeconds).toBeDefined()
    expect(validateDisplayQr({ codeStepSeconds: 3601, passMinutes: 10 }).codeStepSeconds).toBeDefined()
    expect(validateDisplayQr({ codeStepSeconds: 30.5, passMinutes: 10 }).codeStepSeconds).toBeDefined()
    expect(validateDisplayQr({ codeStepSeconds: 30, passMinutes: 1 }).passMinutes).toBeDefined()
    expect(validateDisplayQr({ codeStepSeconds: 30, passMinutes: 121 }).passMinutes).toBeDefined()
    expect(validateDisplayQr({ codeStepSeconds: true, passMinutes: '' }).codeStepSeconds).toBeDefined()
  })

  it('validates monitoring checksPerDay (1..10, default 3 when omitted) and repeatedExceptionThreshold (1..checks)', () => {
    // Backwards-compatible when checksPerDay is omitted
    expect(
      validateMonitoring({
        defaultGeofenceRadius: 100,
        responseWindowMinutes: 15,
        repeatedExceptionThreshold: 2,
      }),
    ).toEqual({})

    // checksPerDay = 1 allows repeatedExceptionThreshold = 1 and rejects 2
    expect(
      validateMonitoring({
        defaultGeofenceRadius: 100,
        responseWindowMinutes: 15,
        checksPerDay: 1,
        repeatedExceptionThreshold: 1,
      }),
    ).toEqual({})
    expect(
      validateMonitoring({
        defaultGeofenceRadius: 100,
        responseWindowMinutes: 15,
        checksPerDay: 1,
        repeatedExceptionThreshold: 2,
      }).repeatedExceptionThreshold,
    ).toBeDefined()

    // checksPerDay = 6 allows threshold 1..6 and rejects 7
    expect(
      validateMonitoring({
        defaultGeofenceRadius: 100,
        responseWindowMinutes: 15,
        checksPerDay: 6,
        repeatedExceptionThreshold: 5,
      }),
    ).toEqual({})
    expect(
      validateMonitoring({
        defaultGeofenceRadius: 100,
        responseWindowMinutes: 15,
        checksPerDay: 6,
        repeatedExceptionThreshold: 7,
      }).repeatedExceptionThreshold,
    ).toBeDefined()

    // Rejects checksPerDay outside 1..10
    expect(
      validateMonitoring({
        defaultGeofenceRadius: 100,
        responseWindowMinutes: 15,
        checksPerDay: 0,
        repeatedExceptionThreshold: 1,
      }).checksPerDay,
    ).toBeDefined()
    expect(
      validateMonitoring({
        defaultGeofenceRadius: 100,
        responseWindowMinutes: 15,
        checksPerDay: 11,
        repeatedExceptionThreshold: 2,
      }).checksPerDay,
    ).toBeDefined()
  })

  it('composes displayQr and monitoring.checksPerDay defaults when missing from DB rows', () => {
    const composed = composeSettings({
      general: [{ key: 'monitoring', value: { smsEnabled: true } }],
      companies: [],
      versions: [],
    })
    expect(composed.displayQr).toEqual({ codeStepSeconds: 30, passMinutes: 10 })
    expect(composed.monitoring.checksPerDay).toBe(3)
  })
})

describe('employee category parity & Supervisor / Suppervisor / Sales Rep / Merchandiser recognition', () => {
  it('keeps supabase/functions/_shared/rules/categories.js and src/constants/employeeCategories.js byte-for-byte identical', () => {
    const backendSrc = readRepoFile('supabase/functions/_shared/rules/categories.js')
    const frontendSrc = readRepoFile('src/constants/employeeCategories.js')
    expect(backendSrc).toBe(frontendSrc)
    expect(CATEGORIES.supervisor.id).toBe('supervisor')
    expect(TRACKED_CATEGORIES).toEqual(['supervisor', 'sales-rep', 'merchandiser'])
  })

  it('maps Supervisor, Suppervisor, Field Supervisor, Sales Supervisor, Sales Rep, and Merchandiser to field categories', () => {
    for (const title of ['Supervisor', 'Suppervisor', 'Field Supervisor', 'Sales Supervisor', 'Regional Supervisor']) {
      expect(categoryForPosition(title)).toBe('supervisor')
      expect(needsShopList(title)).toBe(true)
      expect(requiresShop(title)).toBe(true)
      expect(isFieldSupervisor(title)).toBe(true)

      const entry = rosterEntry(
        employeeFromRow({
          staff_id: 'RTL-0099',
          status: 'ACTIVE',
          company_id: 'retail',
          company_name: 'Retail',
          full_name: 'Kofi Mensah',
          position: title,
          payment_method: 'mobile-money',
          phone: '0241234567',
          assigned_shop_id: null,
          joined_on: '2026-01-01',
          registered_at: '2026-01-01T08:00:00Z',
        }),
        new Map(),
      )
      expect(entry.isFieldRole).toBe(true)
    }

    // Elevated management titles cannot be added as field supervisors
    expect(isFieldSupervisor('Supervisor Manager')).toBe(false)
    expect(isFieldSupervisor('Head of Supervisors')).toBe(false)

    // Self-registration and HR onboarding both allow monitored field "Suppervisor", while blocking management titles
    const baseReg = {
      companyId: 'retail',
      firstName: 'Yaw',
      lastName: 'Boateng',
      phone: '0241234567',
      paymentMethod: 'mobile-money',
      position: 'Suppervisor',
      assignedShopIds: ['SHP-1'],
      biometricConsent: true,
    }
    expect(parseRegistration(baseReg).errors).toBeUndefined()
    expect(parseRegistration(baseReg, { addedByHr: true }).errors).toBeUndefined()
    expect(parseRegistration({ ...baseReg, position: 'Supervisor Manager' }).errors?.position).toBeTruthy()
  })
})

describe('random daily SMS scheduling without shop pins & checksPerDay reconciliation', () => {
  const TUE = '2026-11-10' // Tuesday

  it('schedules random SMS checks for Sales Reps, Supervisors (including Suppervisor), and Merchandisers even with 0 mapped shop pins', () => {
    const now = new Date('2026-11-10T07:30:00.000Z') // before 08:00 shift start
    const settings = makeSettings({ checksPerDay: 4 })
    const roster = [
      { employeeId: 'RTL-0001', companyId: 'retail', position: 'Sales Representative', isFieldRole: true, shopId: null, employmentStart: '2026-01-01', employmentEnd: null },
      { employeeId: 'RTL-0002', companyId: 'retail', position: 'Suppervisor', isFieldRole: true, shopId: null, employmentStart: '2026-01-01', employmentEnd: null },
      { employeeId: 'RTL-0003', companyId: 'retail', position: 'Merchandiser', isFieldRole: true, shopId: null, employmentStart: '2026-01-01', employmentEnd: null },
      { employeeId: 'RTL-0004', companyId: 'retail', position: 'Cashier', isFieldRole: false, shopId: null, employmentStart: '2026-01-01', employmentEnd: null },
    ]
    const ctx = makeCtx(settings, now)

    const rows = planVerificationScheduleRows({
      now,
      roster,
      settings,
      ctx,
      lists: new Map(), // 0 shops on anyone's list
      shopsById: new Map(), // 0 mapped shop pins
      existingEmployeeIds: [],
      random: () => 0.5,
    })

    // 3 field staff * 4 checksPerDay = 12 rows; Cashier excluded
    expect(rows).toHaveLength(12)
    for (const id of ['RTL-0001', 'RTL-0002', 'RTL-0003']) {
      const empRows = rows.filter((r) => r.employee_id === id)
      expect(empRows.map((r) => r.verification_number)).toEqual([1, 2, 3, 4])
    }
    expect(rows.some((r) => r.employee_id === 'RTL-0004')).toBe(false)
  })

  it('divides full and remaining shifts proportionally across checksPerDay 1..10', () => {
    expect(scheduleCheckMinutes(480, 1020, () => 0.5, 1)).toHaveLength(1)
    expect(scheduleCheckMinutes(480, 1020, () => 0.5, 5)).toHaveLength(5)
    const ten = scheduleCheckMinutes(480, 1020, () => 0.5, 10)
    expect(ten).toHaveLength(10)
    for (let i = 1; i < ten.length; i++) {
      expect(ten[i]).toBeGreaterThan(ten[i - 1])
    }

    // Mid-shift at 10:00 (600m) with 415m remaining and checksPerDay = 6
    const rem6 = scheduleRemainingCheckMinutes(480, 1020, 600, () => 0.4, 5, 6)
    expect(rem6.length).toBeGreaterThanOrEqual(4)
    expect(rem6[0]).toBeGreaterThanOrEqual(605)
    expect(rem6[rem6.length - 1]).toBeLessThan(1020)
  })

  it('reconciles checksPerDay increases (schedules maxExistingNumber+1..checksPerDay) and reductions (cancels undispatched > checksPerDay)', async () => {
    const now = new Date(`${TUE}T11:00:00.000Z`) // 11:00 UTC -> remaining [11:05, 17:00)
    const roster = [
      { employeeId: 'RTL-0001', companyId: 'retail', position: 'Supervisor', isFieldRole: true, shopId: null, employmentStart: '2026-01-01', employmentEnd: null },
      { employeeId: 'RTL-0002', companyId: 'retail', position: 'Sales Rep', isFieldRole: true, shopId: null, employmentStart: '2026-01-01', employmentEnd: null },
    ]

    // 1) Increase checksPerDay from 3 -> 5 mid-shift (RTL-0001 active, RTL-0002 already clocked out)
    const settings5 = makeSettings({ checksPerDay: 5 })
    const ctx5 = makeCtx(settings5, now, [
      { staffId: 'RTL-0001', date: TUE, type: 'check-in', time: `${TUE}T08:02:00.000Z` },
      { staffId: 'RTL-0002', date: TUE, type: 'check-in', time: `${TUE}T08:00:00.000Z` },
      { staffId: 'RTL-0002', date: TUE, type: 'check-out', time: `${TUE}T10:45:00.000Z` },
    ])
    const existing3 = [
      { id: 1, employee_id: 'RTL-0001', company_id: 'retail', date: TUE, verification_number: 1, scheduled_at: `${TUE}T09:15:00.000Z`, dispatched_at: `${TUE}T09:15:02.000Z`, result: null },
      { id: 2, employee_id: 'RTL-0001', company_id: 'retail', date: TUE, verification_number: 2, scheduled_at: `${TUE}T12:30:00.000Z`, dispatched_at: null, result: null },
      { id: 3, employee_id: 'RTL-0001', company_id: 'retail', date: TUE, verification_number: 3, scheduled_at: `${TUE}T15:10:00.000Z`, dispatched_at: null, result: null },
    ]

    const increasePlan = planVerificationScheduleReconciliation({
      now,
      roster,
      settings: settings5,
      ctx: ctx5,
      existingRows: existing3,
      random: () => 0.5,
    })
    expect(increasePlan.rowsToCancel).toHaveLength(0)
    // Only RTL-0001 gets checks #4 and #5; RTL-0002 clocked out so skipped
    expect(increasePlan.rowsToUpsert.map((r) => [r.employee_id, r.verification_number])).toEqual([
      ['RTL-0001', 4],
      ['RTL-0001', 5],
    ])
    for (const row of increasePlan.rowsToUpsert) {
      expect(Date.parse(row.scheduled_at)).toBeGreaterThanOrEqual(Date.parse(`${TUE}T11:05:00.000Z`))
      expect(Date.parse(row.scheduled_at)).toBeLessThan(Date.parse(`${TUE}T17:00:00.000Z`))
    }

    // 2) Reduce checksPerDay from 5 -> 2 via reconcileTodayVerificationSchedule
    const settings2 = makeSettings({ checksPerDay: 2 })
    const ctx2 = makeCtx(settings2, now, [
      { staffId: 'RTL-0001', date: TUE, type: 'check-in', time: `${TUE}T08:02:00.000Z` },
    ])
    const cancelExcessRows = vi.fn(async () => 3)
    const upsertReconciledRows = vi.fn(async () => {})
    const recResult = await reconcileTodayVerificationSchedule(
      {
        smsConfigured: () => true,
        loadFacts: async () => ({ settings: settings2, ctx: ctx2, roster: [roster[0]], shopsById: new Map() }),
        loadExistingScheduleRows: async () => existing3.slice(0, 2),
        cancelExcessRows,
        upsertReconciledRows,
      },
      { now },
    )
    expect(cancelExcessRows).toHaveBeenCalledWith({
      date: TUE,
      aboveNumber: 2,
      nowIso: now.toISOString(),
      staffIds: undefined,
    })
    expect(recResult).toEqual({ scheduled: 0, cancelled: 3 })
    expect(upsertReconciledRows).not.toHaveBeenCalled()
  })
})

describe('SMS live location capture & auto-session Live Field Tracker bridging', () => {
  it('maps latitude/longitude in smsEventFromRow and builds verified records even with 0 mapped shops', () => {
    const gps = measureShopDistance({ latitude: 5.6037, longitude: -0.187 }, [])
    expect(gps).toEqual({ status: 'recorded', distance: null, shopId: null })
    expect(verificationResult(true, gps.status)).toBe('verified')

    const ev = smsEventFromRow({
      event_id: 'RTL-0002-2026-11-10-v1',
      employee_id: 'RTL-0002',
      verification_number: 1,
      dispatched_at: '2026-11-10T10:00:00Z',
      delivery_status: 'delivered',
      responded_at: '2026-11-10T10:02:00Z',
      face_verification_status: 'passed',
      liveness_status: 'not-checked',
      gps_verification_status: 'recorded',
      latitude: 5.6037,
      longitude: -0.187,
      distance_from_shop: null,
      gps_accuracy: 12,
      result: 'verified',
    })
    expect(ev.latitude).toBe(5.6037)
    expect(ev.longitude).toBe(-0.187)

    const settings = makeSettings({ checksPerDay: 1 })
    const ctx = contextFromRows(
      {
        events: [
          {
            id: 'e1',
            employee_id: 'RTL-0002',
            full_name: 'Kofi Mensah',
            company_id: 'retail',
            company_name: 'Retail',
            type: 'check-in',
            status: 'on-time',
            date: '2026-11-10',
            occurred_at: '2026-11-10T08:00:00Z',
            weekend: false,
            overtime_hours: null,
          },
        ],
        corrections: [],
        correctionHistory: [],
        holidays: [],
        leaves: [],
        shops: [],
        verifications: [
          {
            date: '2026-11-10',
            event_id: 'RTL-0002-2026-11-10-v1',
            employee_id: 'RTL-0002',
            verification_number: 1,
            dispatched_at: '2026-11-10T10:00:00Z',
            delivery_status: 'delivered',
            responded_at: '2026-11-10T10:02:00Z',
            face_verification_status: 'passed',
            liveness_status: 'not-checked',
            gps_verification_status: 'recorded',
            latitude: 5.6037,
            longitude: -0.187,
            distance_from_shop: null,
            gps_accuracy: 12,
            result: 'verified',
          },
        ],
      },
      settings,
      new Date('2026-11-10T18:00:00Z'),
    )
    const emp = rosterEntry(
      employeeFromRow({
        staff_id: 'RTL-0002',
        status: 'ACTIVE',
        company_id: 'retail',
        company_name: 'Retail',
        full_name: 'Kofi Mensah',
        position: 'Suppervisor',
        payment_method: 'mobile-money',
        phone: '0241234567',
        assigned_shop_id: null,
        joined_on: '2026-01-01',
        registered_at: '2026-01-01T08:00:00Z',
      }),
      new Map(),
    )
    const rec = buildRecord(emp, '2026-11-10', ctx)
    expect(rec.verification).toBe('verified')
    expect(rec.gps).toEqual({ status: 'recorded', label: 'Live location captured' })
    expect(rec.smsEvents[0].latitude).toBe(5.6037)
    expect(rec.smsEvents[0].longitude).toBe(-0.187)
  })

  it('bridges live GPS on /ping (before face scan) AND auto-creates an open tracking_session when none exists', async () => {
    const now = new Date('2026-11-10T11:20:00.000Z')
    let createdSession = null
    let recordedBatch = null

    const outcome = await bridgeVerificationGpsToTracker(
      {
        findOpenSession: async () => null, // employee clocked in via QR/HR; no browser session yet
        ensureOpenSession: async ({ staffId, companyId, date, now: ts }) => {
          createdSession = {
            id: 'auto-sess-1',
            staff_id: staffId,
            company_id: companyId,
            date,
            clock_in_at: new Date(ts.getTime() - 1000).toISOString(),
            clock_out_at: null,
            closes_at: new Date(ts.getTime() + 3600_000).toISOString(),
            status: 'open',
          }
          return createdSession
        },
        findLastPoint: async () => null,
        countPoints: async () => 0,
        recordPoints: async (args) => {
          recordedBatch = args
          return 1
        },
      },
      {
        staffId: 'RTL-0002',
        companyId: 'retail',
        date: '2026-11-10',
        now,
        // No facePassed yet (live /ping on SMS link open, or failed face check)
        facePassed: false,
        position: { latitude: 5.6145, longitude: -0.2051, accuracy: 9.4, isMock: false },
      },
    )

    expect(outcome).toEqual({ bridged: true, stored: 1 })
    expect(createdSession?.staff_id).toBe('RTL-0002')
    expect(recordedBatch).toEqual({
      sessionId: 'auto-sess-1',
      points: [
        {
          latitude: 5.6145,
          longitude: -0.2051,
          accuracy: 9,
          recorded_at: '2026-11-10T11:20:00.000Z',
          is_mock: false,
          flagged: null,
        },
      ],
      flags: [],
      latest: {
        latitude: 5.6145,
        longitude: -0.2051,
        accuracy: 9,
        recorded_at: '2026-11-10T11:20:00.000Z',
      },
    })
  })

  it('falls back to upsertTrackingLatest if session auto-open cannot return a session', async () => {
    const now = new Date('2026-11-10T11:25:00.000Z')
    let upsertedLatest = null

    const outcome = await bridgeVerificationGpsToTracker(
      {
        findOpenSession: async () => null,
        ensureOpenSession: async () => null,
        upsertTrackingLatest: async (latest) => {
          upsertedLatest = latest
        },
        findLastPoint: vi.fn(),
        countPoints: vi.fn(),
        recordPoints: vi.fn(),
      },
      {
        staffId: 'RTL-0002',
        companyId: 'retail',
        date: '2026-11-10',
        now,
        position: { latitude: 5.62, longitude: -0.19, accuracy: 11 },
      },
    )

    expect(outcome).toEqual({ bridged: true, stored: 1, reason: 'latest-only' })
    expect(upsertedLatest).toEqual({
      staffId: 'RTL-0002',
      companyId: 'retail',
      date: '2026-11-10',
      latitude: 5.62,
      longitude: -0.19,
      accuracy: 11,
      recorded_at: '2026-11-10T11:25:00.000Z',
    })
  })
})

describe('backend routes & SQL migration contract checks', () => {
  it('ships an idempotent SQL migration for workplace_displays.expires_at, verification_events lat/lng, and 1..10 check constraints', () => {
    const sql = readRepoFile('supabase/migrations/20261115180000_qr_expiry_and_sms_live_location.sql')
    expect(sql).toContain('alter table public.workplace_displays')
    expect(sql).toContain('add column if not exists expires_at timestamptz')
    expect(sql).toContain('alter table public.verification_events')
    expect(sql).toContain('add column if not exists latitude double precision')
    expect(sql).toContain('add column if not exists longitude double precision')
    expect(sql).toContain('verification_number between 1 and 10')
    expect(sql).toContain("'display_qr'")
    expect(sql).toContain('on conflict (key) do nothing')
    expect(sql).toContain("jsonb_set(value, '{checksPerDay}', '3'::jsonb, true)")
  })

  it('wires all required QR display & SMS live-location endpoints across sites.ts, public.ts, and hr.ts', () => {
    const sitesSrc = readRepoFile('supabase/functions/api/sites.ts')
    const publicSrc = readRepoFile('supabase/functions/api/public.ts')
    const hrSrc = readRepoFile('supabase/functions/api/hr.ts')

    expect(sitesSrc).toContain('site-display-expired')
    expect(sitesSrc).toContain('This workplace QR display has expired. Ask HR to extend it or set up a new display.')

    expect(publicSrc).toContain("publicRoutes.get('/public/display-state/:id'")
    expect(publicSrc).toContain('extractSiteCode(body.code)')
    expect(publicSrc).toContain('checksPerDay: settings.monitoring.checksPerDay')
    expect(publicSrc).toContain("publicRoutes.post('/verify/:token/ping'")
    expect(publicSrc).toContain("publicRoutes.post('/public/verify/:token/ping'")

    expect(hrSrc).toContain("hrRoutes.put('/displays/qr-settings'")
    expect(hrSrc).toContain("hrRoutes.patch('/displays/:id'")
    expect(hrSrc).toContain("hrRoutes.post('/displays/:id/claim-here'")
    expect(hrSrc).toContain('reconcileVerificationForToday')
  })
})
