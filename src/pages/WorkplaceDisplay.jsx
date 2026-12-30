import { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import {
  CODE_STEP_SECONDS,
  SHARED_DISPLAY_COMPANIES_LABEL,
  siteCodeUrl,
} from '../../supabase/functions/_shared/rules/siteCode.js'
import { ApiFailure } from '../services/backend/client'
import {
  buildDynamicSiteCode,
  claimDisplay,
  fetchDisplayState,
  forgetDisplay,
  msUntilNextDynamicStep,
  passFromCode,
  thisDisplay,
  updateStoredDisplay,
} from '../services/workplaceDisplayService'
import { formatAccraDateTime } from '../utils/accraTime'
import '../styles/registration.css'
import '../styles/display.css'

const STATE_POLL_MS = 30 * 1000
const HEALTH_CHECK_MS = 5 * 60 * 1000

/**
 * The screen at a workplace. With `setupToken` it first turns this device into
 * the display HR created; after that it shows the changing QR code.
 */
export default function WorkplaceDisplay({ setupToken = null }) {
  const [display, setDisplay] = useState(() => (setupToken ? null : thisDisplay()))
  const [setupError, setSetupError] = useState(null)

  useEffect(() => {
    if (!setupToken) return
    claimDisplay(setupToken)
      .then((claimed) => {
        setDisplay(claimed)
        window.history.replaceState(null, '', '/display')
      })
      .catch((error) => setSetupError(error.message))
  }, [setupToken])

  if (setupToken && !display) {
    return (
      <DisplayMessage title={setupError ? 'Setup did not work' : 'Setting up this display…'}>
        {setupError ?? 'One moment.'}
      </DisplayMessage>
    )
  }
  if (!display) {
    return (
      <DisplayMessage title="This screen is not set up">
        In the HR portal, open Settings → Workplace displays, add a display and open its setup link on this device (or click &ldquo;Open live QR here&rdquo;).
      </DisplayMessage>
    )
  }
  return <QrScreen display={display} onSwitchedOff={() => { forgetDisplay(); setDisplay(null) }} />
}

function QrScreen({ display, onSwitchedOff }) {
  const initialStepSeconds = Number(display.codeStepSeconds) > 0 ? Number(display.codeStepSeconds) : CODE_STEP_SECONDS
  const initialExpiresAt = display.expiresAt ?? null

  const [svg, setSvg] = useState('')
  const [stepSeconds, setStepSeconds] = useState(initialStepSeconds)
  const [expiresAt, setExpiresAt] = useState(initialExpiresAt)
  const [secondsLeft, setSecondsLeft] = useState(initialStepSeconds)
  const [clock, setClock] = useState('')
  const [switchedOff, setSwitchedOff] = useState(false)
  const [expired, setExpired] = useState(() =>
    Boolean(initialExpiresAt && Date.parse(initialExpiresAt) <= Date.now()),
  )
  const [checkingAgain, setCheckingAgain] = useState(false)

  const offset = useRef(0)
  const lastStepCode = useRef(null)

  // Keep the screen on while the display is showing.
  useEffect(() => {
    let lock = null
    const request = () => navigator.wakeLock?.request('screen').then((l) => { lock = l }).catch(() => {})
    request()
    const onVisible = () => { if (document.visibilityState === 'visible') request() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      lock?.release().catch(() => {})
    }
  }, [])

  const applyFetchedState = useCallback((state) => {
    offset.current = state.offsetMs ?? 0
    const nextStep = Number(state.codeStepSeconds) > 0 ? Number(state.codeStepSeconds) : CODE_STEP_SECONDS
    setStepSeconds(nextStep)
    if (!state.fallback) {
      const nextExpiresAt = state.expiresAt ?? null
      setExpiresAt(nextExpiresAt)
      updateStoredDisplay({
        codeStepSeconds: nextStep,
        passMinutes: state.passMinutes,
        expiresAt: nextExpiresAt,
      })
      if (state.expired) {
        setExpired(true)
        setSwitchedOff(false)
      } else if (state.active === false) {
        setSwitchedOff(true)
      } else {
        setExpired(false)
        setSwitchedOff(false)
      }
    }
  }, [])

  // Poll server clock offset, dynamic QR stepSeconds, and display expiration every 30s.
  useEffect(() => {
    let cancelled = false
    const sync = () => {
      fetchDisplayState(display.displayId)
        .then((state) => {
          if (!cancelled) applyFetchedState(state)
        })
        .catch(() => {
          // Keep running with last known clock offset & stepSeconds when offline momentarily.
        })
    }
    sync()
    const id = setInterval(sync, STATE_POLL_MS)
    return () => {
      cancelled = true
      clearInterval(id)
    }
  }, [display.displayId, applyFetchedState])

  useEffect(() => {
    if (switchedOff || expired) return
    let cancelled = false
    const tick = async () => {
      const now = Date.now() + offset.current
      if (expiresAt && Number.isFinite(Date.parse(expiresAt)) && now >= Date.parse(expiresAt)) {
        if (!cancelled) setExpired(true)
        return
      }
      setSecondsLeft(Math.ceil(msUntilNextDynamicStep(now, stepSeconds) / 1000))
      setClock(new Date(now).toLocaleTimeString('en-GB', { timeZone: 'Africa/Accra', hour: '2-digit', minute: '2-digit' }))
      const code = await buildDynamicSiteCode(display.displayId, display.secret, now, stepSeconds)
      if (cancelled || code === lastStepCode.current) return
      lastStepCode.current = code
      const image = await QRCode.toString(siteCodeUrl(window.location.origin, code), { type: 'svg', margin: 1, errorCorrectionLevel: 'M' })
      if (!cancelled) setSvg(image)
    }
    tick()
    const id = setInterval(tick, 1000)
    return () => { cancelled = true; clearInterval(id) }
  }, [display.displayId, display.secret, stepSeconds, expiresAt, switchedOff, expired])

  // Secondary secret validity check in case this tablet was replaced on another device.
  useEffect(() => {
    if (switchedOff || expired) return
    const check = async () => {
      const now = Date.now() + offset.current
      const code = await buildDynamicSiteCode(display.displayId, display.secret, now, stepSeconds)
      passFromCode(code).catch((error) => {
        if (error instanceof ApiFailure) {
          if (error.data?.code === 'site-display-expired') setExpired(true)
          else if (error.data?.code === 'site-invalid') setSwitchedOff(true)
        }
      })
    }
    const first = setTimeout(check, 15000)
    const id = setInterval(check, HEALTH_CHECK_MS)
    return () => { clearTimeout(first); clearInterval(id) }
  }, [display.displayId, display.secret, stepSeconds, switchedOff, expired])

  const handleCheckAgain = async () => {
    setCheckingAgain(true)
    try {
      const state = await fetchDisplayState(display.displayId)
      applyFetchedState(state)
    } catch {
      // Ignore transient network error; user can try again.
    } finally {
      setCheckingAgain(false)
    }
  }

  if (switchedOff) {
    return (
      <DisplayMessage title="This display was switched off">
        HR switched off &ldquo;{display.name}&rdquo; (or paired it with another device). To use this screen again, open a new setup link from Settings → Workplace displays.
        <div className="step-actions" style={{ justifyContent: 'center' }}>
          <button type="button" className="btn btn-primary" onClick={onSwitchedOff}>OK</button>
        </div>
      </DisplayMessage>
    )
  }

  if (expired) {
    return (
      <DisplayMessage title="This QR display has expired">
        <p style={{ margin: '0 0 12px' }}>
          The workplace QR display &ldquo;{display.name}&rdquo; reached its expiration time
          {expiresAt ? ` (${formatAccraDateTime(expiresAt)})` : ''} and is no longer issuing check-in passes.
        </p>
        <p style={{ margin: 0 }}>
          Ask HR to extend its expiration in Settings → Workplace displays, then tap <strong>Check again</strong>.
        </p>
        <div className="step-actions" style={{ justifyContent: 'center', gap: 10 }}>
          <button type="button" className="btn btn-primary" disabled={checkingAgain} onClick={handleCheckAgain}>
            {checkingAgain ? 'Checking…' : 'Check again'}
          </button>
          <button type="button" className="btn btn-secondary" onClick={onSwitchedOff}>
            Disconnect screen
          </button>
        </div>
      </DisplayMessage>
    )
  }

  const pct = Math.min(100, Math.max(0, (secondsLeft / Math.max(1, stepSeconds)) * 100))

  return (
    <main className="wd-screen">
      <header className="wd-head">
        <span className="wd-company">{SHARED_DISPLAY_COMPANIES_LABEL}</span>
        <span className="wd-clock" aria-label="Time now">{clock}</span>
      </header>
      <section className="wd-body">
        <h1 className="wd-title">Scan to check in or out</h1>
        <p className="wd-sub">Open your phone camera (or tap &ldquo;Scan Workplace QR Code&rdquo; on the check-in page) and point it at the code.</p>
        <div className="wd-qr" role="img" aria-label="Attendance QR code" dangerouslySetInnerHTML={{ __html: svg }} />
        <div className="wd-timer" aria-hidden="true">
          <span style={{ width: `${pct}%` }} />
        </div>
        <p className="wd-note">New code in {secondsLeft}s · {display.name}</p>
        {expiresAt && (
          <p className="wd-expiry-note">Valid until {formatAccraDateTime(expiresAt)}</p>
        )}
      </section>
    </main>
  )
}

function DisplayMessage({ title, children }) {
  return (
    <main className="registration-page">
      <div className="registration-shell">
        <header className="registration-brand">
          <span className="registration-brand-mark" aria-hidden="true">NB</span>
          NexBridge Workforce
        </header>
        <section className="card">
          <h2 className="step-title">{title}</h2>
          <div className="step-description">{children}</div>
        </section>
      </div>
    </main>
  )
}
