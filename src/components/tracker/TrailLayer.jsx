import { useEffect, useMemo, useRef } from 'react'
import { trailGeoJson } from '../../services/trailService'
import MapMarker from '../map/MapMarker'
import { useMap } from '../map/mapContext'

/**
 * One person's day drawn on the map: the route as a line that darkens with
 * time (so direction is readable), dashed grey strokes over silences, start
 * and end dots, badges where they stopped for 10+ minutes, and the playback
 * ghost. Renders nothing until a trail is chosen.
 */

const fcEmpty = { type: 'FeatureCollection', features: [] }
const NO_POINTS = []

/** Mix a #rrggbb colour towards white (amt > 0) or black (amt < 0). */
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16)
  const target = amt > 0 ? 255 : 0
  const t = Math.abs(amt)
  const ch = (v) => Math.round(v + (target - v) * t).toString(16).padStart(2, '0')
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`
}

export default function TrailLayer({ trail, color, ghost }) {
  const ctx = useMap()
  const map = ctx?.loaded ? ctx.map : null
  const points = trail?.points ?? NO_POINTS
  const shapes = useMemo(() => (points.length ? trailGeoJson(points) : null), [points])
  const fittedRef = useRef('')

  useEffect(() => {
    if (!map) return undefined
    map.addSource('lt-trail', { type: 'geojson', data: fcEmpty, lineMetrics: true })
    map.addSource('lt-trail-gaps', { type: 'geojson', data: fcEmpty })
    map.addLayer({
      id: 'lt-trail-casing',
      type: 'line',
      source: 'lt-trail',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': 7, 'line-opacity': 0.9 },
    })
    map.addLayer({
      id: 'lt-trail-line',
      type: 'line',
      source: 'lt-trail',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-width': 4 },
    })
    map.addLayer({
      id: 'lt-trail-gap-lines',
      type: 'line',
      source: 'lt-trail-gaps',
      paint: { 'line-color': '#64748b', 'line-width': 2.5, 'line-dasharray': [1.2, 1.6] },
    })
    return () => {
      for (const id of ['lt-trail-gap-lines', 'lt-trail-line', 'lt-trail-casing']) {
        if (map.getLayer(id)) map.removeLayer(id)
      }
      for (const id of ['lt-trail', 'lt-trail-gaps']) {
        if (map.getSource(id)) map.removeSource(id)
      }
    }
  }, [map])

  useEffect(() => {
    if (!map) return
    map.getSource('lt-trail')?.setData(shapes?.line ?? fcEmpty)
    map.getSource('lt-trail-gaps')?.setData(shapes?.gaps ?? fcEmpty)
  }, [map, shapes])

  // The line darkens from start to end, in the person's category colour.
  useEffect(() => {
    if (!map || !map.getLayer('lt-trail-line')) return
    map.setPaintProperty('lt-trail-line', 'line-gradient', [
      'interpolate', ['linear'], ['line-progress'],
      0, shade(color, 0.55),
      1, shade(color, -0.25),
    ])
  }, [map, color, shapes])

  // Bring the whole day into view when a trail opens (once per trail).
  useEffect(() => {
    if (!map || !points.length) return
    const key = `${trail.staffId}|${trail.date}`
    if (fittedRef.current === key) return
    fittedRef.current = key
    const lngs = points.map((p) => p.longitude)
    const lats = points.map((p) => p.latitude)
    const minLng = Math.min(...lngs)
    const maxLng = Math.max(...lngs)
    const minLat = Math.min(...lats)
    const maxLat = Math.max(...lats)
    if (minLng === maxLng && minLat === maxLat) {
      map.easeTo({ center: [minLng, minLat], zoom: 16, duration: 900 })
      return
    }
    const canvas = map.getCanvas?.()
    const minSide = Math.min(canvas?.clientWidth || 400, canvas?.clientHeight || 400)
    const padding = Math.max(16, Math.min(120, Math.floor(minSide * 0.22)))
    map.fitBounds(
      [[minLng, minLat], [maxLng, maxLat]],
      { padding, maxZoom: 16, duration: 900 },
    )
  }, [map, points, trail])

  if (!points.length) return null
  const first = points[0]
  const last = points[points.length - 1]
  const over = trail.status !== 'live'
  return (
    <>
      <MapMarker latitude={first.latitude} longitude={first.longitude} anchor="center">
        <span className="lt-trail-dot is-start" title="Start of the day" aria-label="Start of the day" />
      </MapMarker>
      {(over || last !== first) && (
        <MapMarker latitude={last.latitude} longitude={last.longitude} anchor="center">
          <span className={`lt-trail-dot is-end${over ? '' : ' is-live'}`} title={over ? 'Last point' : 'Latest point'} aria-label={over ? 'Last point of the day' : 'Latest point'} />
        </MapMarker>
      )}
      {(trail.stops ?? []).map((s) => (
        <MapMarker key={`${s.fromAt}`} latitude={s.latitude} longitude={s.longitude} anchor="bottom">
          <span className="lt-stop-badge" title={`Stayed here ${s.minutes} min`}>{s.minutes} min</span>
        </MapMarker>
      ))}
      {ghost && (
        <MapMarker latitude={ghost.latitude} longitude={ghost.longitude} anchor="center">
          <span className="lt-ghost" style={{ borderColor: color }} aria-hidden="true" />
        </MapMarker>
      )}
    </>
  )
}
