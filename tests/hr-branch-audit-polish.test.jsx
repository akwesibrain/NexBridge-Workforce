import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const clientState = vi.hoisted(() => ({
  tables: new Map(),
  errors: new Map(),
  queries: [],
  channels: [],
  apiCalls: [],
}))

vi.mock('../src/services/backend/client', () => {
  const from = (table) => {
    const q = { table, selectArg: null, gteArgs: [], orders: [] }
    clientState.queries.push(q)
    const builder = {
      select: (cols) => {
        q.selectArg = cols
        return builder
      },
      gte: (col, val) => {
        q.gteArgs.push([col, val])
        return builder
      },
      order: (col, opts) => {
        q.orders.push({ col, opts })
        return builder
      },
      range: async (start, end) => {
        const err = clientState.errors.get(table) ?? null
        if (err) return { data: null, error: err }
        const all = clientState.tables.get(table) ?? []
        return { data: all.slice(start, end + 1), error: null }
      },
    }
    return builder
  }

  const channel = (name) => {
    const ch = { name, handlers: [] }
    clientState.channels.push(ch)
    const builder = {
      on: (type, filter, handler) => {
        ch.handlers.push({ type, filter, handler })
        return builder
      },
      subscribe: () => builder,
    }
    return builder
  }

  return {
    supabase: {
      from,
      channel,
      removeChannel: vi.fn(),
      storage: {
        from: () => ({
          createSignedUrls: async () => ({ data: [], error: null }),
        }),
      },
    },
    api: vi.fn(async (url) => {
      clientState.apiCalls.push(url)
      if (String(url).startsWith('/public/shops')) {
        return {
          shops: [
            {
              shopId: 'SHP-PUBLIC-99',
              companyId: 'retail',
              shopName: 'Marina Mall',
              town: 'Accra',
              area: 'Airport City',
              address: 'Airport Bypass Rd',
            },
          ],
        }
      }
      return {}
    }),
    submit: vi.fn(async () => ({ ok: true })),
  }
})

import {
  branchVerificationFromRow,
  contextFromRows,
  eventFromRow,
  shopFromRow,
} from '../supabase/functions/_shared/rules/facts.js'
import { composeSettings } from '../supabase/functions/_shared/rules/settings.js'
import {
  buildRecord,
  buildRecords,
  createRecordContext,
} from '../supabase/functions/_shared/rules/records.js'
import {
  LIVE_TABLES,
  TABLES,
  clearCache,
  hydrate,
  rows,
  startLiveRefresh,
} from '../src/services/backend/cache.js'
import {
  getAttendanceRecord,
  listAttendanceRecords,
} from '../src/services/attendanceRecordsService.js'
import { loadPublicShops } from '../src/services/shopsService.js'
import AttendanceDetailModal from '../src/components/attendance/AttendanceDetailModal.jsx'

const MON = '2026-11-09'
const TUE = '2026-11-10'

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

const fieldEmp = {
  employeeId: 'RTL-0101',
  fullName: 'Ama Mensah',
  companyId: 'retail',
  companyName: 'Retail',
  position: 'Sales Representative',
  isFieldRole: true,
  shopId: 'SHP-SPINTEX',
  employmentStart: '2026-10-01',
}

const spintexShop = shopFromRow({
  shop_id: 'SHP-SPINTEX',
  company_id: 'retail',
  shop_name: 'Melcom',
  town: 'Accra',
  area: 'Spintex',
  address: 'Spintex Road',
  latitude: 5.6361,
  longitude: -0.1092,
  geofence_radius: 150,
  status: 'active',
})

const laboneShop = shopFromRow({
  shop_id: 'SHP-LABONE',
  company_id: 'retail',
  shop_name: 'Palace Mall',
  town: 'Accra',
  area: 'Labone',
  address: 'Labone Junction',
  latitude: 5.5688,
  longitude: -0.1765,
  geofence_radius: 150,
  status: 'active',
})

beforeEach(() => {
  clientState.tables.clear()
  clientState.errors.clear()
  clientState.queries.length = 0
  clientState.channels.length = 0
  clientState.apiCalls.length = 0
  clearCache()
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('1. facts.js — eventFromRow & branchVerificationFromRow', () => {
  it('maps branch_shop_id and branch_distance_m onto attendance events with null fallbacks', () => {
    const withBranch = eventFromRow({
      id: 'evt-1',
      employee_id: 'RTL-0101',
      full_name: 'Ama Mensah',
      company_id: 'retail',
      company_name: 'Retail',
      type: 'check-in',
      status: 'on-time',
      date: MON,
      occurred_at: `${MON}T08:04:00.000Z`,
      weekend: false,
      overtime_hours: null,
      reason: null,
      photo_path: 'retail/2026-11-09/in.jpg',
      display_id: null,
      branch_shop_id: 'SHP-SPINTEX',
      branch_distance_m: 32,
    })
    expect(withBranch.branchShopId).toBe('SHP-SPINTEX')
    expect(withBranch.branchDistanceM).toBe(32)
    expect(withBranch.displayId).toBeNull()

    const zeroDistance = eventFromRow({
      id: 'evt-2',
      employee_id: 'RTL-0101',
      type: 'check-out',
      date: MON,
      occurred_at: `${MON}T17:02:00.000Z`,
      branch_shop_id: 'SHP-SPINTEX',
      branch_distance_m: 0,
    })
    expect(zeroDistance.branchShopId).toBe('SHP-SPINTEX')
    expect(zeroDistance.branchDistanceM).toBe(0)

    const withoutBranch = eventFromRow({
      id: 'evt-3',
      employee_id: 'RTL-0101',
      type: 'check-in',
      date: MON,
      occurred_at: `${MON}T08:00:00.000Z`,
    })
    expect(withoutBranch.branchShopId).toBeNull()
    expect(withoutBranch.branchDistanceM).toBeNull()
  })

  it('maps branch_location_verifications rows cleanly via branchVerificationFromRow', () => {
    const mapped = branchVerificationFromRow({
      id: 'bv-101',
      staff_id: 'RTL-0101',
      company_id: 'retail',
      shop_id: 'SHP-SPINTEX',
      shop_name: 'Melcom — Spintex, Accra',
      context: 'check-in',
      verified: true,
      distance_m: 32,
      permitted_radius_m: 150,
      gps_accuracy: 11,
      latitude: 5.6362,
      longitude: -0.1091,
      occurred_at: `${MON}T08:04:00Z`,
      date: MON,
    })
    expect(mapped).toEqual({
      id: 'bv-101',
      staffId: 'RTL-0101',
      companyId: 'retail',
      shopId: 'SHP-SPINTEX',
      shopName: 'Melcom — Spintex, Accra',
      context: 'check-in',
      verified: true,
      distanceM: 32,
      permittedRadiusM: 150,
      gpsAccuracy: 11,
      latitude: 5.6362,
      longitude: -0.1091,
      occurredAt: `${MON}T08:04:00Z`,
      date: MON,
    })
  })
})

describe('2. records.js — buildRecords & captureDigital branch GPS verification', () => {
  function makeCtx(overrides = {}) {
    return createRecordContext({
      now: new Date(`${TUE}T12:00:00.000Z`),
      events: [],
      corrections: {},
      customHolidays: [],
      leaves: [],
      shopsById: new Map([
        ['SHP-SPINTEX', spintexShop],
        ['SHP-LABONE', laboneShop],
      ]),
      displayNames: new Map([['dsp-hq', 'HQ Reception']]),
      hoursFor: () => HOURS,
      attendanceRulesFor: () => ({ clockOutWindowMinutes: 120 }),
      ...overrides,
    })
  }

  it('reports verified check-in and check-out branch GPS instead of "no workplace QR code was scanned"', () => {
    const events = [
      eventFromRow({
        id: 'e-in',
        employee_id: fieldEmp.employeeId,
        type: 'check-in',
        date: MON,
        occurred_at: `${MON}T08:05:00.000Z`,
        branch_shop_id: 'SHP-SPINTEX',
        branch_distance_m: 32,
      }),
      eventFromRow({
        id: 'e-out',
        employee_id: fieldEmp.employeeId,
        type: 'check-out',
        date: MON,
        occurred_at: `${MON}T17:10:00.000Z`,
        branch_shop_id: 'SHP-LABONE',
        branch_distance_m: 18,
      }),
    ]
    const [rec] = buildRecords([fieldEmp], [MON], makeCtx({ events }))
    expect(rec.checkInBranchShopId).toBe('SHP-SPINTEX')
    expect(rec.checkInBranchDistanceM).toBe(32)
    expect(rec.checkInBranchName).toBe('Melcom — Spintex, Accra')
    expect(rec.checkOutBranchShopId).toBe('SHP-LABONE')
    expect(rec.checkOutBranchDistanceM).toBe(18)
    expect(rec.checkOutBranchName).toBe('Palace Mall — Labone, Accra')

    expect(rec.gps.status).toBe('passed')
    expect(rec.gps.label).toBe(
      'Verified at Melcom — Spintex, Accra (32 m from branch) · Check-out verified at Palace Mall — Labone, Accra (18 m from branch)',
    )
    expect(rec.gps.label).not.toContain('no workplace QR code was scanned')
    expect(rec.scanEvents).toEqual([
      {
        at: `${MON}T08:05:00.000Z`,
        label: 'Clock-in face scan',
        outcome: 'Face matched · GPS verified at Melcom — Spintex, Accra (32 m from branch)',
      },
      {
        at: `${MON}T17:10:00.000Z`,
        label: 'Clock-out face scan',
        outcome: 'Face matched · GPS verified at Palace Mall — Labone, Accra (18 m from branch)',
      },
    ])
  })

  it('keeps workplace QR display behavior 100% identical when checkInSite is present', () => {
    const events = [
      eventFromRow({
        id: 'e-qr',
        employee_id: fieldEmp.employeeId,
        type: 'check-in',
        date: MON,
        occurred_at: `${MON}T08:01:00.000Z`,
        display_id: 'dsp-hq',
        branch_shop_id: 'SHP-SPINTEX',
        branch_distance_m: 12,
      }),
    ]
    const rec = buildRecord(fieldEmp, MON, makeCtx({ events }))
    expect(rec.checkInSite).toBe('HQ Reception')
    expect(rec.gps).toEqual({
      status: 'passed',
      label: 'At the workplace — scanned the QR code at HQ Reception',
    })
    expect(rec.scanEvents[0].outcome).toBe('Face matched · QR code at HQ Reception')
  })

  it('sets checkInBranchName to null when shop is not in shopsById and keeps unverified fallback when neither QR nor branch exists', () => {
    const branchNoShopCtx = makeCtx({
      shopsById: new Map(),
      events: [
        eventFromRow({
          id: 'e-unknown-shop',
          employee_id: fieldEmp.employeeId,
          type: 'check-in',
          date: MON,
          occurred_at: `${MON}T08:03:00.000Z`,
          branch_shop_id: 'SHP-PUBLIC-99',
          branch_distance_m: 41,
        }),
      ],
    })
    const recUnknown = buildRecord(fieldEmp, MON, branchNoShopCtx)
    expect(recUnknown.checkInBranchShopId).toBe('SHP-PUBLIC-99')
    expect(recUnknown.checkInBranchName).toBeNull()
    expect(recUnknown.gps).toEqual({
      status: 'passed',
      label: 'Verified at SHP-PUBLIC-99 (41 m from branch)',
    })

    const noEvidenceCtx = makeCtx({
      events: [
        eventFromRow({
          id: 'e-plain',
          employee_id: fieldEmp.employeeId,
          type: 'check-in',
          date: MON,
          occurred_at: `${MON}T08:03:00.000Z`,
        }),
      ],
    })
    const recPlain = buildRecord(fieldEmp, MON, noEvidenceCtx)
    expect(recPlain.gps).toEqual({
      status: 'not-captured',
      label: 'Not captured — no workplace QR code was scanned',
    })
  })
})

describe('3. attendanceRecordsService & AttendanceDetailModal — enrichment & UI rendering', () => {
  it('renders verified check-in and check-out branch name & distance in AttendanceDetailModal instead of "no workplace QR code was scanned"', () => {
    const ctx = contextFromRows(
      {
        events: [
          {
            id: 'ev-1',
            employee_id: fieldEmp.employeeId,
            full_name: fieldEmp.fullName,
            company_id: fieldEmp.companyId,
            company_name: fieldEmp.companyName,
            type: 'check-in',
            status: 'on-time',
            date: MON,
            occurred_at: `${MON}T08:04:00.000Z`,
            branch_shop_id: 'SHP-SPINTEX',
            branch_distance_m: 32,
          },
          {
            id: 'ev-2',
            employee_id: fieldEmp.employeeId,
            full_name: fieldEmp.fullName,
            company_id: fieldEmp.companyId,
            company_name: fieldEmp.companyName,
            type: 'check-out',
            status: 'checked-out',
            date: MON,
            occurred_at: `${MON}T17:06:00.000Z`,
            branch_shop_id: 'SHP-LABONE',
            branch_distance_m: 24,
          },
        ],
        corrections: [],
        correctionHistory: [],
        holidays: [],
        leaves: [],
        shops: [
          {
            shop_id: 'SHP-SPINTEX',
            company_id: 'retail',
            shop_name: 'Melcom',
            town: 'Accra',
            area: 'Spintex',
            address: 'Spintex Road',
            status: 'active',
          },
          {
            shop_id: 'SHP-LABONE',
            company_id: 'retail',
            shop_name: 'Palace Mall',
            town: 'Accra',
            area: 'Labone',
            address: 'Labone Junction',
            status: 'active',
          },
        ],
        verifications: [],
        displays: [],
      },
      composeSettings({ general: [], companies: [], versions: [] }),
      new Date(`${TUE}T12:00:00.000Z`),
    )

    const record = {
      ...buildRecord(fieldEmp, MON, ctx),
      category: 'sales-rep',
    }

    const html = renderToStaticMarkup(
      createElement(AttendanceDetailModal, {
        record,
        canCorrect: true,
        onCorrect: () => {},
        onClose: () => {},
      }),
    )

    expect(html).toContain('Melcom — Spintex, Accra · 32 m from branch')
    expect(html).toContain('Palace Mall — Labone, Accra · 24 m from branch')
    expect(html).toContain('Check-in branch')
    expect(html).toContain('Check-out branch')
    expect(html).toContain(
      'Verified at Melcom — Spintex, Accra (32 m from branch) · Check-out verified at Palace Mall — Labone, Accra (24 m from branch)',
    )
    expect(html).not.toContain('no workplace QR code was scanned')
  })

  it('enriches unresolved checkInBranchName / checkOutBranchName via getShop() in attendanceRecordsService and AttendanceDetailModal', async () => {
    await loadPublicShops('retail')

    clientState.tables.set('employees', [
      {
        staff_id: 'RTL-0101',
        status: 'ACTIVE',
        company_id: 'retail',
        company_name: 'Retail',
        full_name: 'Ama Mensah',
        position: 'Sales Representative',
        joined_on: '2026-10-01',
        registered_at: '2026-10-01T08:00:00Z',
      },
    ])
    // Intentionally leave `shops` cache empty so `recordContext` has no shop entry,
    // forcing `attendanceRecordsService` / `AttendanceDetailModal` to enrich from `getShop()`.
    clientState.tables.set('shops', [])
    clientState.tables.set('attendance_events', [
      {
        id: 'ev-pub-in',
        employee_id: 'RTL-0101',
        full_name: 'Ama Mensah',
        company_id: 'retail',
        company_name: 'Retail',
        type: 'check-in',
        status: 'on-time',
        date: MON,
        occurred_at: `${MON}T08:02:00Z`,
        branch_shop_id: 'SHP-PUBLIC-99',
        branch_distance_m: 19,
      },
    ])
    clientState.tables.set('branch_location_verifications', [
      {
        id: 'bv-pub-1',
        staff_id: 'RTL-0101',
        company_id: 'retail',
        shop_id: 'SHP-PUBLIC-99',
        shop_name: 'Marina Mall — Airport City, Accra',
        context: 'check-in',
        verified: true,
        distance_m: 19,
        permitted_radius_m: 150,
        gps_accuracy: 9,
        latitude: 5.601,
        longitude: -0.174,
        occurred_at: `${MON}T08:02:00Z`,
        date: MON,
      },
    ])

    await hydrate()

    const list = listAttendanceRecords({ companyId: 'retail', dates: [MON] })
    expect(list).toHaveLength(1)
    expect(list[0].checkInBranchShopId).toBe('SHP-PUBLIC-99')
    expect(list[0].checkInBranchName).toBe('Marina Mall — Airport City, Accra')
    expect(list[0].gps.label).toBe('Verified at Marina Mall — Airport City, Accra (19 m from branch)')
    expect(list[0].branchVerifications).toHaveLength(1)
    expect(list[0].branchVerifications[0].shopId).toBe('SHP-PUBLIC-99')

    const single = getAttendanceRecord('RTL-0101', MON)
    expect(single.checkInBranchName).toBe('Marina Mall — Airport City, Accra')

    const html = renderToStaticMarkup(
      createElement(AttendanceDetailModal, {
        record: single,
        canCorrect: false,
        onCorrect: () => {},
        onClose: () => {},
      }),
    )
    expect(html).toContain('Marina Mall — Airport City, Accra · 19 m from branch')
    expect(html).not.toContain('no workplace QR code was scanned')
  })
})

describe('4. cache.js — branch_location_verifications registration & live hydration', () => {
  it('registers branch_location_verifications in TABLES (ordered by occurred_at desc) and LIVE_TABLES, and hydrates seamlessly', async () => {
    expect(TABLES.branch_location_verifications).toBeDefined()
    expect([TABLES.branch_location_verifications.order].flat()[0]).toBe('occurred_at')
    expect(TABLES.branch_location_verifications.ascending).toBe(false)
    expect(LIVE_TABLES).toContain('branch_location_verifications')

    const sampleRow = {
      id: 'bv-live-1',
      staff_id: 'RTL-0101',
      company_id: 'retail',
      shop_id: 'SHP-SPINTEX',
      shop_name: 'Melcom — Spintex, Accra',
      context: 'check-in',
      verified: true,
      distance_m: 28,
      permitted_radius_m: 150,
      gps_accuracy: 10,
      latitude: 5.6361,
      longitude: -0.1092,
      occurred_at: `${MON}T08:00:00Z`,
      date: MON,
    }
    clientState.tables.set('branch_location_verifications', [sampleRow])

    await hydrate()

    const query = clientState.queries.find((q) => q.table === 'branch_location_verifications')
    expect(query).toBeDefined()
    expect(query.orders[0]).toEqual({ col: 'occurred_at', opts: { ascending: false } })
    expect(rows('branch_location_verifications')).toEqual([sampleRow])

    vi.useFakeTimers()
    try {
      const stop = startLiveRefresh()
      clientState.queries.length = 0
      await vi.advanceTimersByTimeAsync(60000)
      expect(clientState.queries.map((q) => q.table)).toContain('branch_location_verifications')
      stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
