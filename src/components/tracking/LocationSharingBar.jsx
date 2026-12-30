import { useEffect, useState } from 'react'
import {
  TRACKING_EVENT,
  flushLocationQueue,
  handleTrackingBeforeUnload,
  markInternalNavigation,
  queueLocationPoint,
  startLocationSharing,
} from '../../services/locationTrackingService'
import { trackingSession } from '../../services/visitService'
import { formatAccraTime } from '../../utils/accraTime'
import LocationGateModal from './LocationGateModal'
import './location-sharing.css'

const TEXT = {
  starting: { tone: 'pending', text: 'Starting location sharing…' },
  sharing: { tone: 'ok', text: 'Location sharing is on' },
  offline: { tone: 'warn', text: 'No mobile data — locations are queued and will send when data returns.' },
  denied: { tone: 'crit', text: 'Location permission is blocked. Allow location for this site in your browser settings.' },
  unavailable: { tone: 'warn', text: 'Location is not available. Turn on Location (GPS) on this phone.' },
  unsupported: { tone: 'crit', text: 'This phone cannot share its location.' },
}

const BLOCKED_STATUSES = new Set(['denied', 'unavailable', 'unsupported'])

function currentPathname() {
  if (typeof window === 'undefined') return ''
  const raw = window.location.pathname || ''
  return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw
}

/**
 * Shown on the employee pages of a Supervisor's, Sales Rep's or Merchandiser's
 * phone between clock-in and clock-out. Sends the phone's location to the
 * server while the page is open, enforces Location ON via `LocationGateModal`
 * if GPS/permission is turned off mid-shift, gives direct navigation to visits,
 * shop GPS, and clock-out, and stops automatically at clock-out.
 */
export default function LocationSharingBar() {
  const [session, setSession] = useState(() => trackingSession())
  const [state, setState] = useState({ status: 'starting' })
  const [pathname, setPathname] = useState(currentPathname)
  const [retryNonce, setRetryNonce] = useState(0)

  useEffect(() => {
    const sync = () => {
      setSession(trackingSession())
      setPathname(currentPathname())
    }
    const syncPath = () => setPathname(currentPathname())
    window.addEventListener(TRACKING_EVENT, sync)
    window.addEventListener('storage', sync)
    window.addEventListener('popstate', syncPath)
    return () => {
      window.removeEventListener(TRACKING_EVENT, sync)
      window.removeEventListener('storage', sync)
      window.removeEventListener('popstate', syncPath)
    }
  }, [])

  const token = session?.token ?? null
  useEffect(() => {
    if (!token) return undefined
    return startLocationSharing((next) => {
      if (next.status === 'stopped') {
        setSession(null)
        return
      }
      setState(next)
    })
  }, [token, retryNonce])

  // Warn before closing the tab while a field tracking session is active.
  useEffect(() => {
    if (!token) return undefined
    window.addEventListener('beforeunload', handleTrackingBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleTrackingBeforeUnload)
  }, [token])

  // Back online: say so straight away instead of waiting for the next GPS fix.
  useEffect(() => {
    const onOnline = () => setState((s) => (s.status === 'offline' ? { status: 'starting' } : s))
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  if (!session) return null
  const t = TEXT[state.status] ?? TEXT.starting
  const name = session.fullName || session.staffId
  const currentPath = currentPathname() || pathname
  const onAttendance = currentPath === '/attendance'
  const gateOpen = BLOCKED_STATUSES.has(state.status)

  const handleRecovered = (pos) => {
    const fixTime = new Date(pos?.timestamp || Date.now())
    if (pos?.coords) {
      queueLocationPoint(pos.coords, fixTime, {
        isMock: pos.coords?.isMock === true || pos.mocked === true,
      })
      void flushLocationQueue()
    }
    setState({
      status: 'sharing',
      at: fixTime.toISOString(),
      accuracy: pos?.coords?.accuracy ?? null,
    })
    setRetryNonce((n) => n + 1)
  }

  return (
    <>
      <div className={`ls-bar ls-${t.tone}`} role="status" aria-live="polite">
        <div className="ls-main">
          <span className="ls-dot" aria-hidden="true" />
          <div className="ls-text">
            <strong>{t.text}</strong>
            <p className="ls-meta">
              {name} · HR can see where you are until you clock out
              {state.status === 'sharing' && state.at ? ` · sent ${formatAccraTime(state.at)}` : ''}
              {' · keep this page open · '}
              <a href="/tracking-policy" onClick={() => markInternalNavigation()}>Tracking Policy</a>
            </p>
          </div>
        </div>
        <nav className="ls-nav" aria-label="Field navigation">
          {session.canRecordVisits && (
            <a
              className="ls-nav-link"
              href="/visit"
              aria-current={currentPath === '/visit' ? 'page' : undefined}
              onClick={() => markInternalNavigation()}
            >
              Record visit
            </a>
          )}
          <a
            className="ls-nav-link"
            href="/verify-location"
            aria-current={currentPath === '/verify-location' ? 'page' : undefined}
            onClick={() => markInternalNavigation()}
          >
            Verify Branch Location
          </a>
          <a
            className="ls-nav-link"
            href="/shop-location"
            aria-current={currentPath === '/shop-location' ? 'page' : undefined}
            onClick={() => markInternalNavigation()}
          >
            Set shop GPS
          </a>
          {!onAttendance && (
            <a
              className="ls-nav-link ls-nav-clockout"
              href="/attendance"
              onClick={() => markInternalNavigation()}
            >
              Clock out
            </a>
          )}
        </nav>
      </div>
      <LocationGateModal
        open={gateOpen}
        mode="mid-shift"
        status={state.status}
        staffName={session.fullName}
        staffId={session.staffId}
        onRecovered={handleRecovered}
      />
    </>
  )
}
