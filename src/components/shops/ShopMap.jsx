import { useCallback, useEffect, useRef } from 'react'
import MapMarker from '../map/MapMarker'
import MapView from '../map/MapView'
import { useMap } from '../map/mapContext'

const GHANA = { lat: 7.95, lng: -1.03 }
const round6 = (v) => Math.round(v * 1e6) / 1e6

/** Clicks on the map place the pin (when the caller allows picking). */
function ClickToPlace({ onPick }) {
  const ctx = useMap()
  const map = ctx?.map ?? null
  useEffect(() => {
    if (!map || !onPick) return undefined
    const onClick = (e) => onPick(round6(e.lngLat.lat), round6(e.lngLat.lng))
    map.on('click', onClick)
    const canvas = map.getCanvas()
    if (canvas) canvas.style.cursor = 'crosshair'
    return () => {
      map.off('click', onClick)
      const currentCanvas = map.getCanvas?.()
      if (currentCanvas) currentCanvas.style.cursor = ''
    }
  }, [map, onPick])
  return null
}

/**
 * Small street map for one shop (MapLibre, OpenFreeMap tiles). HR clicks the
 * map or drags the pin to place it; the nudge buttons move it a few metres
 * for keyboard use.
 */
export default function ShopMap({ latitude, longitude, onPick, height = 280, label = 'Shop location' }) {
  const hasPin = latitude != null && longitude != null
  const mapRef = useRef(null)

  // Follow the pin when it changes from outside (e.g. a search result).
  const pinKey = hasPin ? `${latitude},${longitude}` : ''
  useEffect(() => {
    const map = mapRef.current
    if (!map || !pinKey) return
    const [lat, lng] = pinKey.split(',').map(Number)
    map.easeTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 16), duration: 500 })
  }, [pinKey])

  const nudge = (dx, dy) => {
    const map = mapRef.current
    if (!map || !hasPin || !onPick) return
    const px = map.project([longitude, latitude])
    const ll = map.unproject([px.x + dx, px.y + dy])
    onPick(round6(ll.lat), round6(ll.lng))
  }
  const onReady = useCallback((map) => { mapRef.current = map }, [])

  return (
    <div className="smap">
      <div className="smap-view" style={{ height }}>
        <MapView
          center={hasPin ? { lat: latitude, lng: longitude } : GHANA}
          zoom={hasPin ? 16.5 : 6}
          minZoom={5}
          maxZoom={19}
          onReady={onReady}
          label={hasPin ? `${label}: ${latitude.toFixed(5)}, ${longitude.toFixed(5)}` : `${label}: not set`}
        >
          {onPick && <ClickToPlace onPick={onPick} />}
          {hasPin && (
            <MapMarker latitude={latitude} longitude={longitude} anchor="bottom" draggable={Boolean(onPick)} onDragEnd={onPick}>
              <span className="smap-pin" aria-hidden="true">
                <svg width="28" height="36" viewBox="0 0 24 32"><path d="M12 0C5.4 0 0 5.2 0 11.7 0 20.3 12 32 12 32s12-11.7 12-20.3C24 5.2 18.6 0 12 0z" fill="currentColor" /><circle cx="12" cy="11.5" r="4.5" fill="#fff" /></svg>
              </span>
            </MapMarker>
          )}
        </MapView>
      </div>
      <div className="smap-controls">
        <button type="button" className="sm-actions-btn" onClick={() => mapRef.current?.zoomIn()} aria-label="Zoom in">+</button>
        <button type="button" className="sm-actions-btn" onClick={() => mapRef.current?.zoomOut()} aria-label="Zoom out">−</button>
        {onPick && hasPin && (
          <span className="smap-nudge" role="group" aria-label="Move pin">
            <button type="button" className="sm-actions-btn" onClick={() => nudge(0, -6)} aria-label="Move pin north">↑</button>
            <button type="button" className="sm-actions-btn" onClick={() => nudge(0, 6)} aria-label="Move pin south">↓</button>
            <button type="button" className="sm-actions-btn" onClick={() => nudge(-6, 0)} aria-label="Move pin west">←</button>
            <button type="button" className="sm-actions-btn" onClick={() => nudge(6, 0)} aria-label="Move pin east">→</button>
          </span>
        )}
        {onPick && <span className="smap-hint">Click the map to place the pin{hasPin ? ', or drag it' : ''}.</span>}
      </div>
    </div>
  )
}
