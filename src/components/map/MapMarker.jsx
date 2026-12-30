import { memo, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { stepToward } from '../../utils/geo'
import { useMap } from './mapContext'

const TWEEN_MS = 900
const ease = (t) => 1 - (1 - t) ** 3

function reducedMotion() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

/**
 * A DOM marker on the MapLibre map. Children are ordinary React elements
 * (the person figure, tag, ring…). When `latitude`/`longitude` change the
 * marker glides to the new spot (~1 s), unless the person asked for reduced
 * motion. `anchor` is which point of the element sits on the coordinate.
 */
export default memo(function MapMarker({ latitude, longitude, anchor = 'bottom', className = '', draggable = false, onDragEnd, children }) {
  const ctx = useMap()
  const map = ctx?.map ?? null
  const maplibre = ctx?.maplibre ?? null
  const [el, setEl] = useState(null)
  const markerRef = useRef(null)
  const animRef = useRef(0)
  const posRef = useRef({ lat: latitude, lng: longitude })
  const dragRef = useRef(onDragEnd)
  dragRef.current = onDragEnd

  useEffect(() => {
    if (!map || !maplibre) return undefined
    const element = document.createElement('div')
    const marker = new maplibre.Marker({ element, anchor, draggable })
      .setLngLat([posRef.current.lng, posRef.current.lat])
      .addTo(map)
    marker.on('dragend', () => {
      const ll = marker.getLngLat()
      posRef.current = { lat: ll.lat, lng: ll.lng }
      dragRef.current?.(ll.lat, ll.lng)
    })
    markerRef.current = marker
    setEl(element)
    return () => {
      cancelAnimationFrame(animRef.current)
      markerRef.current = null
      setEl(null)
      marker.remove()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, maplibre, anchor, draggable])

  // Glide to a new position instead of jumping.
  useEffect(() => {
    const marker = markerRef.current
    if (!marker) return undefined
    cancelAnimationFrame(animRef.current)
    const from = { ...posRef.current }
    const to = { lat: latitude, lng: longitude }
    const still = from.lat === to.lat && from.lng === to.lng
    if (still || reducedMotion()) {
      posRef.current = to
      marker.setLngLat([to.lng, to.lat])
      return undefined
    }
    const start = performance.now()
    const step = (now) => {
      const t = Math.min(1, (now - start) / TWEEN_MS)
      const p = stepToward(from, to, ease(t))
      posRef.current = p
      marker.setLngLat([p.lng, p.lat])
      if (t < 1) animRef.current = requestAnimationFrame(step)
    }
    animRef.current = requestAnimationFrame(step)
    return () => cancelAnimationFrame(animRef.current)
  }, [latitude, longitude, el])

  useEffect(() => {
    if (el && className) el.className = className
  }, [el, className])

  return el ? createPortal(children, el) : null
})
