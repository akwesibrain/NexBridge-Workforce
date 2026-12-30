import { useEffect, useMemo, useRef } from 'react'
import { fleetTrailsGeoJson } from '../../services/trailService'
import { useMap } from '../map/mapContext'

const EMPTY_FC = { type: 'FeatureCollection', features: [] }

/**
 * Draws simultaneous live movement paths & route waypoints on the MapLibre street map
 * for Supervisors (green), Sales Reps (red), and Merchandisers (charcoal).
 * Excludes any employee whose full interactive replay is already open in `TrailLayer`.
 */
export default function FleetMovementLayer({
  trails,
  showCategories,
  selectedId = null,
  excludeStaffId = null,
  visible = true,
  onSelectStaff,
}) {
  const ctx = useMap()
  const map = ctx?.loaded ? ctx.map : null
  const selectRef = useRef(onSelectStaff)
  useEffect(() => {
    selectRef.current = onSelectStaff
  }, [onSelectStaff])

  const shapes = useMemo(
    () => (visible ? fleetTrailsGeoJson(trails, showCategories, { selectedId, excludeStaffId }) : null),
    [visible, trails, showCategories, selectedId, excludeStaffId],
  )

  useEffect(() => {
    if (!map) return undefined
    map.addSource('lt-fleet-lines', { type: 'geojson', data: EMPTY_FC })
    map.addSource('lt-fleet-waypoints', { type: 'geojson', data: EMPTY_FC })

    map.addLayer({
      id: 'lt-fleet-casing',
      type: 'line',
      source: 'lt-fleet-lines',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': '#ffffff',
        'line-width': ['case', ['==', ['get', 'selected'], true], 7.5, 5.5],
        'line-opacity': 0.9,
      },
    })
    map.addLayer({
      id: 'lt-fleet-line',
      type: 'line',
      source: 'lt-fleet-lines',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['case', ['==', ['get', 'selected'], true], 4.5, 3],
        'line-opacity': ['case', ['==', ['get', 'moving'], true], 0.92, 0.68],
      },
    })
    map.addLayer({
      id: 'lt-fleet-dots',
      type: 'circle',
      source: 'lt-fleet-waypoints',
      paint: {
        'circle-color': ['case', ['==', ['get', 'kind'], 'start'], '#ffffff', ['get', 'color']],
        'circle-radius': ['case', ['==', ['get', 'kind'], 'start'], 4.5, 3],
        'circle-stroke-width': ['case', ['==', ['get', 'kind'], 'start'], 2.5, 1.5],
        'circle-stroke-color': ['case', ['==', ['get', 'kind'], 'start'], ['get', 'color'], '#ffffff'],
      },
    })

    const onLineClick = (e) => {
      const staffId = e.features?.[0]?.properties?.staffId
      if (staffId) selectRef.current?.(staffId)
    }
    const pointer = () => { map.getCanvas().style.cursor = 'pointer' }
    const unpointer = () => { map.getCanvas().style.cursor = '' }

    map.on('click', 'lt-fleet-line', onLineClick)
    map.on('mouseenter', 'lt-fleet-line', pointer)
    map.on('mouseleave', 'lt-fleet-line', unpointer)

    return () => {
      map.off('click', 'lt-fleet-line', onLineClick)
      map.off('mouseenter', 'lt-fleet-line', pointer)
      map.off('mouseleave', 'lt-fleet-line', unpointer)
      for (const id of ['lt-fleet-dots', 'lt-fleet-line', 'lt-fleet-casing']) {
        if (map.getLayer(id)) map.removeLayer(id)
      }
      for (const id of ['lt-fleet-waypoints', 'lt-fleet-lines']) {
        if (map.getSource(id)) map.removeSource(id)
      }
    }
  }, [map])

  useEffect(() => {
    if (!map) return
    map.getSource('lt-fleet-lines')?.setData(shapes?.lines ?? EMPTY_FC)
    map.getSource('lt-fleet-waypoints')?.setData(shapes?.waypoints ?? EMPTY_FC)
  }, [map, shapes])

  return null
}
