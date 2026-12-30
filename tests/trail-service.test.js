import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/services/backend/client', () => ({ api: vi.fn(), submit: vi.fn() }))

const { positionAtTime, trailGeoJson, trailPollPlan } = await import('../src/services/trailService.js')

const BASE = Date.parse('2026-11-14T09:00:00Z')
const iso = (minute) => new Date(BASE + minute * 60000).toISOString()
const pt = (minute, lat, lng) => ({ latitude: lat, longitude: lng, accuracy: 10, at: iso(minute) })

describe('positionAtTime (playback ghost)', () => {
  const points = [pt(0, 5.0, -1.0), pt(10, 6.0, -2.0), pt(20, 6.0, -2.0)]

  it('interpolates between the surrounding points by timestamp', () => {
    const p = positionAtTime(points, BASE + 5 * 60000)
    expect(p.latitude).toBeCloseTo(5.5)
    expect(p.longitude).toBeCloseTo(-1.5)
  })

  it('clamps to the first and last point outside the trail', () => {
    expect(positionAtTime(points, BASE - 60000)).toMatchObject({ latitude: 5.0, longitude: -1.0 })
    expect(positionAtTime(points, BASE + 60 * 60000)).toMatchObject({ latitude: 6.0, longitude: -2.0 })
  })

  it('returns null with no points', () => {
    expect(positionAtTime([], BASE)).toBeNull()
  })
})

describe('trailGeoJson (map line and signal gaps)', () => {
  it('draws one line through every point and a dashed feature over each silence', () => {
    // 0–2 min together, then silence until minute 20 (over the 5-minute stale rule).
    const points = [pt(0, 5.0, -1.0), pt(1, 5.001, -1.0), pt(2, 5.002, -1.0), pt(20, 5.1, -1.1), pt(21, 5.101, -1.1)]
    const { line, gaps } = trailGeoJson(points)
    expect(line.geometry.type).toBe('LineString')
    expect(line.geometry.coordinates).toHaveLength(5)
    expect(line.geometry.coordinates[0]).toEqual([-1.0, 5.0])
    expect(gaps.features).toHaveLength(1)
    expect(gaps.features[0].geometry.coordinates).toEqual([[-1.0, 5.002], [-1.1, 5.1]])
    expect(gaps.features[0].properties.minutes).toBe(18)
  })

  it('no gaps when points flow steadily', () => {
    const points = Array.from({ length: 10 }, (_, m) => pt(m, 5 + m / 100, -1))
    expect(trailGeoJson(points).gaps.features).toHaveLength(0)
  })
})

describe('trailPollPlan (live trail refetch)', () => {
  const live = { status: 'live', points: [] }
  const ended = { status: 'ended', points: [] }

  it('keeps polling a live day after a good fetch', () => {
    expect(trailPollPlan({ lastGood: live, failed: false })).toEqual({ poll: true, stale: false })
  })
  it('keeps polling after one failed refetch of a live day, and flags the data as stale', () => {
    expect(trailPollPlan({ lastGood: live, failed: true })).toEqual({ poll: true, stale: true })
  })
  it('stops for a finished day', () => {
    expect(trailPollPlan({ lastGood: ended, failed: false })).toEqual({ poll: false, stale: false })
  })
  it('does not poll when nothing ever loaded', () => {
    expect(trailPollPlan({ lastGood: null, failed: true })).toEqual({ poll: false, stale: false })
  })
})
