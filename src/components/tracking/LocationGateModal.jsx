import { useCallback, useEffect, useRef, useState } from 'react'
import LocationTutorialVideo from './LocationTutorialVideo'
import './location-sharing.css'

const RETRY_GEO_OPTIONS = {
  enableHighAccuracy: true,
  maximumAge: 0,
  timeout: 12000,
}

/**
 * Un-dismissible full-screen location enforcement gate.
 * Blocks check-in/out on personal phones (`mode="check-in"`) and blocks the
 * screen mid-shift (`mode="mid-shift"`) whenever device Location Services or
 * browser geolocation permission is turned off or denied.
 */
export default function LocationGateModal({
  open,
  mode = 'mid-shift',
  context = null,
  status = 'unavailable',
  staffName = '',
  staffId = '',
  actionLabel = 'Check In',
  defaultShowVideo = false,
  onRecovered,
  onRetry,
}) {
  const [showVideo, setShowVideo] = useState(Boolean(defaultShowVideo))
  const [probeState, setProbeState] = useState({
    checking: false,
    overrideStatus: null,
    feedback: '',
  })
  const retryButtonRef = useRef(null)
  const inFlightRef = useRef(false)
  const onRecoveredRef = useRef(onRecovered)
  const onRetryRef = useRef(onRetry)

  useEffect(() => {
    onRecoveredRef.current = onRecovered
  }, [onRecovered])

  useEffect(() => {
    onRetryRef.current = onRetry
  }, [onRetry])

  const probeLocation = useCallback(({ fromUser = false } = {}) => {
    if (inFlightRef.current) return
    if (typeof navigator === 'undefined' || !navigator.geolocation?.getCurrentPosition) {
      setProbeState({
        checking: false,
        overrideStatus: 'unsupported',
        feedback: fromUser
          ? 'This browser cannot access phone GPS. Open this page in Chrome (Android) or Safari (iPhone).'
          : '',
      })
      return
    }

    inFlightRef.current = true
    setProbeState((prev) => ({
      ...prev,
      checking: true,
      feedback: fromUser ? '' : prev.feedback,
    }))

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        inFlightRef.current = false
        if (Number.isFinite(pos?.coords?.latitude) && Number.isFinite(pos?.coords?.longitude)) {
          setProbeState({ checking: false, overrideStatus: null, feedback: '' })
          onRecoveredRef.current?.(pos)
          onRetryRef.current?.(pos)
        } else {
          setProbeState({
            checking: false,
            overrideStatus: 'unavailable',
            feedback: fromUser
              ? 'Could not get a valid GPS reading yet. Step near an open area and tap Retry.'
              : '',
          })
        }
      },
      (err) => {
        inFlightRef.current = false
        const nextStatus = err?.code === 1 ? 'denied' : 'unavailable'
        setProbeState({
          checking: false,
          overrideStatus: nextStatus,
          feedback: fromUser
            ? (nextStatus === 'denied'
              ? 'Location permission is still blocked. Allow Location in your browser settings below, then tap Retry.'
              : 'Phone Location (GPS) is still off or unavailable. Turn Location Services ON below, then tap Retry.')
            : '',
        })
      },
      RETRY_GEO_OPTIONS,
    )
  }, [])

  useEffect(() => {
    if (!open) {
      inFlightRef.current = false
      return undefined
    }

    retryButtonRef.current?.focus?.()

    let permStatus = null
    const onPermissionChange = () => {
      if (!permStatus) return
      if (permStatus.state === 'granted' || permStatus.state === 'prompt') {
        probeLocation({ fromUser: false })
      } else if (permStatus.state === 'denied') {
        setProbeState((prev) => ({ ...prev, overrideStatus: 'denied' }))
      }
    }

    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      navigator.permissions
        .query({ name: 'geolocation' })
        .then((perm) => {
          if (!perm) return
          permStatus = perm
          if (perm.addEventListener) perm.addEventListener('change', onPermissionChange)
          else perm.onchange = onPermissionChange
          if (perm.state === 'granted') {
            probeLocation({ fromUser: false })
          }
        })
        .catch(() => {})
    }

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        probeLocation({ fromUser: false })
      }
    }
    const onFocus = () => probeLocation({ fromUser: false })
    const onPageShow = () => probeLocation({ fromUser: false })

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocus)
      window.addEventListener('pageshow', onPageShow)
    }

    return () => {
      inFlightRef.current = false
      if (permStatus) {
        permStatus.removeEventListener?.('change', onPermissionChange)
        if (permStatus.onchange === onPermissionChange) permStatus.onchange = null
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocus)
        window.removeEventListener('pageshow', onPageShow)
      }
    }
  }, [open, probeLocation])

  if (!open) return null

  const { checking, overrideStatus, feedback } = probeState
  const effectiveStatus = overrideStatus || status || 'unavailable'
  const isCheckIn = mode === 'check-in' || context === 'checkin'
  const isCheckOutAction = actionLabel === 'Check Out' || actionLabel === 'Clock Out'
  const isVerifyAction = actionLabel === 'Complete check' || actionLabel === 'Verify Location'

  const title = isCheckIn
    ? (isVerifyAction
      ? 'Turn On Your Location to Complete Verification'
      : isCheckOutAction
        ? 'Turn On Your Location to Clock Out'
        : 'Turn On Your Location to Clock In')
    : 'Turn On Location to Continue Your Shift'

  let summary
  if (effectiveStatus === 'denied') {
    summary = isCheckIn
      ? 'Location permission is blocked for this site. You must allow Location access and turn on phone GPS before you can clock in.'
      : 'Location permission was blocked during your active shift. Live GPS sharing is mandatory until you clock out.'
  } else if (effectiveStatus === 'unsupported') {
    summary = 'Location Services are not available in this browser view. Open this page in Android Chrome or iPhone Safari with Location turned ON.'
  } else {
    summary = isCheckIn
      ? 'Your phone’s Location (GPS) is turned off or could not get a live fix. Turn Location ON to complete attendance.'
      : 'Your phone’s Location (GPS) was turned off mid-shift. Turn Location back ON immediately to continue your field shift.'
  }

  const buttonText = checking
    ? 'Checking Location…'
    : isCheckIn
      ? 'Turn On Location / Try Again'
      : 'I Turned Location On — Retry Now'

  const identityLabel = [staffName, staffId].filter(Boolean).join(' · ')

  return (
    <div
      className="loc-gate-backdrop"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="loc-gate-title"
      aria-describedby="loc-gate-desc"
      data-location-gate={mode}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
        }
      }}
    >
      <div className="loc-gate-card">
        <div className="loc-gate-badge">
          <span className="loc-gate-icon" aria-hidden="true">!</span>
          <span>
            {isCheckIn ? 'Location Required' : 'Active Shift Paused'}
            {identityLabel ? ` · ${identityLabel}` : ''}
          </span>
        </div>

        <h2 className="loc-gate-title" id="loc-gate-title">{title}</h2>
        <p className="loc-gate-desc" id="loc-gate-desc">{summary}</p>

        <div className="loc-gate-video-box">
          <button
            type="button"
            className="loc-gate-video-toggle"
            aria-expanded={showVideo}
            aria-controls="loc-gate-tutorial-panel"
            onClick={() => setShowVideo((prev) => !prev)}
          >
            <span className="loc-gate-video-toggle-icon" aria-hidden="true">
              {showVideo ? '▾' : '▶'}
            </span>
            <span className="loc-gate-video-toggle-text">
              Watch 1-min Video: How to Turn On Location
            </span>
            <span className="loc-gate-video-toggle-pill">
              {showVideo ? 'Hide' : '0:59'}
            </span>
          </button>
          {showVideo && (
            <div className="loc-gate-video-panel" id="loc-gate-tutorial-panel">
              <LocationTutorialVideo autoExpand compact />
            </div>
          )}
        </div>

        <div className="loc-gate-guides">
          <div className="loc-gate-guide">
            <strong>Android (Chrome)</strong>
            <ol>
              <li>Swipe down from the top of your screen and turn <b>Location</b> ON.</li>
              <li>In Chrome, tap the <b>tune / lock icon</b> beside the address bar → <b>Permissions</b> → <b>Location</b> → <b>Allow</b>.</li>
            </ol>
          </div>
          <div className="loc-gate-guide">
            <strong>iPhone (Safari)</strong>
            <ol>
              <li>Open <b>Settings</b> → <b>Privacy &amp; Security</b> → <b>Location Services</b> → turn ON, and set <b>Safari Websites</b> to <b>While Using the App</b>.</li>
              <li>In Safari, tap <b>aA</b> (or the address bar menu) → <b>Website Settings</b> → <b>Location</b> → <b>Allow</b>.</li>
            </ol>
          </div>
        </div>

        {feedback && (
          <p className="loc-gate-feedback" role="alert">
            {feedback}
          </p>
        )}

        <button
          ref={retryButtonRef}
          type="button"
          className="btn btn-primary loc-gate-retry-btn"
          onClick={() => probeLocation({ fromUser: true })}
          disabled={checking}
        >
          {checking && <span className="btn-spinner" aria-hidden="true" />}
          <span>{buttonText}</span>
        </button>
      </div>
    </div>
  )
}
