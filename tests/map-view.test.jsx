import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import MapView from '../src/components/map/MapView'
import { guardNullNumericComparisons, resolveMapLibre, sanitizeMapStyle } from '../src/components/map/mapContext'

describe('MapView & MapLibre v6 ESM module resolution', () => {
  it('resolves Map, Marker, and Popup from the real maplibre-gl v6 named-export ESM package', async () => {
    const rawModule = await import('maplibre-gl')
    expect('default' in rawModule).toBe(false)

    const maplibre = resolveMapLibre(rawModule)
    expect(typeof maplibre.Map).toBe('function')
    expect(typeof maplibre.Marker).toBe('function')
    expect(typeof maplibre.Popup).toBe('function')
  })

  it('supports default-wrapped CJS or test-stub modules as well', () => {
    const fakeLib = { Map: function FakeMap() {}, Marker: function FakeMarker() {} }
    expect(resolveMapLibre({ default: fakeLib })).toBe(fakeLib)
  })

  it('guards nullable numeric property comparisons in OpenFreeMap layer filters', () => {
    const style = sanitizeMapStyle({
      version: 8,
      layers: [
        {
          id: 'highway-shield-us-interstate',
          type: 'symbol',
          filter: ['all', ['<=', ['get', 'ref_length'], 6], ['==', ['get', 'network'], 'us-interstate']],
        },
      ],
    })
    expect(style.layers[0].filter[1]).toEqual([
      'all',
      ['==', ['typeof', ['get', 'ref_length']], 'number'],
      ['<=', ['to-number', ['get', 'ref_length']], 6],
    ])
    expect(guardNullNumericComparisons(['>=', 10, ['get', 'rank']])).toEqual([
      'all',
      ['==', ['typeof', ['get', 'rank']], 'number'],
      ['>=', 10, ['to-number', ['get', 'rank']]],
    ])
  })

  it('renders container markup cleanly without running browser WebGL during server render', () => {
    const html = renderToStaticMarkup(
      <MapView center={{ lat: 5.6037, lng: -0.187 }} zoom={12} label="Ghana live map" />,
    )
    expect(html).toContain('class="map-view"')
    expect(html).toContain('aria-label="Ghana live map"')
  })
})
