import { useEffect } from 'react'
import { circlePolygon } from '../../utils/geo'
import { useMap } from '../map/mapContext'

/**
 * Map layers under the people markers: the company's shops (blue dots that
 * cluster when zoomed out) and GPS accuracy circles. Accuracy shows for the
 * selected person at any zoom, and for everyone from street zoom (14).
 */

const SHOP_COLOR = '#1864cc'
const FONT = ['Noto Sans Regular']
const ACCURACY_ZOOM = 14

const fc = (features) => ({ type: 'FeatureCollection', features })

function shopFeatures(shops) {
  return fc(shops
    .filter((s) => s.latitude != null && s.longitude != null)
    .map((s) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [s.longitude, s.latitude] },
      properties: { name: s.shopName },
    })))
}

function accuracyFeatures(people, selectedId) {
  return fc(people
    .filter((p) => p.position?.accuracy != null)
    .map((p) => circlePolygon(p.position.latitude, p.position.longitude, p.position.accuracy, 32, {
      selected: p.employeeId === selectedId,
    })))
}

export default function TrackerLayers({ shops, people, selectedId }) {
  const ctx = useMap()
  const map = ctx?.loaded ? ctx.map : null
  const maplibre = ctx?.maplibre ?? null

  useEffect(() => {
    if (!map || !maplibre) return undefined
    map.addSource('lt-accuracy', { type: 'geojson', data: fc([]) })
    map.addSource('lt-shops', { type: 'geojson', data: fc([]), cluster: true, clusterRadius: 40 })
    map.addLayer({
      id: 'lt-accuracy-all',
      type: 'fill',
      source: 'lt-accuracy',
      minzoom: ACCURACY_ZOOM,
      paint: { 'fill-color': SHOP_COLOR, 'fill-opacity': 0.12 },
    })
    map.addLayer({
      id: 'lt-accuracy-selected',
      type: 'fill',
      source: 'lt-accuracy',
      filter: ['==', ['get', 'selected'], true],
      paint: { 'fill-color': SHOP_COLOR, 'fill-opacity': 0.16 },
    })
    map.addLayer({
      id: 'lt-shop-clusters',
      type: 'circle',
      source: 'lt-shops',
      filter: ['has', 'point_count'],
      paint: {
        'circle-color': SHOP_COLOR,
        'circle-opacity': 0.85,
        'circle-radius': ['step', ['get', 'point_count'], 12, 10, 16, 25, 20],
        'circle-stroke-width': 2,
        'circle-stroke-color': '#ffffff',
      },
    })
    map.addLayer({
      id: 'lt-shop-cluster-count',
      type: 'symbol',
      source: 'lt-shops',
      filter: ['has', 'point_count'],
      layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': FONT, 'text-size': 12 },
      paint: { 'text-color': '#ffffff' },
    })
    map.addLayer({
      id: 'lt-shop-dots',
      type: 'circle',
      source: 'lt-shops',
      filter: ['!', ['has', 'point_count']],
      paint: {
        'circle-color': SHOP_COLOR,
        'circle-radius': 6,
        'circle-stroke-width': 2,
        'circle-stroke-color': '#ffffff',
      },
    })
    map.addLayer({
      id: 'lt-shop-names',
      type: 'symbol',
      source: 'lt-shops',
      filter: ['!', ['has', 'point_count']],
      minzoom: 12.5,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': FONT,
        'text-size': 12,
        'text-offset': [0, 1.1],
        'text-anchor': 'top',
        'text-optional': true,
      },
      paint: { 'text-color': '#0b3d91', 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 },
    })

    const onClusterClick = async (e) => {
      const feature = e.features?.[0]
      if (!feature) return
      const zoom = await map.getSource('lt-shops').getClusterExpansionZoom(feature.properties.cluster_id)
      map.easeTo({ center: feature.geometry.coordinates, zoom: zoom + 0.5, duration: 600 })
    }
    const onShopClick = (e) => {
      const feature = e.features?.[0]
      if (!feature) return
      new maplibre.Popup({ closeButton: false, offset: 10 })
        .setLngLat(feature.geometry.coordinates)
        .setText(feature.properties.name)
        .addTo(map)
    }
    const pointer = () => { map.getCanvas().style.cursor = 'pointer' }
    const unpointer = () => { map.getCanvas().style.cursor = '' }
    map.on('click', 'lt-shop-clusters', onClusterClick)
    map.on('click', 'lt-shop-dots', onShopClick)
    for (const layer of ['lt-shop-clusters', 'lt-shop-dots']) {
      map.on('mouseenter', layer, pointer)
      map.on('mouseleave', layer, unpointer)
    }

    return () => {
      map.off('click', 'lt-shop-clusters', onClusterClick)
      map.off('click', 'lt-shop-dots', onShopClick)
      for (const layer of ['lt-shop-clusters', 'lt-shop-dots']) {
        map.off('mouseenter', layer, pointer)
        map.off('mouseleave', layer, unpointer)
      }
      for (const id of ['lt-shop-names', 'lt-shop-dots', 'lt-shop-cluster-count', 'lt-shop-clusters', 'lt-accuracy-selected', 'lt-accuracy-all']) {
        if (map.getLayer(id)) map.removeLayer(id)
      }
      for (const id of ['lt-shops', 'lt-accuracy']) {
        if (map.getSource(id)) map.removeSource(id)
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, maplibre])

  useEffect(() => {
    map?.getSource('lt-shops')?.setData(shopFeatures(shops))
  }, [map, shops])

  useEffect(() => {
    map?.getSource('lt-accuracy')?.setData(accuracyFeatures(people, selectedId))
  }, [map, people, selectedId])

  return null
}
