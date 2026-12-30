import { useEffect, useRef, useState } from 'react'
import { MAP_STYLE_URL, MapCtx, loadMapStyle, resolveMapLibre, useMap } from './mapContext'

// oxlint-disable-next-line react/only-export-components
export { MAP_STYLE_URL, useMap }

/**
 * The shared MapLibre map. The library is loaded on demand (a separate
 * bundle chunk, and nothing runs during server-side test renders).
 *
 * The map is uncontrolled: `center`/`zoom`/`pitch`/`bearing` are the starting
 * camera only. Move it afterwards through the instance `onReady` hands over
 * (map.easeTo, map.flyTo…). Children render once the map exists and can reach
 * it with useMap().
 */

export default function MapView({
  center,
  zoom = 7,
  pitch = 0,
  bearing = 0,
  minZoom = 5,
  maxZoom = 19,
  maxBounds,
  styleUrl = MAP_STYLE_URL,
  onReady,
  children,
  label = 'Map',
}) {
  const boxRef = useRef(null)
  const mapRef = useRef(null)
  const [ctx, setCtx] = useState(null)
  const [failed, setFailed] = useState(false)
  const readyRef = useRef(onReady)
  readyRef.current = onReady

  useEffect(() => {
    let gone = false
    let map
    const run = async () => {
      try {
        const [mod, workerMod, resolvedStyle] = await Promise.all([
          import('maplibre-gl'),
          import('maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'),
          loadMapStyle(styleUrl),
          import('maplibre-gl/dist/maplibre-gl.css'),
        ])
        const maplibre = resolveMapLibre(mod)
        if (typeof workerMod?.default === 'string') {
          maplibre.setWorkerUrl?.(workerMod.default)
        }
        if (gone || !boxRef.current) return
        map = new maplibre.Map({
          container: boxRef.current,
          style: resolvedStyle,
          center: [center.lng, center.lat],
          zoom,
          pitch,
          bearing,
          minZoom,
          maxZoom,
          maxBounds,
          attributionControl: { compact: true },
        })
        mapRef.current = map
        map.on('load', () => {
          if (gone) return
          setFailed(false)
          setCtx({ map, maplibre, loaded: true })
          readyRef.current?.(map)
        })
        // A style that cannot load (offline, blocked) leaves a blank canvas; the
        // page must keep working, so say so and carry on — markers still place.
        map.on('error', () => {
          if (!gone && !map.isStyleLoaded() && !map.loaded()) setFailed(true)
        })
        setCtx({ map, maplibre, loaded: false })
      } catch (error) {
        console.error('Map failed to initialise', error)
        if (!gone) setFailed(true)
      }
    }
    void run()
    return () => {
      gone = true
      mapRef.current = null
      setCtx(null)
      map?.remove()
    }
    // The camera props are the starting view only; changing them later never rebuilds the map.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [styleUrl])

  return (
    <div ref={boxRef} className="map-view" role="application" aria-label={label}>
      {failed && (
        <p className="map-view-failed" role="status">
          The map imagery could not be loaded. Check the internet connection — positions still update.
        </p>
      )}
      {ctx ? <MapCtx.Provider value={ctx}>{children}</MapCtx.Provider> : null}
    </div>
  )
}
