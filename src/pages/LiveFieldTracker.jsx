import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import MapMarker from '../components/map/MapMarker'
import MapView from '../components/map/MapView'
import FleetMovementLayer from '../components/tracker/FleetMovementLayer'
import TrackerLayers from '../components/tracker/TrackerLayers'
import TrackingDailyReport from '../components/tracker/TrackingDailyReport'
import TrailLayer from '../components/tracker/TrailLayer'
import TrailPanel from '../components/tracker/TrailPanel'
import { useFleetTrails } from '../components/tracker/useFleetTrails'
import { useTrail } from '../components/tracker/useTrail'
import { refresh, useCacheVersion } from '../services/backend/cache'
import { locationServiceStatus, searchMapPlace } from '../services/geocodingService'
import { POSITION_SOURCE, TRACKER_GROUPS, getLiveTracker } from '../services/liveTrackerService'
import { listShops } from '../services/shopsService'
import { positionAtTime } from '../services/trailService'
import { accraTodayKey, formatAccraTime } from '../utils/accraTime'
import { formatDistance, nearestShop } from '../utils/distance'

// Field staff's phones send live locations, so refresh often.
const REFRESH_SECONDS = 15
const STALE_MINUTES = 60
const BADGE = { supervisor: 'S', 'sales-rep': 'R', merchandiser: 'M' }
const ringColor = (category) => TRACKER_GROUPS[category].color
// Whole of Ghana in view, gently tilted; street level (markets, shops) from ~15.
const HOME = { center: { lat: 7.95, lng: -1.03 }, zoom: 6.1, pitch: 48, bearing: -10 }
const MAX_PITCH = 60
const SHOP_Z = 17.5 // Where selecting a person takes you: individual shops and buildings.
const GHANA_BOUNDS = [[-3.8, 4.2], [1.7, 11.6]]
const PLACES = [
  { name: 'Accra', lat: 5.6037, lng: -0.187, z: 12.5 },
  { name: 'Kumasi', lat: 6.6885, lng: -1.6244, z: 12.5 },
  { name: 'Takoradi', lat: 4.9339, lng: -1.7137, z: 12.5 },
  { name: 'Tamale', lat: 9.4008, lng: -0.8393, z: 12.5 },
]
// Below this zoom, groups of people collapse into one numbered chip.
const CLUSTER_BELOW_Z = 12
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const initials = (name) => name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase()

function prefersReducedMotion() {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
}

function minutesAgo(iso, now) {
  if (!iso) return null
  return Math.max(0, Math.round((now - Date.parse(iso)) / 60000))
}

const lastSeen = (p, now) => minutesAgo(p.position?.at ?? p.lastEventAt, now)

function agoText(m) {
  if (m == null) return 'not seen today'
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  return `${Math.floor(m / 60)} h ${m % 60} min ago`
}

function movementBadgeText(m, nearShopName = null) {
  if (!m || m.pointCount === 0) return null
  if (m.moving) {
    const dir = m.compass ? ` ${m.compass}` : ''
    const spd = m.speedKmh ? ` · ${m.speedKmh} km/h` : ''
    return `Moving${dir}${spd}`
  }
  if (m.motionState === 'stationary') {
    return nearShopName ? `At ${nearShopName}` : 'Stationary'
  }
  if (m.distanceKm > 0) return `${m.distanceKm} km today`
  return `${m.pointCount} GPS pts`
}

/** Mix a #rrggbb colour towards white (amt > 0) or black (amt < 0). */
function shade(hex, amt) {
  const n = parseInt(hex.slice(1), 16)
  const target = amt > 0 ? 255 : 0
  const t = Math.abs(amt)
  const ch = (v) => Math.round(v + (target - v) * t).toString(16).padStart(2, '0')
  return `#${ch((n >> 16) & 255)}${ch((n >> 8) & 255)}${ch(n & 255)}`
}

// Standing human silhouette (arms at the sides, legs apart), viewBox 40 × 72.
const BODY_PATH =
  'M17.6 13C17.8 15.6 17 16.2 15 16.8C11.4 17.6 9.8 18.6 9.4 22.5L8.4 33C8.2 37 8 40 8.4 42.6' +
  'C8.7 44.4 10.6 44.4 10.8 42.6L11.6 33.5L12.4 27C12.8 30 13.2 33 13.1 38C13 44 13.6 52 14.4 60' +
  'L14.6 66C13.6 67.4 13.8 68.8 16 68.8C17.6 68.8 18.4 68.2 18.3 66.2L18.9 52C19.1 46 19.4 43.5 20 43.5' +
  'C20.6 43.5 20.9 46 21.1 52L21.7 66.2C21.6 68.2 22.4 68.8 24 68.8C26.2 68.8 26.4 67.4 25.4 66' +
  'L25.6 60C26.4 52 27 44 26.9 38C26.8 33 26.8 30 27.6 27L28.4 33.5L29.2 42.6C29.4 44.4 31.3 44.4 31.6 42.6' +
  'C32 40 31.8 37 31.6 33L30.6 22.5C30.2 18.6 28.6 17.6 25 16.8C23 16.2 22.2 15.6 22.4 13Z'

/**
 * A 3D-shaded human figure in the category colour, with a letter badge
 * (S / R / M) so colour is never the only cue: Supervisors green, Sales Reps
 * red, Merchandisers black.
 */
export const PersonFigure = memo(function PersonFigure({ category, size = 52 }) {
  const g = TRACKER_GROUPS[category]
  const id = useId().replace(/:/g, '')
  const dark = category === 'merchandiser'
  const hi = shade(g.color, dark ? 0.42 : 0.45)
  const lo = shade(g.color, -0.5)
  return (
    <svg width={size * (40 / 72)} height={size} viewBox="0 0 40 72" aria-hidden="true" className={`lt-person lt-person-${category}`}>
      <defs>
        <linearGradient id={`${id}b`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor={lo} />
          <stop offset="0.3" stopColor={hi} />
          <stop offset="0.55" stopColor={g.color} />
          <stop offset="1" stopColor={lo} />
        </linearGradient>
        <linearGradient id={`${id}d`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#000" stopOpacity="0" />
          <stop offset="0.55" stopColor="#000" stopOpacity="0" />
          <stop offset="1" stopColor="#000" stopOpacity="0.32" />
        </linearGradient>
        <radialGradient id={`${id}h`} cx="0.36" cy="0.32" r="0.75">
          <stop offset="0" stopColor={shade(g.color, 0.62)} />
          <stop offset="0.45" stopColor={g.color} />
          <stop offset="1" stopColor={lo} />
        </radialGradient>
        <radialGradient id={`${id}s`} cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#000" stopOpacity="0.55" />
          <stop offset="1" stopColor="#000" stopOpacity="0" />
        </radialGradient>
      </defs>
      <ellipse cx="20" cy="69.4" rx="12" ry="2.6" fill={`url(#${id}s)`} />
      <path d={BODY_PATH} fill={`url(#${id}b)`} stroke="#fff" strokeWidth="1.3" strokeLinejoin="round" />
      <path d={BODY_PATH} fill={`url(#${id}d)`} />
      <ellipse cx="20" cy="8" rx="5.2" ry="6.2" fill={`url(#${id}h)`} stroke="#fff" strokeWidth="1.3" />
      <ellipse cx="18.2" cy="5.6" rx="1.6" ry="1.1" fill="#fff" opacity="0.45" />
      <circle cx="20" cy="31" r="5" fill="#fff" />
      <text x="20" y="33.6" textAnchor="middle" className="lt-person-badge" fill={g.color}>{BADGE[category]}</text>
    </svg>
  )
})

/** Small legend version of the figure. */
export function LegendKey({ category }) {
  return <PersonFigure category={category} size={30} />
}

/** Live movement board showing Supervisors, Sales Reps, and Merchandisers moving or stationed today. */
const LiveMovementBoard = memo(function LiveMovementBoard({
  people,
  trails,
  followingId,
  today,
  onPick,
  onFollow,
  onViewTrail,
}) {
  const [roleFilter, setRoleFilter] = useState('')

  const items = useMemo(() => {
    return people
      .filter((p) => !roleFilter || p.category === roleFilter)
      .map((p) => {
        const m = trails[p.employeeId] ?? null
        const near = p.position ? nearestShop(p.position, p.shops ?? []) : null
        const atShop = near && near.distance <= 120 ? near.shop.shopName : null
        return { p, m, near, atShop }
      })
      .filter(({ p, m }) => Boolean(p.position) || (m && m.pointCount > 0))
      .sort((a, b) => {
        const aMov = a.m?.moving ? 2 : a.p.onDuty ? 1 : 0
        const bMov = b.m?.moving ? 2 : b.p.onDuty ? 1 : 0
        if (bMov !== aMov) return bMov - aMov
        return (b.m?.distanceM ?? 0) - (a.m?.distanceM ?? 0)
      })
  }, [people, trails, roleFilter])

  const summary = useMemo(() => {
    let movingNow = 0
    let atLocation = 0
    let activeRoutes = 0
    let totalDistanceM = 0
    people.forEach((p) => {
      if (roleFilter && p.category !== roleFilter) return
      const m = trails[p.employeeId]
      if (m?.moving) movingNow += 1
      else if (p.onDuty && p.position) atLocation += 1
      if (m && m.pointCount >= 2) activeRoutes += 1
      totalDistanceM += m?.distanceM ?? 0
    })
    return {
      movingNow,
      atLocation,
      activeRoutes,
      totalKm: Math.round(totalDistanceM / 100) / 10,
    }
  }, [people, trails, roleFilter])

  return (
    <section className="sm-panel lt-movement-board" aria-labelledby="lt-movement-title">
      <div className="sm-panel-head lt-report-head">
        <div>
          <h3 id="lt-movement-title">Live Movement — Supervisors, Sales Reps &amp; Merchandisers</h3>
          <span className="sm-muted">
            Real-time street movement, direction, distance covered, and shop stops on screen
          </span>
        </div>
        <div className="lt-report-controls" role="group" aria-label="Filter live movement by role">
          <button
            type="button"
            className={`btn ${roleFilter === '' ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setRoleFilter('')}
          >
            All roles
          </button>
          {Object.entries(TRACKER_GROUPS).map(([id, g]) => (
            <button
              key={id}
              type="button"
              className={`btn ${roleFilter === id ? 'btn-primary' : 'btn-secondary'}`}
              onClick={() => setRoleFilter(id)}
            >
              {g.label}
            </button>
          ))}
        </div>
      </div>

      <div className="sm-stats lt-report-stats">
        <div className="sm-stat">
          <span className="sm-stat-label">Moving right now</span>
          <span className={`sm-stat-value${summary.movingNow > 0 ? ' sm-stat-ok' : ''}`}>{summary.movingNow}</span>
        </div>
        <div className="sm-stat">
          <span className="sm-stat-label">Stationed at shop / outlet</span>
          <span className="sm-stat-value sm-stat-accent">{summary.atLocation}</span>
        </div>
        <div className="sm-stat">
          <span className="sm-stat-label">Movement routes on map</span>
          <span className="sm-stat-value">{summary.activeRoutes}</span>
        </div>
        <div className="sm-stat">
          <span className="sm-stat-label">Total distance moved today</span>
          <span className="sm-stat-value">{summary.totalKm} km</span>
        </div>
      </div>

      {items.length === 0 ? (
        <p className="sm-empty">
          No live GPS movement recorded yet today{roleFilter ? ` for ${TRACKER_GROUPS[roleFilter]?.label}` : ''}. Once Supervisors, Sales Reps, or Merchandisers clock in or verify a branch location on their phone, their live movement appears here and on the map above.
        </p>
      ) : (
        <div className="lt-move-grid">
          {items.map(({ p, m, near, atShop }) => {
            const isFollowing = followingId === p.employeeId
            const badge = movementBadgeText(m, atShop)
            return (
              <article key={p.employeeId} className={`lt-move-card${m?.moving ? ' is-moving-now' : ''}${isFollowing ? ' is-following' : ''}`}>
                <div className="lt-move-card-top">
                  <LegendKey category={p.category} />
                  <div className="lt-move-who">
                    <strong>{p.fullName}</strong>
                    <span>{TRACKER_GROUPS[p.category].single} · <span className="sm-mono">{p.employeeId}</span></span>
                  </div>
                  <span className={`lt-move-pill${m?.moving ? ' is-moving' : p.onDuty ? ' is-stationed' : ' is-ended'}`}>
                    {m?.moving && m.headingDeg != null && (
                      <span className="lt-heading-arrow" style={{ transform: `rotate(${m.headingDeg}deg)` }} aria-hidden="true">↑</span>
                    )}
                    {badge ?? (p.onDuty ? 'On duty' : 'Shift ended')}
                  </span>
                </div>
                <div className="lt-move-metrics">
                  <span><strong>{m?.distanceKm ?? 0} km</strong> moved</span>
                  <span><strong>{m?.pointCount ?? (p.position ? 1 : 0)}</strong> fixes</span>
                  {p.visitsToday != null && <span><strong>{p.visitsToday}</strong> visits</span>}
                  {near && <span>Near <strong>{near.shop.shopName}</strong> ({formatDistance(near.distance)})</span>}
                </div>
                <div className="lt-move-actions">
                  {p.position && (
                    <button type="button" className="sm-actions-btn" onClick={() => onPick(p)}>
                      Locate on map
                    </button>
                  )}
                  {p.position && p.onDuty && (
                    <button
                      type="button"
                      className="sm-actions-btn"
                      aria-pressed={isFollowing}
                      onClick={() => onFollow(isFollowing ? null : p)}
                    >
                      {isFollowing ? 'Following live ✓' : 'Follow live'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="sm-actions-btn"
                    onClick={() => onViewTrail({ staffId: p.employeeId, name: p.fullName, category: p.category, date: today })}
                  >
                    Replay route
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      )}
    </section>
  )
})

/** Table of field staff under the map. Memoised so map moves don't re-render it. */
const StaffTable = memo(function StaffTable({ companyName, visible, placedCount, trails, selected, today, nowMs, onPick, onViewTrail }) {
  return (
    <section className="sm-panel lt-table">
      <div className="sm-panel-head"><h3>Field staff today</h3><span className="sm-muted">{visible.length} shown · {placedCount} on the map</span></div>
      {visible.length === 0 ? (
        <p className="sm-empty">No Supervisors, Sales Representatives or Merchandisers for {companyName}.</p>
      ) : (
        <div className="sm-table-wrap">
          <table className="sm-table">
            <thead>
              <tr>
                <th scope="col">Employee</th>
                <th scope="col">Category</th>
                <th scope="col">Status</th>
                <th scope="col">Movement today</th>
                <th scope="col">Position</th>
                <th scope="col">Last seen</th>
                <th scope="col">Route</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((p) => {
                const m = trails[p.employeeId] ?? null
                const near = p.position ? nearestShop(p.position, p.shops ?? []) : null
                const atShop = near && near.distance <= 120 ? near.shop.shopName : null
                const moveLabel = movementBadgeText(m, atShop)
                return (
                  <tr key={p.employeeId} className={selected === p.employeeId ? 'is-selected' : ''}>
                    <td data-label="Employee">
                      {p.position ? (
                        <button type="button" className="hr-link" onClick={() => onPick(p)}>{p.fullName}</button>
                      ) : (
                        p.fullName
                      )}
                      <span className="at-sub"> · <span className="sm-mono">{p.employeeId}</span></span>
                    </td>
                    <td data-label="Category"><span className="lt-cat"><LegendKey category={p.category} /> {TRACKER_GROUPS[p.category].single}</span></td>
                    <td data-label="Status">{p.duty}</td>
                    <td data-label="Movement today">
                      {moveLabel ? (
                        <span>
                          <strong>{moveLabel}</strong>
                          {m?.distanceKm > 0 && !moveLabel.includes('km today') ? <span className="at-sub"> · {m.distanceKm} km</span> : null}
                        </span>
                      ) : (
                        <span className="at-none">No movement yet</span>
                      )}
                    </td>
                    <td data-label="Position">{p.position ? <>{POSITION_SOURCE[p.position.source]}{p.position.place && <span className="at-sub"> · {p.position.place}</span>}</> : <span className="at-none">No position yet</span>}</td>
                    <td data-label="Last seen">{agoText(lastSeen(p, nowMs))}{p.lastEvent && <span className="at-sub"> · {p.lastEvent}</span>}</td>
                    <td data-label="Route">
                      <button
                        type="button"
                        className="hr-link"
                        onClick={() => onViewTrail({ staffId: p.employeeId, name: p.fullName, category: p.category, date: today })}
                      >
                        {m?.pointCount ? `Watch route (${m.pointCount})` : 'View trail'}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
})

/**
 * Live Tracker: Supervisors, Sales Reps and Merchandisers as figures + live
 * movement trails on a street map of Ghana (MapLibre, OpenFreeMap tiles).
 * HR can see everyone moving in real time, follow any employee live, filter by
 * role, and replay full daily routes.
 */
export default function LiveFieldTracker({ company, user, focus = null, onClearFocus = null }) {
  const dataVersion = useCacheVersion()
  const reduced = prefersReducedMotion()
  const [tick, setTick] = useState(0)
  const [paused, setPaused] = useState(false)
  const [hidden, setHidden] = useState(false)
  const [autoSpin, setAutoSpin] = useState(false)
  const [tilted, setTilted] = useState(true)
  const [show, setShow] = useState({ supervisor: true, 'sales-rep': true, merchandiser: true })
  const [showTrails, setShowTrails] = useState(true)
  const [showCompletedRoutes, setShowCompletedRoutes] = useState(false)
  const [selected, setSelected] = useState(null)
  const [followingId, setFollowingId] = useState(null)
  const [full, setFull] = useState(false)
  const shellRef = useRef(null)
  const stageRef = useRef(null)
  const mapRef = useRef(null)
  const autoFittedCompanyRef = useRef('')
  const [search, setSearch] = useState({ q: '', status: 'idle', results: [], message: '' })
  const [coarse, setCoarse] = useState(true)
  // Trail replay: whose day is drawn on the map, and where playback stands.
  const [trailTarget, setTrailTarget] = useState(null)
  const [playback, setPlayback] = useState(null)
  const today = accraTodayKey()
  const trail = useTrail(company.id, trailTarget, hidden)
  const fleet = useFleetTrails(company.id, today, tick, hidden)
  const svc = locationServiceStatus()

  // Refresh every REFRESH_SECONDS, but not while paused or while the tab is hidden.
  useEffect(() => {
    const onVis = () => setHidden(document.visibilityState === 'hidden')
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  useEffect(() => {
    if (paused || hidden) return undefined
    const id = setInterval(() => {
      void refresh('tracking_latest', 'tracking_sessions', 'outlet_visits', 'branch_location_verifications', 'attendance_events')
      setTick((t) => t + 1)
    }, REFRESH_SECONDS * 1000)
    return () => clearInterval(id)
  }, [paused, hidden])

  useEffect(() => {
    if (!autoSpin || reduced || hidden) return undefined
    let frame = 0
    let last = performance.now()
    const step = (t) => {
      const dt = (t - last) / 1000
      last = t
      mapRef.current?.setBearing(mapRef.current.getBearing() + dt * 8)
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [autoSpin, reduced, hidden])

  // Full screen: the browser API when available, otherwise a fixed overlay.
  useEffect(() => {
    const onFs = () => setFull(Boolean(document.fullscreenElement))
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])
  const toggleFull = async () => {
    const el = shellRef.current
    if (document.fullscreenElement) { await document.exitFullscreen?.(); return }
    if (el?.requestFullscreen) {
      try { await el.requestFullscreen(); return } catch { /* fall back below */ }
    }
    setFull((f) => !f)
  }

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const rawData = useMemo(() => getLiveTracker(company.id), [company.id, tick, dataVersion])
  const nowMs = Date.parse(rawData.asOf)

  // Optionally place clocked-out staff at their last recorded trail point when HR toggles "Completed shifts"
  const data = useMemo(() => {
    if (!showCompletedRoutes) return rawData
    const enrichedPeople = rawData.people.map((p) => {
      if (p.position) return p
      const tr = fleet.trails[p.employeeId]
      const lastPt = tr?.points?.[tr.points.length - 1]
      if (!lastPt) return p
      return {
        ...p,
        position: {
          latitude: lastPt.latitude,
          longitude: lastPt.longitude,
          accuracy: lastPt.accuracy ?? null,
          source: 'gps',
          at: lastPt.at,
          place: lastPt.label ?? 'Last recorded route point',
        },
      }
    })
    const nextCounts = Object.fromEntries(Object.keys(TRACKER_GROUPS).map((c) => [c, { total: 0, placed: 0, onDuty: 0 }]))
    enrichedPeople.forEach((p) => {
      const c = nextCounts[p.category]
      c.total += 1
      if (p.position) c.placed += 1
      if (p.onDuty) c.onDuty += 1
    })
    return { ...rawData, people: enrichedPeople, counts: nextCounts }
  }, [rawData, showCompletedRoutes, fleet.trails])

  // eslint-disable-next-line react-hooks/exhaustive-deps
  const companyShops = useMemo(() => listShops(company.id), [company.id, dataVersion])

  const visible = useMemo(() => data.people.filter((p) => show[p.category]), [data, show])
  const placed = useMemo(() => visible.filter((p) => p.position), [visible])
  const staleIds = useMemo(
    () => new Set(data.people.filter((p) => (lastSeen(p, nowMs) ?? Infinity) > STALE_MINUTES).map((p) => p.employeeId)),
    [data, nowMs],
  )

  const movingCountsByCat = useMemo(() => {
    const out = { supervisor: 0, 'sales-rep': 0, merchandiser: 0 }
    data.people.forEach((p) => {
      if (fleet.trails[p.employeeId]?.moving) out[p.category] = (out[p.category] ?? 0) + 1
    })
    return out
  }, [data.people, fleet.trails])

  // People recorded at the same place stand in a small circle so each can be
  // seen and selected (their recorded coordinates are unchanged). Zoomed out,
  // bigger groups collapse into one numbered chip instead of a pile of figures.
  const { markers, clusters } = useMemo(() => {
    const groups = new Map()
    placed.forEach((p) => {
      const digits = coarse ? 1 : 3
      const k = `${p.position.latitude.toFixed(digits)},${p.position.longitude.toFixed(digits)}`
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k).push(p)
    })
    const singles = []
    const chips = []
    for (const list of groups.values()) {
      if (coarse && list.length > 3) {
        const lat = list.reduce((n, p) => n + p.position.latitude, 0) / list.length
        const lng = list.reduce((n, p) => n + p.position.longitude, 0) / list.length
        chips.push({ lat, lng, list })
        continue
      }
      list.forEach((p, i) => {
        const angle = (i / list.length) * Math.PI * 2
        const r = list.length > 1 ? 18 + list.length * 3 : 0
        singles.push({ p, dx: Math.cos(angle) * r, dy: Math.sin(angle) * r * 0.6 })
      })
    }
    return { markers: singles, clusters: chips }
  }, [placed, coarse])

  const sel = selected ? data.people.find((p) => p.employeeId === selected) : null
  const selMovement = sel ? fleet.trails[sel.employeeId] ?? null : null

  // Camera moves all go through the MapLibre instance; the map is uncontrolled.
  const ease = useCallback((opts) => {
    setAutoSpin(false)
    mapRef.current?.easeTo({ ...opts, duration: reduced ? 0 : 600 })
  }, [reduced])
  const flyTo = useCallback((lat, lng, z) => {
    setAutoSpin(false)
    const map = mapRef.current
    map?.easeTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), z), duration: reduced ? 0 : 900 })
  }, [reduced])
  const rotateBy = (deg) => { const m = mapRef.current; if (m) ease({ bearing: m.getBearing() + deg }) }
  const tiltBy = (deg) => { const m = mapRef.current; if (m) ease({ pitch: clamp(m.getPitch() + deg, 0, MAX_PITCH) }) }
  const zoomBy = (step) => { const m = mapRef.current; if (m) ease({ zoom: m.getZoom() + step }) }

  /** Zoom in on a group of placed people so all active Supervisors, Sales Reps & Merchandisers fit on screen. */
  const fitGroup = useCallback((list) => {
    if (!list?.length) return
    const lats = list.map((p) => p.position.latitude)
    const lngs = list.map((p) => p.position.longitude)
    const minLng = Math.min(...lngs)
    const maxLng = Math.max(...lngs)
    const minLat = Math.min(...lats)
    const maxLat = Math.max(...lats)
    setAutoSpin(false)
    const map = mapRef.current
    if (!map) return
    const duration = prefersReducedMotion() ? 0 : 700
    if (minLng === maxLng && minLat === maxLat) {
      map.easeTo({ center: [minLng, minLat], zoom: 15.5, duration })
      return
    }
    const canvas = map.getCanvas?.()
    const minSide = Math.min(canvas?.clientWidth || 400, canvas?.clientHeight || 400)
    const padding = Math.max(24, Math.min(120, Math.floor(minSide * 0.22)))
    map.fitBounds(
      [[minLng, minLat], [maxLng, maxLat]],
      { padding, maxZoom: 15.5, duration },
    )
  }, [])

  const onMapReady = useCallback((map) => {
    mapRef.current = map
    const stage = stageRef.current
    map.on('movestart', () => stage?.classList.add('is-moving'))
    map.on('moveend', () => stage?.classList.remove('is-moving'))
    map.on('pitchend', () => setTilted(map.getPitch() > 0))
    setCoarse(map.getZoom() < CLUSTER_BELOW_Z)
    map.on('zoomend', () => setCoarse(map.getZoom() < CLUSTER_BELOW_Z))
  }, [])

  // Auto-frame active placed staff once per company when map loads so HR sees movement up close right away.
  useEffect(() => {
    if (!mapRef.current || !placed.length || focus?.staffId) return
    if (autoFittedCompanyRef.current === company.id) return
    autoFittedCompanyRef.current = company.id
    fitGroup(placed)
  }, [company.id, placed, fitGroup, focus?.staffId])

  // Apply deep-link focus from Supervisor / Sales Rep / Merchandiser Monitoring or Dashboard
  useEffect(() => {
    if (!focus) return
    if (focus.category && TRACKER_GROUPS[focus.category]) {
      setShow({
        supervisor: focus.category === 'supervisor',
        'sales-rep': focus.category === 'sales-rep',
        merchandiser: focus.category === 'merchandiser',
      })
    }
    if (focus.staffId) {
      setSelected(focus.staffId)
      const targetPerson = data.people.find((p) => p.employeeId === focus.staffId)
      if (targetPerson?.position) {
        flyTo(targetPerson.position.latitude, targetPerson.position.longitude, SHOP_Z)
      }
      if (focus.openTrail && targetPerson) {
        setTrailTarget({
          staffId: targetPerson.employeeId,
          name: targetPerson.fullName,
          category: targetPerson.category,
          date: focus.date || today,
        })
      }
    }
    onClearFocus?.()
  }, [focus, data.people, flyTo, today, onClearFocus])

  // Live camera follow: keep `followingId` smoothly centered as new GPS fixes arrive.
  const followedPerson = followingId ? data.people.find((p) => p.employeeId === followingId) : null
  const followedLat = followedPerson?.position?.latitude ?? null
  const followedLng = followedPerson?.position?.longitude ?? null
  useEffect(() => {
    if (!followingId || followedLat == null || followedLng == null) return
    flyTo(followedLat, followedLng, 16.5)
  }, [followingId, followedLat, followedLng, flyTo])

  const runSearch = async (e) => {
    e.preventDefault()
    setSearch((st) => ({ ...st, status: 'loading', results: [], message: '' }))
    const r = await searchMapPlace(search.q)
    setSearch((st) => ({ ...st, ...r, status: r.status }))
    if (r.status === 'ok' && r.results.length === 1) flyTo(r.results[0].latitude, r.results[0].longitude, SHOP_Z)
  }
  const onDuty = data.people.filter((p) => p.onDuty).length
  const totalMovingNow = Object.values(movingCountsByCat).reduce((a, b) => a + b, 0)

  // Playback starts over when another person or day is chosen.
  const trailKey = trailTarget ? `${trailTarget.staffId}|${trailTarget.date}` : ''
  useEffect(() => { setPlayback(null) }, [trailKey])
  useEffect(() => {
    if (!playback?.playing) return undefined
    const pts = trail.data?.points ?? []
    if (pts.length < 2) return undefined
    const lastMs = Date.parse(pts[pts.length - 1].at)
    const id = setInterval(() => {
      setPlayback((p) => {
        if (!p?.playing) return p
        const next = p.ms + p.speed * 150
        return next >= lastMs ? { ...p, ms: lastMs, playing: false } : { ...p, ms: next }
      })
    }, 150)
    return () => clearInterval(id)
  }, [playback?.playing, playback?.speed, trail.data])
  const ghost = useMemo(() => {
    const pts = trail.data?.points ?? []
    return playback && pts.length ? positionAtTime(pts, playback.ms) : null
  }, [playback, trail.data])

  const viewTrailRef = useRef(null)
  viewTrailRef.current = ({ staffId, name, category, date }) => {
    setTrailTarget({ staffId, name, category, date })
    setSelected(staffId)
    shellRef.current?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
  }
  const onViewTrail = useCallback((t) => viewTrailRef.current(t), [])

  // Selecting someone flies straight to their shop/outlet.
  const markerClickRef = useRef(null)
  markerClickRef.current = (p) => {
    const opening = selected !== p.employeeId
    setSelected(opening ? p.employeeId : null)
    if (!opening && followingId === p.employeeId) setFollowingId(null)
    if (opening && p.position) flyTo(p.position.latitude, p.position.longitude, SHOP_Z)
  }
  const onMarkerClick = useCallback((p) => markerClickRef.current(p), [])

  const onSelectFromFleetLine = useCallback((staffId) => {
    const person = data.people.find((p) => p.employeeId === staffId)
    if (!person) return
    setSelected(staffId)
    if (person.position) flyTo(person.position.latitude, person.position.longitude, 15.5)
  }, [data.people, flyTo])

  // Latest values for the table's (stable) click handler.
  const pickRef = useRef(null)
  pickRef.current = (p) => {
    setSelected(p.employeeId)
    if (p.position) flyTo(p.position.latitude, p.position.longitude, SHOP_Z)
    shellRef.current?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
  }
  const onPick = useCallback((p) => pickRef.current(p), [])

  const onFollow = useCallback((personOrNull) => {
    if (!personOrNull) {
      setFollowingId(null)
      return
    }
    setSelected(personOrNull.employeeId)
    setFollowingId(personOrNull.employeeId)
    if (personOrNull.position) {
      flyTo(personOrNull.position.latitude, personOrNull.position.longitude, 16.5)
    }
    shellRef.current?.scrollIntoView?.({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
  }, [flyTo, reduced])

  const live = !paused && !hidden

  return (
    <div className="lt-page">
      <div ref={shellRef} className={`lt-shell${full ? ' is-full' : ''}`}>
        <div
          ref={stageRef}
          className="lt-stage"
          onKeyDown={(e) => { if (e.key === 'Escape') { setSelected(null); setFollowingId(null) } }}
        >
          <MapView
            center={HOME.center}
            zoom={HOME.zoom}
            pitch={HOME.pitch}
            bearing={HOME.bearing}
            minZoom={5.5}
            maxZoom={19}
            maxBounds={GHANA_BOUNDS}
            onReady={onMapReady}
            label={`Live street map of Ghana, ${company.name}. Drag to move, scroll or pinch to zoom, right-drag or Ctrl-drag to rotate and tilt.`}
          >
            <TrackerLayers shops={companyShops} people={placed} selectedId={selected} />
            <FleetMovementLayer
              trails={fleet.trails}
              showCategories={show}
              selectedId={selected}
              excludeStaffId={trailTarget?.staffId ?? null}
              visible={showTrails}
              onSelectStaff={onSelectFromFleetLine}
            />
            {trailTarget && trail.data && (
              <TrailLayer trail={trail.data} color={TRACKER_GROUPS[trailTarget.category]?.color ?? '#1864cc'} ghost={ghost} />
            )}
            {clusters.map(({ lat, lng, list }) => (
              <MapMarker key={`group-${lat.toFixed(2)}-${lng.toFixed(2)}`} latitude={lat} longitude={lng} anchor="center">
                <button
                  type="button"
                  className="lt-cluster"
                  onClick={() => fitGroup(list)}
                  aria-label={`${list.length} field staff around here. Zoom in to separate them.`}
                >
                  {list.length}
                </button>
              </MapMarker>
            ))}
            {markers.map(({ p, dx, dy }) => {
              const mov = fleet.trails[p.employeeId] ?? null
              const isMoving = Boolean(mov?.moving)
              return (
                <MapMarker key={p.employeeId} latitude={p.position.latitude} longitude={p.position.longitude} anchor="bottom">
                  <div className="lt-spot" style={{ transform: `translate(${dx}px, ${dy}px)` }}>
                    <span
                      className={`lt-ring${staleIds.has(p.employeeId) ? ' is-stale' : ''}${isMoving ? ' is-moving-ring' : ''}`}
                      style={{ borderColor: ringColor(p.category) }}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      className={`lt-marker${selected === p.employeeId ? ' is-selected' : ''}${staleIds.has(p.employeeId) ? ' is-stale' : ''}${isMoving ? ' is-moving-marker' : ''}`}
                      onClick={() => onMarkerClick(p)}
                      aria-label={`${p.fullName}, ${TRACKER_GROUPS[p.category].single}, ${p.duty}, last seen ${agoText(lastSeen(p, nowMs))}. ${POSITION_SOURCE[p.position.source]}${p.position.place ? ` — ${p.position.place}` : ''}.`}
                    >
                      <span className="lt-tag">
                        {initials(p.fullName)}
                        {isMoving && mov.headingDeg != null && (
                          <span className="lt-tag-arrow" style={{ transform: `rotate(${mov.headingDeg}deg)` }} aria-hidden="true">↑</span>
                        )}
                        {mov?.distanceKm > 0 && <span className="lt-tag-km"> · {mov.distanceKm}km</span>}
                      </span>
                      <PersonFigure category={p.category} />
                    </button>
                  </div>
                </MapMarker>
              )
            })}
          </MapView>

          {/* Heads-up display */}
          <div className="lt-hud lt-hud-top">
            <div className="lt-title">
              <h2>Live Tracker</h2>
              <span className="lt-sub">{company.name} · live movement of Supervisors, Sales Reps &amp; Merchandisers</span>
            </div>
            <p className={`lt-status${live ? '' : ' is-paused'}`} role="status" aria-atomic="true">
              <span className="lt-status-dot" aria-hidden="true" />
              {live ? 'Live' : paused ? 'Paused' : 'Paused (tab hidden)'} · {placed.length} of {visible.length} on map · {totalMovingNow} moving · {onDuty} on duty · updated {formatAccraTime(data.asOf)}
            </p>
            {svc.configured ? (
              <form className="lt-search" onSubmit={runSearch} role="search">
                <label className="sr-only" htmlFor="lt-search-input">Find a place</label>
                <input id="lt-search-input" className="lt-input" placeholder="Find a market, shop, road… e.g. China Mall Spintex" value={search.q} onChange={(e) => setSearch((st) => ({ ...st, q: e.target.value }))} />
                <button type="submit" className="lt-btn" disabled={search.status === 'loading'}>{search.status === 'loading' ? 'Searching…' : 'Find'}</button>
              </form>
            ) : (
              <p className="lt-note">Place search is off. Switch on the location service under Settings → Monitoring to search for markets and shops by name.</p>
            )}
            {search.status !== 'idle' && search.status !== 'loading' && (
              <div className="lt-results" role="status" aria-atomic="true">
                {search.status === 'ok' ? (
                  <ul>
                    {search.results.map((r) => (
                      <li key={r.id}><button type="button" className="lt-result" onClick={() => flyTo(r.latitude, r.longitude, SHOP_Z)}>{r.label}{r.kind && <span> · {r.kind}</span>}</button></li>
                    ))}
                  </ul>
                ) : <p>{search.status === 'no-results' ? `Nothing found for “${search.query}”.` : search.message}</p>}
              </div>
            )}
            <div className="lt-places" role="group" aria-label="Go to">
              <button type="button" className="lt-btn" onClick={() => ease({ center: [HOME.center.lng, HOME.center.lat], zoom: HOME.zoom, pitch: HOME.pitch, bearing: HOME.bearing })}>Ghana</button>
              {placed.length > 0 && (
                <button type="button" className="lt-btn is-on" onClick={() => fitGroup(placed)}>
                  Fit active ({placed.length})
                </button>
              )}
              {PLACES.map((pl) => <button key={pl.name} type="button" className="lt-btn" onClick={() => flyTo(pl.lat, pl.lng, pl.z)}>{pl.name}</button>)}
            </div>
            <div className="lt-hud-actions">
              <button
                type="button"
                className={`lt-btn${showTrails ? ' is-on' : ''}`}
                aria-pressed={showTrails}
                onClick={() => setShowTrails((v) => !v)}
              >
                Movement trails: {showTrails ? 'On' : 'Off'}
              </button>
              <button
                type="button"
                className={`lt-btn${showCompletedRoutes ? ' is-on' : ''}`}
                aria-pressed={showCompletedRoutes}
                onClick={() => setShowCompletedRoutes((v) => !v)}
                title="Also place staff who already clocked out today at their last recorded route point"
              >
                Completed shifts
              </button>
              <button type="button" className="lt-btn" onClick={() => setPaused((p) => !p)}>{paused ? 'Resume' : 'Pause'}</button>
              <button
                type="button"
                className="lt-btn"
                onClick={() => {
                  void refresh('tracking_latest', 'tracking_sessions', 'outlet_visits', 'branch_location_verifications', 'attendance_events')
                  setTick((t) => t + 1)
                }}
              >
                Refresh
              </button>
              <button type="button" className="lt-btn lt-btn-primary" onClick={toggleFull} aria-pressed={full}>{full ? 'Exit full screen' : 'Full screen'}</button>
            </div>
          </div>

          <div className="lt-hud lt-chips" role="group" aria-label="Show on the map">
            {Object.entries(TRACKER_GROUPS).map(([id, g]) => (
              <button key={id} type="button" className={`lt-chip${show[id] ? ' is-on' : ''}`} aria-pressed={show[id]} onClick={() => setShow((s) => ({ ...s, [id]: !s[id] }))}>
                <LegendKey category={id} />
                <span className="lt-chip-text">
                  <strong>{g.label}</strong>
                  <span>
                    {data.counts[id].placed} on map · {movingCountsByCat[id] ?? 0} moving · {data.counts[id].onDuty} on duty
                  </span>
                </span>
              </button>
            ))}
          </div>

          <div className="lt-dock" role="group" aria-label="Map controls">
            <button type="button" className="lt-btn" onClick={() => rotateBy(-20)} aria-label="Rotate left" title="Rotate left">⟲</button>
            <button type="button" className="lt-btn" onClick={() => rotateBy(20)} aria-label="Rotate right" title="Rotate right">⟳</button>
            <span className="lt-sep" aria-hidden="true" />
            <button type="button" className="lt-btn" onClick={() => tiltBy(10)} aria-label="Tilt more" title="Tilt more">Tilt +</button>
            <button type="button" className="lt-btn" onClick={() => tiltBy(-10)} aria-label="Tilt less" title="Tilt less">Tilt −</button>
            <span className="lt-sep" aria-hidden="true" />
            <button type="button" className="lt-btn" onClick={() => zoomBy(1)} aria-label="Zoom in" title="Zoom in">+</button>
            <button type="button" className="lt-btn" onClick={() => zoomBy(-1)} aria-label="Zoom out" title="Zoom out">−</button>
            <span className="lt-sep" aria-hidden="true" />
            <button type="button" className={`lt-btn${tilted ? ' is-on' : ''}`} onClick={() => { setTilted(true); ease({ pitch: HOME.pitch, bearing: HOME.bearing }) }}>3D</button>
            <button type="button" className={`lt-btn${!tilted ? ' is-on' : ''}`} onClick={() => { setTilted(false); ease({ pitch: 0, bearing: 0 }) }}>Top</button>
            {!reduced && (
              <button type="button" className={`lt-btn${autoSpin ? ' is-on' : ''}`} aria-pressed={autoSpin} onClick={() => setAutoSpin((a) => !a)}>Auto-rotate</button>
            )}
          </div>

          <aside className="lt-panel" aria-live="polite">
            {sel ? (
              <>
                <div className="lt-panel-head">
                  <PersonFigure category={sel.category} size={40} />
                  <div>
                    <h3>{sel.fullName}</h3>
                    <span className="lt-panel-cat">{TRACKER_GROUPS[sel.category].single} · <span className="sm-mono">{sel.employeeId}</span></span>
                  </div>
                  <button type="button" className="lt-close" onClick={() => { setSelected(null); if (followingId === sel.employeeId) setFollowingId(null) }} aria-label="Close details">×</button>
                </div>
                <dl>
                  <dt>Status</dt><dd>{sel.duty}</dd>
                  <dt>Movement</dt>
                  <dd>
                    {selMovement && selMovement.pointCount > 0 ? (
                      <>
                        {selMovement.moving
                          ? `Moving${selMovement.compass ? ` ${selMovement.compass}` : ''}${selMovement.speedKmh ? ` (~${selMovement.speedKmh} km/h)` : ''}`
                          : selMovement.motionState === 'stationary'
                            ? 'Stationary'
                            : 'Idle / earlier route'}
                        {` · ${selMovement.distanceKm} km today (${selMovement.pointCount} GPS pts)`}
                      </>
                    ) : 'No movement trail recorded yet today'}
                  </dd>
                  <dt>Last seen</dt><dd>{agoText(lastSeen(sel, nowMs))}{sel.lastEventAt ? ` (${formatAccraTime(sel.lastEventAt)})` : ''}</dd>
                  <dt>Position</dt><dd>{sel.position ? `${POSITION_SOURCE[sel.position.source]}${sel.position.place ? ` — ${sel.position.place}` : ''}` : 'No position recorded yet'}</dd>
                  {sel.position && sel.position.source !== 'shop' && (() => {
                    const near = nearestShop(sel.position, sel.shops ?? [])
                    return <><dt>Nearest shop</dt><dd>{near ? `${near.shop.shopName} — ${formatDistance(near.distance)} away` : 'No assigned shop with a map location'}</dd></>
                  })()}
                  {sel.position?.accuracy != null && <><dt>Accuracy</dt><dd>±{sel.position.accuracy} m</dd></>}
                  {sel.visitsToday != null && <><dt>Visits today</dt><dd>{sel.visitsToday}</dd></>}
                  {sel.lastEvent && <><dt>Latest</dt><dd>{sel.lastEvent}</dd></>}
                </dl>
                <button
                  type="button"
                  className="lt-btn lt-btn-primary lt-focus"
                  onClick={() => onViewTrail({ staffId: sel.employeeId, name: sel.fullName, category: sel.category, date: today })}
                >
                  Replay today&apos;s route
                </button>
                {sel.position && sel.onDuty && (
                  <button
                    type="button"
                    className={`lt-btn lt-focus${followingId === sel.employeeId ? ' is-on' : ''}`}
                    aria-pressed={followingId === sel.employeeId}
                    onClick={() => onFollow(followingId === sel.employeeId ? null : sel)}
                  >
                    {followingId === sel.employeeId ? 'Following movement live ✓' : 'Follow movement live'}
                  </button>
                )}
                {sel.position && (
                  <button type="button" className="lt-btn lt-focus" onClick={() => flyTo(sel.position.latitude, sel.position.longitude, SHOP_Z)}>Zoom to street level</button>
                )}
              </>
            ) : (
              <>
                <h3>How to read live movement</h3>
                <ul className="lt-legend">
                  {Object.entries(TRACKER_GROUPS).map(([id, g]) => <li key={id}><LegendKey category={id} /> {g.label} <span className="lt-legend-badge">{BADGE[id]}</span></li>)}
                </ul>
                <p>Coloured street lines show each Supervisor&apos;s, Sales Rep&apos;s, and Merchandiser&apos;s live movement route today. Moving staff display a directional arrow and km covered. Select anyone to follow them live or replay their full route.</p>
                <p className="lt-help">Drag to move · wheel, pinch or + − to zoom · right-drag or Ctrl-drag to rotate and tilt · click any route line or person for details</p>
              </>
            )}
          </aside>

          {trailTarget && (
            <TrailPanel
              target={trailTarget}
              trail={trail}
              today={today}
              playback={playback}
              onPlayback={setPlayback}
              onDateChange={(date) => setTrailTarget((t) => ({ ...t, date }))}
              onClose={() => setTrailTarget(null)}
            />
          )}
        </div>
      </div>

      <LiveMovementBoard
        people={visible}
        trails={fleet.trails}
        followingId={followingId}
        today={today}
        onPick={onPick}
        onFollow={onFollow}
        onViewTrail={onViewTrail}
      />
      <StaffTable
        companyName={company.name}
        visible={visible}
        placedCount={placed.length}
        trails={fleet.trails}
        selected={selected}
        today={today}
        nowMs={nowMs}
        onPick={onPick}
        onViewTrail={onViewTrail}
      />
      <TrackingDailyReport company={company} user={user} refreshKey={tick} onViewTrail={onViewTrail} />
    </div>
  )
}
