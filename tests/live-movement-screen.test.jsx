import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  bearingDegrees,
  compassLabel,
  summariseMovementState,
  thinTrailPoints,
} from '../supabase/functions/_shared/rules/tracking.js'
import { fleetTrailsGeoJson } from '../src/services/trailService.js'

vi.mock('../src/services/backend/client', () => ({
  api: vi.fn(async () => ({ trails: {}, rows: [], totals: null })),
  submit: vi.fn(),
  supabase: {
    auth: { getSession: async () => ({ data: { session: null } }) },
  },
}))

import LiveFieldTracker from '../src/pages/LiveFieldTracker'
import SalesMonitoring from '../src/pages/SalesMonitoring'
import FieldVisitsMonitoring from '../src/pages/FieldVisitsMonitoring'

const HR_USER = {
  id: 'hr-1',
  name: 'Ama HR',
  role: 'HR Manager',
  roleId: 'hr-manager',
  status: 'active',
  companyIds: ['retail'],
  grants: {
    'sales-monitoring': ['view', 'edit', 'export'],
    shops: ['view', 'create', 'edit'],
    notifications: ['view', 'edit', 'manage'],
    reports: ['view', 'export'],
    attendance: ['view', 'export'],
  },
}

const COMPANY = { id: 'retail', name: 'Retail' }

describe('Live movement kinematics (bearing, downsampling & motion state)', () => {
  it('computes compass bearings and labels accurately', () => {
    // Eastward along Spintex Road, Accra
    const eastDeg = bearingDegrees(
      { latitude: 5.63948, longitude: -0.14 },
      { latitude: 5.63948, longitude: -0.1244 },
    )
    expect(eastDeg).toBeGreaterThanOrEqual(88)
    expect(eastDeg).toBeLessThanOrEqual(92)
    expect(compassLabel(eastDeg)).toBe('E')

    // Northward
    const northDeg = bearingDegrees(
      { latitude: 5.6, longitude: -0.18 },
      { latitude: 5.62, longitude: -0.18 },
    )
    expect(northDeg).toBe(0)
    expect(compassLabel(northDeg)).toBe('N')
  })

  it('distinguishes active moving staff from stationary staff at a shop and stale trails', () => {
    const nowMs = Date.parse('2026-11-16T10:10:00Z')
    const movingPoints = [
      { latitude: 5.63948, longitude: -0.1400, accuracy: 12, at: '2026-11-16T10:04:00Z' },
      { latitude: 5.63948, longitude: -0.1320, accuracy: 10, at: '2026-11-16T10:07:00Z' },
      { latitude: 5.63948, longitude: -0.1244, accuracy: 11, at: '2026-11-16T10:09:30Z' },
    ]
    const moving = summariseMovementState(movingPoints, nowMs)
    expect(moving.moving).toBe(true)
    expect(moving.motionState).toBe('moving')
    expect(moving.compass).toBe('E')
    expect(moving.speedKmh).toBeGreaterThan(10)
    expect(moving.distanceKm).toBeGreaterThan(1.5)

    const stationaryPoints = [
      { latitude: 5.63948, longitude: -0.1244, accuracy: 8, at: '2026-11-16T10:06:00Z' },
      { latitude: 5.63950, longitude: -0.12442, accuracy: 9, at: '2026-11-16T10:09:30Z' },
    ]
    const stationary = summariseMovementState(stationaryPoints, nowMs)
    expect(stationary.moving).toBe(false)
    expect(stationary.motionState).toBe('stationary')
    expect(stationary.speedKmh).toBe(0)

    const idle = summariseMovementState(movingPoints, Date.parse('2026-11-16T11:00:00Z'))
    expect(idle.moving).toBe(false)
    expect(idle.motionState).toBe('idle')
    expect(idle.distanceKm).toBe(moving.distanceKm)
  })

  it('downsamples dense trails while preserving exact start and end points', () => {
    const dense = Array.from({ length: 300 }, (_, i) => ({
      latitude: 5.6 + i * 0.0002,
      longitude: -0.2 + i * 0.0002,
      at: new Date(Date.parse('2026-11-16T08:00:00Z') + i * 20000).toISOString(),
    }))
    const thinned = thinTrailPoints(dense, 50)
    expect(thinned).toHaveLength(50)
    expect(thinned[0]).toEqual(dense[0])
    expect(thinned[49]).toEqual(dense[299])
  })
})

describe('fleetTrailsGeoJson multi-role route rendering', () => {
  it('builds colour-coded route lines and waypoints for Supervisors, Sales Reps, and Merchandisers', () => {
    const trails = {
      'RTL-0001': {
        staffId: 'RTL-0001',
        fullName: 'Kofi Sup',
        category: 'supervisor',
        moving: true,
        points: [
          { latitude: 5.60, longitude: -0.20, at: '2026-11-16T09:00:00Z' },
          { latitude: 5.62, longitude: -0.18, at: '2026-11-16T09:10:00Z' },
        ],
      },
      'RTL-0002': {
        staffId: 'RTL-0002',
        fullName: 'Ama Rep',
        category: 'sales-rep',
        moving: false,
        points: [
          { latitude: 5.64, longitude: -0.15, at: '2026-11-16T09:00:00Z' },
          { latitude: 5.65, longitude: -0.14, at: '2026-11-16T09:15:00Z' },
        ],
      },
      'RTL-0003': {
        staffId: 'RTL-0003',
        fullName: 'Yaw Merch',
        category: 'merchandiser',
        moving: false,
        points: [
          { latitude: 5.639, longitude: -0.125, at: '2026-11-16T09:00:00Z' },
          { latitude: 5.6395, longitude: -0.1244, at: '2026-11-16T09:20:00Z' },
        ],
      },
    }

    const all = fleetTrailsGeoJson(trails, { supervisor: true, 'sales-rep': true, merchandiser: true }, { selectedId: 'RTL-0001' })
    expect(all.lines.features).toHaveLength(3)
    expect(all.lines.features.find((f) => f.properties.staffId === 'RTL-0001').properties).toMatchObject({
      color: '#15803d',
      moving: true,
      selected: true,
    })
    expect(all.lines.features.find((f) => f.properties.staffId === 'RTL-0002').properties.color).toBe('#dc2626')
    expect(all.lines.features.find((f) => f.properties.staffId === 'RTL-0003').properties.color).toBe('#111827')

    const onlySup = fleetTrailsGeoJson(trails, { supervisor: true, 'sales-rep': false, merchandiser: false })
    expect(onlySup.lines.features).toHaveLength(1)
    expect(onlySup.lines.features[0].properties.staffId).toBe('RTL-0001')
  })
})

describe('On-screen Live Movement UI across Live Tracker & Field Monitoring', () => {
  it('renders LiveFieldTracker with Movement trails toggle, Live Movement board, and role filters', () => {
    const html = renderToStaticMarkup(
      createElement(LiveFieldTracker, { company: COMPANY, user: HR_USER }),
    )
    expect(html).toContain('Movement trails: On')
    expect(html).toContain('Completed shifts')
    expect(html).toContain('Live Movement — Supervisors, Sales Reps &amp; Merchandisers')
    expect(html).toContain('Moving right now')
    expect(html).toContain('Stationed at shop / outlet')
    expect(html).toContain('Movement routes on map')
    expect(html).toContain('Total distance moved today')
  })

  it('renders 1-click See Movement on Map buttons in Merchandiser, Sales Rep, and Supervisor Monitoring', () => {
    const merchHtml = renderToStaticMarkup(
      createElement(SalesMonitoring, { company: COMPANY, user: HR_USER, onOpenTracker: () => {} }),
    )
    expect(merchHtml).toContain('See Live Movement on Map →')

    const supHtml = renderToStaticMarkup(
      createElement(FieldVisitsMonitoring, {
        company: COMPANY,
        category: 'supervisor',
        user: HR_USER,
        onOpenTracker: () => {},
      }),
    )
    expect(supHtml).toContain('See Supervisor Movement on Map →')

    const repHtml = renderToStaticMarkup(
      createElement(FieldVisitsMonitoring, {
        company: COMPANY,
        category: 'sales-rep',
        user: HR_USER,
        onOpenTracker: () => {},
      }),
    )
    expect(repHtml).toContain('See Sales Representative Movement on Map →')
  })
})
