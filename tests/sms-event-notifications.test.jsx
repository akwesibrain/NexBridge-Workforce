import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SMS_NOTIFICATIONS,
  planAttendanceEventSms,
  planVerificationEventSms,
  validateSmsNotificationPrefs,
} from '../supabase/functions/_shared/rules/smsNotifications.js'
import { createRecordContext } from '../supabase/functions/_shared/rules/records.js'
import { planClockInVerificationSchedule } from '../supabase/functions/api/scheduleHelper.ts'
import { isUnicodeSms } from '../supabase/functions/_shared/smsSender.ts'

vi.mock('../src/services/backend/client', () => ({
  api: vi.fn(async () => ({})),
  submit: vi.fn(async () => ({ ok: true })),
  supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
}))

import { NotificationSection } from '../src/components/settings/SettingsSections'

const EMP = {
  staff_id: 'OPS-0004',
  full_name: 'Brain Amponsah',
  company_name: 'Operations',
  phone: '0540309637',
}

describe('SMS notifications after check-in and check-out', () => {
  it('sends 1-segment GSM ASCII check-in SMS to employee and skips HR on routine on-time scan', () => {
    const plan = planAttendanceEventSms({
      prefs: DEFAULT_SMS_NOTIFICATIONS,
      companyPhone: '0241234567',
      employee: EMP,
      event: {
        type: 'check-in',
        status: 'on-time',
        date: '2026-11-16',
        occurred_at: '2026-11-16T08:14:00Z',
        weekend: false,
      },
      branchShopName: 'China Mall Spintex',
      isTrackedFieldRole: true,
    })

    expect(plan.employeeSms).toBeTruthy()
    expect(plan.employeeSms.to).toBe('0540309637')
    expect(plan.employeeSms.message).toContain('Clock-in confirmed at 08:14')
    expect(plan.employeeSms.message).toContain('China Mall Spintex')
    expect(plan.employeeSms.message.length).toBeLessThanOrEqual(160)
    expect(isUnicodeSms(plan.employeeSms.message)).toBe(false)
    expect(plan.hrSms).toBeNull()
  })

  it('alerts HR by SMS when check-in is LATE', () => {
    const plan = planAttendanceEventSms({
      prefs: { ...DEFAULT_SMS_NOTIFICATIONS, hrAlertPhone: '0209876543' },
      companyPhone: '0241234567',
      employee: EMP,
      event: {
        type: 'check-in',
        status: 'late',
        date: '2026-11-16',
        occurred_at: '2026-11-16T09:25:00Z',
        weekend: false,
      },
      branchShopName: 'China Mall Spintex',
    })

    expect(plan.employeeSms.message).toContain('Late clock-in confirmed at 09:25')
    expect(plan.hrSms).toBeTruthy()
    expect(plan.hrSms.to).toBe('0209876543')
    expect(plan.hrSms.message).toContain('clocked in LATE at 09:25')
    expect(plan.hrSms.message.length).toBeLessThanOrEqual(160)
  })

  it('sends check-out SMS with overtime & GPS stop notice, and alerts HR when overtime is recorded', () => {
    const plan = planAttendanceEventSms({
      prefs: DEFAULT_SMS_NOTIFICATIONS,
      companyPhone: '0241234567',
      employee: EMP,
      event: {
        type: 'check-out',
        status: 'on-time',
        date: '2026-11-16',
        occurred_at: '2026-11-16T18:30:00Z',
        overtime_hours: 1.5,
        weekend: false,
      },
      branchShopName: 'China Mall Spintex',
      isTrackedFieldRole: true,
    })

    expect(plan.employeeSms.message).toContain('Clock-out confirmed at 18:30')
    expect(plan.employeeSms.message).toContain('+1.5h OT')
    expect(plan.employeeSms.message).toContain('GPS sharing stopped.')
    expect(plan.employeeSms.message.length).toBeLessThanOrEqual(160)
    expect(plan.hrSms).toBeTruthy()
    expect(plan.hrSms.to).toBe('0241234567')
    expect(plan.hrSms.message).toContain('clocked out at 18:30 (+1.5h OT)')
  })
})

describe('SMS notifications after attendance & branch verification', () => {
  it('texts employee on passed SMS verification and texts both employee + HR on outside-shop / failed-face', () => {
    const passed = planVerificationEventSms({
      prefs: DEFAULT_SMS_NOTIFICATIONS,
      companyPhone: '0241234567',
      employee: EMP,
      kind: 'sms-check',
      result: 'verified',
      shopName: 'China Mall Spintex',
      occurredAt: '2026-11-16T11:40:00Z',
    })
    expect(passed.employeeSms.message).toContain('Attendance verification passed at 11:40')
    expect(passed.hrSms).toBeNull()

    const failed = planVerificationEventSms({
      prefs: DEFAULT_SMS_NOTIFICATIONS,
      companyPhone: '0241234567',
      employee: EMP,
      kind: 'sms-check',
      result: 'outside-shop',
      shopName: 'China Mall Spintex',
      distanceM: 640,
      occurredAt: '2026-11-16T11:45:00Z',
    })
    expect(failed.employeeSms.message).toContain('Verification flagged (outside shop (640m))')
    expect(failed.hrSms).toBeTruthy()
    expect(failed.hrSms.message).toContain('HR Alert: Brain Amponsah (OPS-0004) verification flagged')
  })

  it('texts employee on standalone branch verification and alerts HR on near-branch / unmapped capture', () => {
    const near = planVerificationEventSms({
      prefs: DEFAULT_SMS_NOTIFICATIONS,
      companyPhone: '0241234567',
      employee: EMP,
      kind: 'branch-location',
      code: 'verified-near-branch',
      shopName: 'China Mall Spintex',
      distanceM: 320,
      occurredAt: '2026-11-16T08:05:00Z',
    })
    expect(near.employeeSms.message).toContain('pending HR review')
    expect(near.hrSms).toBeTruthy()
    expect(near.hrSms.message).toContain('near branch (320m)')
  })

  it('validates optional HR SMS alert phone and renders SMS Notifications controls in Settings', () => {
    expect(validateSmsNotificationPrefs({ hrAlertPhone: 'bad' }).hrAlertPhone).toBeTruthy()
    expect(validateSmsNotificationPrefs({ hrAlertPhone: '0540309637' })).toEqual({})

    const html = renderToStaticMarkup(
      createElement(NotificationSection, {
        user: {
          id: 'hr-1',
          role: 'HR Manager',
          roleId: 'hr-manager',
          status: 'active',
          companyIds: ['operations'],
          grants: { settings: ['view', 'edit', 'manage'] },
        },
      }),
    )
    expect(html).toContain('SMS Notifications (Check-in, Check-out &amp; Verification)')
    expect(html).toContain('Send after check-in')
    expect(html).toContain('Send after check-out')
    expect(html).toContain('Send after verification')
    expect(html).toContain('Text HR when needed')
  })
})

describe('planClockInVerificationSchedule timing recovery', () => {
  it('replans full 3/3 checks across remaining shift when Check #1 was cancelled before clock-in', () => {
    const now = new Date('2026-11-16T13:18:00Z')
    const settings = {
      monitoring: { smsEnabled: true, checksPerDay: 3 },
      workingHoursVersions: {
        'operations': [{ effectiveFrom: '2026-11-13', values: { startTime: '08:00', endTime: '17:00', workingDays: [1, 2, 3, 4, 5] } }],
      },
      attendanceVersions: [{ effectiveFrom: '2026-11-01', values: { clockOutWindowMinutes: 120 } }],
    }
    const ctx = createRecordContext({
      now,
      events: [{ staffId: 'OPS-0004', date: '2026-11-16', type: 'check-in', time: '2026-11-16T13:17:37Z' }],
      corrections: {},
      customHolidays: [],
      leaves: [],
      shopsById: new Map(),
      hoursFor: () => ({
        effectiveFrom: '2000-01-01',
        workingDays: [1, 2, 3, 4, 5],
        startTime: '08:00',
        lateAfter: '09:00',
        endTime: '17:00',
        overtimeStart: '17:01',
        breakStart: '12:30',
        breakMinutes: 0,
      }),
      attendanceRulesFor: () => ({ clockOutWindowMinutes: 120 }),
    })
    const roster = [
      {
        employeeId: 'OPS-0004',
        companyId: 'operations',
        position: 'Merchandiser',
        isFieldRole: true,
        employmentStart: '2026-11-01',
        employmentEnd: null,
      },
    ]
    const existingRows = [
      {
        employee_id: 'OPS-0004',
        company_id: 'operations',
        date: '2026-11-16',
        verification_number: 1,
        scheduled_at: '2026-11-16T13:12:00Z',
        dispatched_at: '2026-11-16T13:12:01Z',
        result: 'cancelled',
      },
      {
        employee_id: 'OPS-0004',
        company_id: 'operations',
        date: '2026-11-16',
        verification_number: 2,
        scheduled_at: '2026-11-16T16:22:00Z',
        dispatched_at: null,
        result: null,
      },
    ]

    const plan = planClockInVerificationSchedule({
      now,
      roster,
      settings,
      ctx,
      existingRows,
      requireClockedIn: true,
      random: () => 0.5,
    })

    expect(plan.staffIdsToClean).toEqual(['OPS-0004'])
    expect(plan.rowsToUpsert).toHaveLength(3)
    expect(plan.rowsToUpsert.map((r) => r.verification_number)).toEqual([1, 2, 3])
    for (const row of plan.rowsToUpsert) {
      expect(Date.parse(row.scheduled_at)).toBeGreaterThan(now.getTime())
      expect(Date.parse(row.scheduled_at)).toBeLessThan(Date.parse('2026-11-16T17:00:00Z'))
    }
  })
})
