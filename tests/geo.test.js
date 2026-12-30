import { describe, expect, it } from 'vitest'
import { circlePolygon, stepToward } from '../src/utils/geo.js'
import { distanceMetres } from '../supabase/functions/_shared/rules/tracking.js'

describe('circlePolygon', () => {
  it('returns a closed GeoJSON polygon whose ring sits at the asked radius', () => {
    const feature = circlePolygon(5.6037, -0.187, 200)
    expect(feature.type).toBe('Feature')
    expect(feature.geometry.type).toBe('Polygon')
    const ring = feature.geometry.coordinates[0]
    // Closed ring: first and last vertex are the same point.
    expect(ring[0]).toEqual(ring[ring.length - 1])
    expect(ring.length).toBeGreaterThanOrEqual(33)
    // Every vertex is [lng, lat] about 200 m from the centre.
    for (const [lng, lat] of ring) {
      const d = distanceMetres({ latitude: 5.6037, longitude: -0.187 }, { latitude: lat, longitude: lng })
      expect(d).toBeGreaterThan(180)
      expect(d).toBeLessThan(220)
    }
  })

  it('keeps the circle round away from the equator (latitude correction)', () => {
    const ring = circlePolygon(9.4008, -0.8393, 500, 16).geometry.coordinates[0]
    const dists = ring.slice(0, -1).map(([lng, lat]) =>
      distanceMetres({ latitude: 9.4008, longitude: -0.8393 }, { latitude: lat, longitude: lng }))
    const min = Math.min(...dists)
    const max = Math.max(...dists)
    expect(max - min).toBeLessThan(30)
  })
})

describe('stepToward', () => {
  it('moves a fraction of the way from one position to another', () => {
    const from = { lat: 5, lng: -1 }
    const to = { lat: 6, lng: 1 }
    expect(stepToward(from, to, 0)).toEqual({ lat: 5, lng: -1 })
    expect(stepToward(from, to, 1)).toEqual({ lat: 6, lng: 1 })
    const half = stepToward(from, to, 0.5)
    expect(half.lat).toBeCloseTo(5.5)
    expect(half.lng).toBeCloseTo(0)
  })

  it('clamps the fraction to [0, 1]', () => {
    const from = { lat: 5, lng: -1 }
    const to = { lat: 6, lng: 1 }
    expect(stepToward(from, to, -0.5)).toEqual({ lat: 5, lng: -1 })
    expect(stepToward(from, to, 1.5)).toEqual({ lat: 6, lng: 1 })
  })
})
