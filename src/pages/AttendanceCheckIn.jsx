import { useCallback, useEffect, useRef, useState } from 'react'
import { SHARED_DISPLAY_COMPANIES_LABEL } from '../../supabase/functions/_shared/rules/siteCode.js'
import BranchLocationVerifier from '../components/tracking/BranchLocationVerifier'
import LocationGateModal from '../components/tracking/LocationGateModal'
import { LocationTutorialModal } from '../components/tracking/LocationTutorialVideo'
import { lookupEmployee, MAX_FACE_ATTEMPTS, recordAttendance } from '../services/attendanceService'
import {
  adoptVerifiedBranchResponse,
  capturePhoneGps,
  fetchBranchContext,
  mergeShopIntoAssignedList,
  resolveVerifyTarget,
  toVerificationRejection,
  verifyAttendanceBranch,
} from '../services/branchVerificationService'
import { describeFace, preloadFaceModels } from '../services/faceRecognition'
import {
  TRACKING_EVENT,
  flushLocationQueue,
  handleTrackingBeforeUnload,
  markInternalNavigation,
  queueLocationPoint,
} from '../services/locationTrackingService'
import { saveTrackingSession, trackingSession } from '../services/visitService'
import { clearPass, currentPass, passFromCode } from '../services/workplaceDisplayService'
import {
  canPromptInstall,
  isInstalled,
  isIos,
  onInstallChange,
  promptInstall,
} from '../utils/installPrompt'
import '../styles/display.css'
import { captureFrame } from '../utils/captureFrame'
import '../styles/registration.css'
import '../styles/checkin-entry.css'

const STEP = {
  staffId: 0,
  scan: 1,
  success: 2,
}

const GPS_FRESH_MS = 60_000
const CHECKIN_GEO_OPTIONS = {
  enableHighAccuracy: true,
  maximumAge: 0,
  timeout: 12000,
}

const ACCRA_NOW = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Accra', weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true,
})

function readNotificationPermission() {
  if (typeof Notification === 'undefined') return 'unsupported'
  return Notification.permission || 'default'
}

/** Today's date and the time in Accra, so staff see when they are clocking. */
function AccraClock() {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 15000)
    return () => clearInterval(id)
  }, [])
  const parts = Object.fromEntries(ACCRA_NOW.formatToParts(now).map((p) => [p.type, p.value]))
  return (
    <p className="ce-clock">
      <time dateTime={now.toISOString()}>
        <span>{parts.weekday} {parts.day} {parts.month}</span>
        <strong>{parts.hour}:{parts.minute} {String(parts.dayPeriod ?? '').toUpperCase()}</strong>
      </time>
    </p>
  )
}

const ENTRY_STEPS = ['Staff ID', 'Face scan', 'Done']

/**
 * In-app Workplace QR Scanner modal using rear camera (`facingMode: 'environment'`) +
 * `window.BarcodeDetector` when supported, plus a paste link/code fallback.
 */
function WorkplaceQrScannerModal({ onVerified, onClose }) {
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const verifyingRef = useRef(false)
  const [cameraStatus, setCameraStatus] = useState('requesting') // requesting|active|unsupported-detector|error
  const [manualInput, setManualInput] = useState('')
  const [scanBusy, setScanBusy] = useState(false)
  const [scanError, setScanError] = useState(null)

  const stopQrStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
  }, [])

  const verifyScannedValue = useCallback(async (rawValue) => {
    const trimmed = String(rawValue ?? '').trim()
    if (!trimmed || verifyingRef.current) return
    verifyingRef.current = true
    setScanBusy(true)
    setScanError(null)
    try {
      const pass = await passFromCode(trimmed)
      stopQrStream()
      onVerified(pass)
    } catch (err) {
      setScanError(err?.message ?? 'Could not verify that QR code. Make sure you are scanning the live workplace screen.')
    } finally {
      verifyingRef.current = false
      setScanBusy(false)
    }
  }, [onVerified, stopQrStream])

  useEffect(() => {
    let cancelled = false
    let scanTimer = null

    const startRearCamera = async () => {
      await Promise.resolve()
      if (cancelled) return
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        setCameraStatus('error')
        return
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment' },
          audio: false,
        })
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        streamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          await videoRef.current.play().catch(() => {})
        }

        const hasBarcodeDetector = typeof window !== 'undefined' && typeof window.BarcodeDetector === 'function'
        if (!hasBarcodeDetector) {
          setCameraStatus('unsupported-detector')
          return
        }

        let detector = null
        try {
          detector = new window.BarcodeDetector({ formats: ['qr_code'] })
        } catch {
          setCameraStatus('unsupported-detector')
          return
        }

        setCameraStatus('active')
        scanTimer = setInterval(async () => {
          if (cancelled || verifyingRef.current) return
          const videoEl = videoRef.current
          if (!videoEl || !videoEl.videoWidth) return
          try {
            const found = await detector.detect(videoEl)
            const hit = found?.find((b) => b?.rawValue)?.rawValue
            if (hit) {
              await verifyScannedValue(hit)
            }
          } catch {
            // Ignore transient frame detection errors while focusing.
          }
        }, 250)
      } catch {
        if (!cancelled) {
          stopQrStream()
          setCameraStatus('error')
        }
      }
    }

    void startRearCamera()

    return () => {
      cancelled = true
      if (scanTimer) clearInterval(scanTimer)
      stopQrStream()
    }
  }, [stopQrStream, verifyScannedValue])

  const handleManualSubmit = (e) => {
    e.preventDefault()
    void verifyScannedValue(manualInput)
  }

  return (
    <div className="qr-scan-backdrop" role="dialog" aria-modal="true" aria-labelledby="qr-scan-modal-title">
      <div className="qr-scan-modal">
        <div className="qr-scan-head">
          <h3 id="qr-scan-modal-title">Scan Workplace QR Code</h3>
          <button
            type="button"
            className="qr-scan-close"
            onClick={onClose}
            aria-label="Close QR scanner"
          >
            ✕
          </button>
        </div>

        <p className="qr-scan-desc">
          Point your rear camera at the rotating QR code shown on the workplace tablet or laptop screen.
        </p>

        <div className="qr-scan-viewport">
          <video ref={videoRef} playsInline muted autoPlay />
          {cameraStatus === 'requesting' && (
            <div className="qr-scan-overlay">Opening rear camera…</div>
          )}
          {cameraStatus === 'active' && (
            <div className="qr-scan-reticle" aria-hidden="true" />
          )}
          {cameraStatus === 'unsupported-detector' && (
            <div className="qr-scan-overlay">
              Live in-browser QR reading is not supported on this browser. Point your phone&apos;s regular Camera app at the workplace QR screen, or paste the QR link below.
            </div>
          )}
          {cameraStatus === 'error' && (
            <div className="qr-scan-overlay">
              Rear camera is unavailable or blocked. Paste the QR link/code below or scan with your phone&apos;s regular Camera app.
            </div>
          )}
        </div>

        {scanError && (
          <p className="site-banner is-problem" role="alert" style={{ marginBottom: 12 }}>
            <span aria-hidden="true">!</span>
            <span>{scanError}</span>
          </p>
        )}

        <form className="qr-scan-manual" onSubmit={handleManualSubmit}>
          <label className="form-label" htmlFor="qr-manual-code">
            Or paste QR link / code
          </label>
          <div className="qr-scan-manual-row">
            <input
              id="qr-manual-code"
              type="text"
              className="form-input"
              placeholder="Paste QR link or dsp-... code"
              value={manualInput}
              disabled={scanBusy}
              onChange={(e) => setManualInput(e.target.value)}
            />
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!manualInput.trim() || scanBusy}
            >
              {scanBusy ? 'Verifying…' : 'Verify'}
            </button>
          </div>
        </form>

        <p className="qr-scan-hint">
          On iPhone/Android you can also point your regular Camera app at the workplace QR screen
        </p>
      </div>
    </div>
  )
}

function resolveVerifiedBranchSummary({ branchVerification, selectedShopMeta, result } = {}) {
  const resultShopName = result?.branchShopName ?? result?.shopName ?? null
  const resultDistanceM = result?.branchDistanceM ?? result?.distanceM ?? null
  const locationCapturedForHr = Boolean(
    branchVerification?.locationCapturedForHr ||
      branchVerification?.code === 'verified-unmapped-captured' ||
      result?.locationCapturedForHr,
  )
  if (branchVerification?.status === 'verified') {
    return {
      shopName: branchVerification.shopName || selectedShopMeta?.shopName || resultShopName || 'Branch',
      distanceM: branchVerification.distanceM ?? resultDistanceM,
      locationCapturedForHr,
    }
  }
  if (resultShopName || result?.branchShopId) {
    return {
      shopName: resultShopName || selectedShopMeta?.shopName || 'Branch',
      distanceM: resultDistanceM,
      locationCapturedForHr,
    }
  }
  return null
}

/**
 * Attendance check-in / check-out: enter a Staff ID, scan a face, see the result.
 * On personal phones (`!site?.pass`), enforces live GPS Location Services before
 * check-in/out and displays an Active Field Shift dashboard while clocked in so
 * field staff keep live tracking running instead of closing the tab.
 */
export default function AttendanceCheckIn({
  onBack,
  onRegister,
  kiosk = false,
  defaultShowQrScanner = false,
  initialStep = STEP.staffId,
  initialEmployee = null,
  initialResult = null,
  initialBranchVerification = null,
}) {
  const [step, setStep] = useState(initialStep)
  const [staffId, setStaffId] = useState('')
  const [employee, setEmployee] = useState(initialEmployee)
  const [nextAction, setNextAction] = useState(null)
  const [result, setResult] = useState(initialResult)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState(null)
  const [mismatch, setMismatch] = useState(false)
  const [lockedOut, setLockedOut] = useState(false)
  const [attemptsLeft, setAttemptsLeft] = useState(null)
  const [capturedPhoto, setCapturedPhoto] = useState(null)

  // Hold personal-phone GPS checks while `?site=` is exchanging for a workplace pass!
  const [siteLoading, setSiteLoading] = useState(
    () => typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('site'),
  )
  // The workplace display scanned to open this page, if any.
  const [site, setSite] = useState(() => currentPass())
  const [siteProblem, setSiteProblem] = useState(null)
  const [showQrScanner, setShowQrScanner] = useState(defaultShowQrScanner)

  // Active field shift state on this phone (`tracking:session`)
  const [activeSession, setActiveSession] = useState(() => trackingSession())
  const [entryOverride, setEntryOverride] = useState(false)
  const [standalone, setStandalone] = useState(() => isInstalled())
  const [, bumpInstall] = useState(0)
  const [showInstallSteps, setShowInstallSteps] = useState(false)
  const [notifPermission, setNotifPermission] = useState(readNotificationPermission)

  // Live GPS enforcement state for personal phone check-in/out (`!site?.pass`)
  const [gpsFix, setGpsFix] = useState(null)
  const [gpsGate, setGpsGate] = useState({ open: false, status: 'unavailable' })
  const [showTutorialModal, setShowTutorialModal] = useState(false)
  const pendingLookupIdRef = useRef(null)

  // Branch GPS Radius Verification state for Sales Reps, Merchandisers & Supervisors
  const [branchContext, setBranchContext] = useState(null)
  const [selectedShopId, setSelectedShopId] = useState('')
  const [selectedShopMeta, setSelectedShopMeta] = useState(null)
  const [branchVerification, setBranchVerification] = useState(initialBranchVerification)
  const [branchVerifying, setBranchVerifying] = useState(false)

  useEffect(() => {
    const syncSession = () => {
      const next = trackingSession()
      setActiveSession(next)
      if (!next) setEntryOverride(false)
    }
    window.addEventListener(TRACKING_EVENT, syncSession)
    window.addEventListener('storage', syncSession)
    const unsubInstall = onInstallChange(() => {
      setStandalone(isInstalled())
      bumpInstall((n) => n + 1)
    })
    return () => {
      window.removeEventListener(TRACKING_EVENT, syncSession)
      window.removeEventListener('storage', syncSession)
      unsubInstall()
    }
  }, [])

  // Warn before closing the browser tab while a field shift tracking session is open.
  useEffect(() => {
    if (!activeSession || site?.pass) return undefined
    window.addEventListener('beforeunload', handleTrackingBeforeUnload)
    return () => window.removeEventListener('beforeunload', handleTrackingBeforeUnload)
  }, [activeSession, site?.pass])

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const code = params.get('site')
    if (!code) {
      setSiteLoading(false)
      return
    }
    setSiteLoading(true)
    const consume = passFromCode(code)
    // Strip ?site= right after passFromCode consumes it so reloads, back-gestures,
    // and subsequent round remounts keep the valid 10-minute pass.
    window.history.replaceState(null, '', window.location.pathname)
    consume
      .then((pass) => {
        window.history.replaceState(null, '', window.location.pathname)
        setSite(pass)
        setSiteProblem(null)
        setGpsGate({ open: false, status: 'sharing' })
      })
      .catch((err) => {
        clearPass()
        setSite(null)
        setSiteProblem(err?.message ?? 'This QR code could not be read.')
      })
      .finally(() => {
        setSiteLoading(false)
      })
  }, [])

  const requestLiveLocationFix = useCallback(() => new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation?.getCurrentPosition) {
      setGpsFix(null)
      setGpsGate({ open: true, status: 'unsupported' })
      resolve(null)
      return
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (Number.isFinite(pos?.coords?.latitude) && Number.isFinite(pos?.coords?.longitude)) {
          const fix = {
            coords: pos.coords,
            at: Date.now(),
            isMock: pos?.coords?.isMock === true || pos?.mocked === true,
          }
          setGpsFix(fix)
          setGpsGate({ open: false, status: 'sharing' })
          resolve(fix)
        } else {
          setGpsFix(null)
          setGpsGate({ open: true, status: 'unavailable' })
          resolve(null)
        }
      },
      (err) => {
        setGpsFix(null)
        setGpsGate({ open: true, status: err?.code === 1 ? 'denied' : 'unavailable' })
        resolve(null)
      },
      CHECKIN_GEO_OPTIONS,
    )
  }), [])

  // Pre-verify Location Services on personal phone check-in (skipped while `?site=` is verifying,
  // when a Workplace Display QR pass is active, or when an active field shift is open).
  useEffect(() => {
    if (siteLoading || site?.pass) {
      return
    }
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('site')) {
      return
    }
    if (activeSession && !entryOverride) {
      return
    }
    void requestLiveLocationFix()
  }, [siteLoading, site?.pass, activeSession, entryOverride, requestLiveLocationFix])

  /** The server refused an expired pass or expired display: forget it and ask for a new scan. */
  const passExpired = (err) => {
    const code = err?.data?.code
    if (code !== 'site-expired' && code !== 'site-display-expired') return false
    clearPass()
    setSite(null)
    setSiteProblem(err.message)
    setStep(STEP.staffId)
    return true
  }

  // Camera / scanner state
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const [cameraState, setCameraState] = useState('idle') // idle|requesting|active|scanning|error
  const [cameraError, setCameraError] = useState(null)

  const stopStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
  }, [])

  const startCamera = useCallback(async () => {
    stopStream()
    setCameraError(null)
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraState('error')
      setCameraError('unavailable')
      return
    }
    setCameraState('requesting')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user' },
        audio: false,
      })
      streamRef.current = stream
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => {})
      }
      setCameraState('active')
    } catch (err) {
      stopStream()
      setCameraState('error')
      setCameraError(
        err?.name === 'NotAllowedError' || err?.name === 'SecurityError'
          ? 'denied'
          : 'unavailable',
      )
    }
  }, [stopStream])

  // Run the camera only while on the scan step.
  useEffect(() => {
    if (step === STEP.scan && cameraState === 'idle') {
      startCamera()
    }
    if (step !== STEP.scan) {
      stopStream()
    }
    return stopStream
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step])

  const executeLookup = async (targetId, knownFix = null) => {
    const trimmed = String(targetId ?? '').trim()
    if (!trimmed || loading || siteLoading) return
    setLoading(true)
    setError(null)
    try {
      if (!site?.pass) {
        const currentFix = knownFix || (gpsFix && Date.now() - gpsFix.at < GPS_FRESH_MS ? gpsFix : null)
        const verifiedFix = currentFix || await requestLiveLocationFix()
        if (!verifiedFix) {
          pendingLookupIdRef.current = trimmed
          return
        }
      }
      pendingLookupIdRef.current = null
      const found = await lookupEmployee(trimmed, site?.pass ?? null)
      if (found.blockedReason) {
        setError(found.blockedReason)
        return
      }
      setBranchContext(null)
      setSelectedShopId('')
      setSelectedShopMeta(null)
      setBranchVerification(null)
      if (!site?.pass) {
        let ctx = null
        try {
          ctx = await fetchBranchContext(found.staffId, null)
        } catch {
          ctx = null
        }
        if (ctx && typeof ctx === 'object') {
          setBranchContext(ctx)
          const firstAssigned = ctx.assignedShops?.[0] ?? null
          setSelectedShopId(firstAssigned?.shopId ?? '')
          setSelectedShopMeta(firstAssigned)
        }
      }
      preloadFaceModels()
      setEmployee(found)
      setNextAction(found.nextAction)
      setAttemptsLeft(found.attemptsLeft)
      setLockedOut(false)
      setMismatch(false)
      setCameraState('idle')
      setStep(STEP.scan)
    } catch (err) {
      if (!passExpired(err)) setError(err?.message ?? 'Unable to find that Staff ID.')
    } finally {
      setLoading(false)
    }
  }

  const handleLookup = () => executeLookup(staffId)

  const handleGpsRecovered = (pos) => {
    const fix = {
      coords: pos.coords,
      at: Date.now(),
      isMock: pos?.coords?.isMock === true || pos?.mocked === true,
    }
    setGpsFix(fix)
    setGpsGate({ open: false, status: 'sharing' })
    const waitingId = pendingLookupIdRef.current
    if (waitingId) {
      pendingLookupIdRef.current = null
      void executeLookup(waitingId, fix)
    }
  }

  const handleQrVerified = (pass) => {
    setSite(pass)
    setSiteProblem(null)
    setError(null)
    setBranchContext(null)
    setBranchVerification(null)
    setGpsGate({ open: false, status: 'sharing' })
    setShowQrScanner(false)
  }

  const requiresBranchVerify = Boolean(!site?.pass && branchContext?.requiresBranchVerification === true)
  const isBranchVerified =
    !requiresBranchVerify ||
    (Boolean(selectedShopId) &&
      branchVerification?.status === 'verified' &&
      (!branchVerification.shopId || branchVerification.shopId === selectedShopId))

  const handleSelectBranch = (nextShopId, nextShop = null) => {
    setSelectedShopId(nextShopId)
    setSelectedShopMeta(nextShop)
    setBranchVerification(null)
    setError(null)
  }

  const handleVerifyBranchLocation = async (arg1, arg2) => {
    const { shopId, manualShop, shopMeta } = resolveVerifyTarget(
      arg1,
      arg2,
      selectedShopId,
      selectedShopMeta,
    )
    if (!employee?.staffId || (!shopId && !manualShop) || branchVerifying) return
    setBranchVerifying(true)
    setError(null)
    try {
      const gps = await capturePhoneGps({ timeout: 12000 })
      if (!gps.ok) {
        setGpsFix(null)
        setGpsGate({ open: true, status: gps.status })
        setBranchVerification({
          status: 'rejected',
          code: 'gps-unavailable',
          shopId,
          shopName: manualShop?.shopName ?? shopMeta?.shopName ?? '',
          distanceM: null,
          permittedRadiusM: shopMeta?.geofenceRadius ?? branchContext?.defaultGeofenceRadius ?? 150,
          message: 'Phone GPS is turned off or blocked. Turn on Location Services and try again.',
        })
        return
      }
      setGpsFix({
        coords: {
          latitude: gps.fix.latitude,
          longitude: gps.fix.longitude,
          accuracy: gps.fix.accuracy,
        },
        at: Date.now(),
        isMock: gps.fix.isMock === true,
      })
      const res = await verifyAttendanceBranch({
        staffId: employee.staffId,
        shopId,
        manualShop,
        latitude: gps.fix.latitude,
        longitude: gps.fix.longitude,
        accuracy: gps.fix.accuracy,
        isMock: gps.fix.isMock === true,
        context: nextAction === 'check-out' ? 'check-out' : 'check-in',
      })
      const adopted = adoptVerifiedBranchResponse({
        res,
        fallbackShopId: shopId,
        fallbackMeta: shopMeta,
        manualShop,
        companyId: branchContext?.companyId || employee.companyId || '',
        defaultRadius: branchContext?.defaultGeofenceRadius ?? 150,
        fix: gps.fix,
      })
      if (adopted.shopId) {
        setSelectedShopId(adopted.shopId)
        setSelectedShopMeta(adopted.shopMeta)
        if (adopted.addedToAssignedShops) {
          setBranchContext((prev) =>
            prev
              ? {
                  ...prev,
                  assignedShops: mergeShopIntoAssignedList(prev.assignedShops, adopted.shopMeta),
                }
              : prev,
          )
        }
      }
      setBranchVerification(adopted.verification)
    } catch (err) {
      if (passExpired(err)) return
      setBranchVerification(
        toVerificationRejection(
          err,
          shopId,
          shopMeta?.geofenceRadius ?? branchContext?.defaultGeofenceRadius ?? 150,
        ),
      )
    } finally {
      setBranchVerifying(false)
    }
  }

  // Capture a frame and send it to the server for verification.
  const handleScan = async () => {
    const video = videoRef.current
    if (!video || !video.videoWidth || loading || branchVerifying) return
    if (requiresBranchVerify && !isBranchVerified) return

    const captured = captureFrame(video)

    setCameraState('scanning')
    setError(null)
    setMismatch(false)
    setLoading(true)
    try {
      let verifiedFix = gpsFix && Date.now() - gpsFix.at < GPS_FRESH_MS ? gpsFix : null
      if (!site?.pass && !verifiedFix) {
        verifiedFix = await requestLiveLocationFix()
        if (!verifiedFix) {
          setCameraState('active')
          return
        }
      }

      const branchFix = branchVerification?.fix ?? (verifiedFix?.coords
        ? {
            latitude: verifiedFix.coords.latitude,
            longitude: verifiedFix.coords.longitude,
            accuracy: verifiedFix.coords.accuracy ?? null,
            isMock: verifiedFix.isMock === true,
          }
        : null)

      // A photo without one clear face is turned away here and costs no attempt.
      const faceDescriptor = await describeFace(captured)
      const event = await recordAttendance({
        staffId: employee.staffId,
        faceImage: captured,
        faceDescriptor,
        sitePass: site?.pass ?? null,
        ...(requiresBranchVerify
          ? {
              shopId: selectedShopId,
              branchPass: branchVerification.branchPass,
              latitude: branchFix?.latitude,
              longitude: branchFix?.longitude,
              accuracy: branchFix?.accuracy ?? null,
              isMock: branchFix?.isMock === true,
              requireBranchVerification: true,
            }
          : {}),
      })
      stopStream()
      setCapturedPhoto(captured)
      // Field staff keep their tracking token on their own phone for outlet visits;
      // never start live field GPS tracking when checking in via a shared Workplace Display pass.
      const isSitePassCheckIn = Boolean(site?.pass) && event.type === 'check-in'
      if (!isSitePassCheckIn) {
        saveTrackingSession(event)
        if (event.type === 'check-in' && event.trackingToken && verifiedFix?.coords) {
          queueLocationPoint(verifiedFix.coords, new Date(), {
            isMock: verifiedFix.isMock === true,
          })
          void flushLocationQueue()
        }
      }
      setActiveSession(trackingSession())
      setEntryOverride(false)
      setResult(event)
      setStep(STEP.success)
    } catch (err) {
      setCameraState('active')
      if (passExpired(err)) return
      const message = err?.message ?? 'Verification failed. Please try again.'
      setError(message)
      // Surface an identity mismatch prominently so it cannot be missed.
      setMismatch(err?.data?.code === 'face-mismatch')
      if (err?.data?.lockedOut) setLockedOut(true)
      if (err?.data?.attemptsLeft != null) setAttemptsLeft(err.data.attemptsLeft)
    } finally {
      setLoading(false)
    }
  }

  const handleStartClockOut = () => {
    if (!activeSession?.staffId || loading) return
    setStaffId(activeSession.staffId)
    setError(null)
    setEntryOverride(true)
    void executeLookup(activeSession.staffId)
  }

  const handleInstallAction = async () => {
    if (canPromptInstall()) {
      const outcome = await promptInstall()
      if (outcome === 'accepted') {
        setStandalone(true)
        setShowInstallSteps(false)
      }
      return
    }
    setShowInstallSteps((prev) => !prev)
  }

  const handleEnableAlerts = async () => {
    if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return
    try {
      const perm = await Notification.requestPermission()
      setNotifPermission(perm)
    } catch { /* ignore */ }
  }

  const handleDone = () => {
    const currentSession = trackingSession()
    setBranchContext(null)
    setSelectedShopId('')
    setSelectedShopMeta(null)
    setBranchVerification(null)
    if (result?.type === 'check-in' && !site?.pass && currentSession) {
      setActiveSession(currentSession)
      setResult(null)
      setEmployee(null)
      setCapturedPhoto(null)
      setError(null)
      setEntryOverride(false)
      setStep(STEP.staffId)
      return
    }
    setEntryOverride(false)
    if (onBack) {
      onBack()
    } else {
      setResult(null)
      setEmployee(null)
      setCapturedPhoto(null)
      setStaffId('')
      setStep(STEP.staffId)
    }
  }

  const actionLabel = nextAction === 'check-out' ? 'Check Out' : 'Check In'
  const showActiveShift = Boolean(activeSession) && !siteLoading && !site?.pass && !entryOverride && step === STEP.staffId
  const showCheckInGate = Boolean(gpsGate.open) && !siteLoading && !site?.pass && !showQrScanner && (!activeSession || entryOverride)
  const verifiedBadgeCompany = SHARED_DISPLAY_COMPANIES_LABEL
  const verifiedBranchSummary = resolveVerifiedBranchSummary({
    branchVerification,
    selectedShopMeta,
    result,
  })

  return (
    <main className={`registration-page${step === STEP.staffId || step === STEP.scan ? ' checkin-entry' : ''}`}>
      <div className="registration-shell">
        <header className="registration-brand">
          <span className="registration-brand-mark" aria-hidden="true">
            WA
          </span>
          NexBridge Workforce
        </header>

        {showActiveShift && (
          <section className="card ce-card active-shift-card" aria-labelledby="active-shift-title">
            <AccraClock />
            <div className="active-shift-header">
              <span className="active-shift-badge">
                <span className="active-shift-dot" aria-hidden="true" />
                Active Field Shift
              </span>
              <span className="active-shift-staff-pill">{activeSession.staffId}</span>
            </div>

            <div>
              <h2 className="step-title" id="active-shift-title" style={{ marginBottom: 6 }}>
                {activeSession.fullName ? `${activeSession.fullName}` : `Shift Active (${activeSession.staffId})`}
              </h2>
              <p className="step-description" style={{ marginBottom: 0 }}>
                {activeSession.position ? `${activeSession.position} · ` : ''}
                You are clocked in on this phone. Do not close this browser tab until you clock out.
              </p>
            </div>

            <div className="active-shift-status-box" role="status">
              <strong>Live location active</strong>
              <span>Keep this app open in the background during your shift so your route and shop stays are recorded continuously.</span>
            </div>

            <div className="active-shift-actions">
              {activeSession.canRecordVisits !== false && (
                <a
                  className="btn btn-primary"
                  href="/visit"
                  onClick={() => markInternalNavigation()}
                >
                  Record a Shop Visit
                </a>
              )}
              <a
                className="btn btn-secondary"
                href="/verify-location"
                onClick={() => markInternalNavigation()}
              >
                Verify Branch Location
              </a>
              <a
                className="btn btn-secondary"
                href="/shop-location"
                onClick={() => markInternalNavigation()}
              >
                Set Shop GPS
              </a>
              <button
                type="button"
                className="btn btn-outline"
                onClick={handleStartClockOut}
                disabled={loading}
              >
                {loading ? 'Opening Clock Out…' : 'Clock Out'}
              </button>
            </div>

            {!standalone && (
              <div className="active-shift-pwa-tip" role="region" aria-label="Background tracking setup">
                <div>
                  <strong>Keep live tracking reliable in the background</strong>
                  <p style={{ marginTop: 4 }}>
                    Install the app to your Home Screen and enable shift alerts so Android/iPhone keeps your shift active while your screen is locked.
                  </p>
                </div>
                <div className="active-shift-tip-actions">
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={handleInstallAction}
                  >
                    {canPromptInstall() ? 'Install App' : 'Install App / Add to Home Screen'}
                  </button>
                  {notifPermission !== 'granted' && notifPermission !== 'unsupported' && (
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleEnableAlerts}
                    >
                      Enable Shift Alerts
                    </button>
                  )}
                </div>
                {notifPermission === 'granted' && (
                  <span className="active-shift-alerts-ok">✓ Shift alerts enabled</span>
                )}
                {showInstallSteps && (
                  <p className="active-shift-install-steps">
                    {isIos()
                      ? 'On iPhone Safari: tap Share at the bottom of the screen, then tap "Add to Home Screen".'
                      : 'In Chrome: tap the ⋮ menu at the top-right, then tap "Install app" or "Add to Home screen".'}
                  </p>
                )}
              </div>
            )}

            <button
              type="button"
              className="loc-help-trigger"
              onClick={() => setShowTutorialModal(true)}
            >
              <span className="loc-help-trigger-play" aria-hidden="true">▶</span>
              <span>How to enable location (1-min video)</span>
            </button>

            <button
              type="button"
              className="active-shift-switch-btn"
              onClick={() => {
                setStaffId('')
                setError(null)
                setEntryOverride(true)
              }}
            >
              Someone else clocking in on this phone?
            </button>
          </section>
        )}

        {step === STEP.staffId && !showActiveShift && (
          <section className="card ce-card" aria-labelledby="ce-title">
            <AccraClock />
            <ol className="ce-steps" aria-label="Steps">
              {ENTRY_STEPS.map((label, i) => (
                <li key={label} className={i === 0 ? 'is-current' : ''} aria-current={i === 0 ? 'step' : undefined}>
                  <span aria-hidden="true">{i + 1}</span>{label}
                </li>
              ))}
            </ol>
            <h2 className="step-title" id="ce-title">Enter your Staff ID</h2>
            <p className="step-description">
              Use the ID you got at registration. Next, look at the camera to
              clock in or out.
            </p>

            {siteLoading && (
              <p className="site-banner is-loading" role="status">
                <span className="btn-spinner" aria-hidden="true" />
                <span>Verifying workplace QR code…</span>
              </p>
            )}
            {site?.pass && !siteLoading && (
              <p className="site-banner is-verified" role="status">
                <span className="site-verified-check" aria-hidden="true">✓</span>
                <span>
                  Workplace verified: <strong>{site.siteName}</strong> ({verifiedBadgeCompany})
                </span>
              </p>
            )}
            {siteProblem && !siteLoading && (
              <p className="site-banner is-problem" role="alert">
                <span aria-hidden="true">!</span>
                <span>{siteProblem}</span>
              </p>
            )}

            {!site?.pass && !siteLoading && (
              <button
                type="button"
                className="qr-scan-trigger"
                onClick={() => setShowQrScanner(true)}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <rect x="3" y="3" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
                  <rect x="14" y="3" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
                  <rect x="3" y="14" width="7" height="7" rx="1.5" stroke="currentColor" strokeWidth="2" />
                  <path d="M14 14h3v3h-3zM18 18h3v3h-3zM18 14h3M14 18v3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
                <span>Scan Workplace QR Code</span>
              </button>
            )}

            <div className="form-field">
              <label className="form-label" htmlFor="field-staffId">
                Staff ID
              </label>
              <input
                id="field-staffId"
                className={`form-input ce-input ${error ? 'has-error' : ''}`}
                type="text"
                value={staffId}
                placeholder="e.g. RTL-0001"
                autoComplete="off"
                autoCapitalize="characters"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="go"
                aria-invalid={error ? true : undefined}
                onChange={(e) => setStaffId(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleLookup()}
              />
              {error && (
                <span className="field-error" role="alert">
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
                    <path d="M12 8v4M12 16h.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                  {error}
                </span>
              )}
            </div>

            <div className="step-actions">
              {activeSession && !site?.pass ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setError(null)
                    setEntryOverride(false)
                  }}
                >
                  Back to Active Shift
                </button>
              ) : !kiosk && (
                <button type="button" className="btn btn-secondary" onClick={onBack}>
                  Back
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleLookup}
                disabled={!staffId.trim() || loading || siteLoading}
              >
                {siteLoading ? (
                  <>
                    <span className="btn-spinner" aria-hidden="true" />
                    Verifying QR…
                  </>
                ) : loading ? (
                  <>
                    <span className="btn-spinner" aria-hidden="true" />
                    Checking…
                  </>
                ) : (
                  <>
                    Continue
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                      <path d="M5 12h14M13 6l6 6-6 6" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </>
                )}
              </button>
            </div>

            {!site?.pass && !siteLoading && (
              <a
                href="/register"
                className="loc-help-trigger"
                style={{ textDecoration: 'none' }}
                onClick={(e) => {
                  if (!onRegister || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return
                  e.preventDefault()
                  onRegister()
                }}
              >
                <span className="loc-help-trigger-play" aria-hidden="true">+</span>
                <span>First time here? Self-register for your Staff ID</span>
              </a>
            )}

            {!site?.pass && !siteLoading && (
              <button
                type="button"
                className="loc-help-trigger"
                onClick={() => setShowTutorialModal(true)}
              >
                <span className="loc-help-trigger-play" aria-hidden="true">▶</span>
                <span>How to enable location (1-min video)</span>
              </button>
            )}
          </section>
        )}

        {step === STEP.scan && employee && lockedOut && (
          <section className="card ce-card">
            <div className="face-mismatch" role="alert" style={{ marginTop: 0 }}>
              <span className="face-mismatch-icon" aria-hidden="true">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
                  <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
                  <path d="M15 9l-6 6M9 9l6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                </svg>
              </span>
              <div>
                <h3>Locked until tomorrow</h3>
                <p>
                  Face verification failed {MAX_FACE_ATTEMPTS} times for{' '}
                  <strong>{employee.fullName}</strong> ({employee.staffId}), so
                  this Staff ID cannot check in or out again today. HR has been
                  alerted. If you are {employee.fullName}, ask HR to record your
                  attendance.
                </p>
              </div>
            </div>
            <div className="step-actions">
              <button type="button" className="btn btn-primary" onClick={handleDone}>
                Done
              </button>
            </div>
          </section>
        )}

        {step === STEP.scan && employee && !lockedOut && (
          <section className="card ce-card">
            <p className="step-eyebrow">Attendance — {actionLabel}</p>
            <h2 className="step-title">Scan your face</h2>
            <p className="step-description">
              Center your face in the frame and hold still. We&apos;ll verify
              you to {actionLabel.toLowerCase()}.
            </p>

            {site?.pass && (
              <p className="site-banner is-verified" role="status">
                <span className="site-verified-check" aria-hidden="true">✓</span>
                <span>
                  Workplace verified: <strong>{site.siteName}</strong> ({verifiedBadgeCompany})
                </span>
              </p>
            )}

            {attemptsLeft !== null && attemptsLeft < MAX_FACE_ATTEMPTS && (
              <div className="attempts-notice" role="note">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M12 9v4M12 17h.01" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span>
                  <strong>{attemptsLeft}</strong> verification attempt
                  {attemptsLeft === 1 ? '' : 's'} left today. After {MAX_FACE_ATTEMPTS} failed attempts
                  this Staff ID is locked until tomorrow and HR is alerted.
                </span>
              </div>
            )}

            {nextAction === 'check-in' && employee.windowStatus === 'late' && (
              <div className="late-notice" role="note">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
                  <path d="M12 6v6l4 2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <span>
                  It&apos;s past 9:00 AM — this check-in will be recorded as
                  <strong> late coming</strong>.
                </span>
              </div>
            )}

            {requiresBranchVerify && (
              <BranchLocationVerifier
                companyId={branchContext?.companyId || employee.companyId || ''}
                assignedShops={branchContext?.assignedShops ?? []}
                defaultRadius={branchContext?.defaultGeofenceRadius ?? 150}
                selectedShopId={selectedShopId}
                selectedBranchMeta={selectedShopMeta}
                onSelectShop={handleSelectBranch}
                verification={branchVerification}
                verifying={branchVerifying}
                onVerify={handleVerifyBranchLocation}
                onNeedLocationHelp={() => setShowTutorialModal(true)}
                title={`Select Branch & Verify Location to ${actionLabel}`}
              />
            )}

            {cameraState === 'error' ? (
              <div className="camera-error" role="alert">
                <span className="error-icon" aria-hidden="true">
                  <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
                    <rect x="1" y="5" width="15" height="14" rx="2" stroke="currentColor" strokeWidth="2" />
                    <path d="M23 7l-7 5 7 5V7z" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                    <path d="M2 2l20 20" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </span>
                <h3>{cameraError === 'denied' ? 'Camera permission denied' : 'Camera unavailable'}</h3>
                <p>
                  {cameraError === 'denied'
                    ? 'Face verification is required for attendance. Please allow camera access and try again.'
                    : 'We could not access a camera on this device.'}
                </p>
                <button type="button" className="btn btn-outline" onClick={startCamera}>
                  Try Again
                </button>
              </div>
            ) : (
              <div className={`scanner-frame ${cameraState === 'scanning' ? 'is-scanning' : ''}`}>
                <video ref={videoRef} playsInline muted autoPlay />
                {cameraState === 'requesting' && (
                  <div className="camera-placeholder">
                    <span className="btn-spinner" aria-hidden="true" />
                    Requesting camera permission…
                  </div>
                )}
                {(cameraState === 'active' || cameraState === 'scanning') && (
                  <>
                    <div className="scanner-corners" aria-hidden="true" />
                    {cameraState === 'scanning' && (
                      <>
                        <div className="scan-line" aria-hidden="true" />
                        <div className="scan-status" role="status">
                          <span className="btn-spinner" aria-hidden="true" />
                          Verifying your face…
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>
            )}

            {mismatch && (
              <div className="face-mismatch" role="alert">
                <span className="face-mismatch-icon" aria-hidden="true">
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none">
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
                    <path d="M15 9l-6 6M9 9l6 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </span>
                <div>
                  <h3>Face does not match this Staff ID</h3>
                  <p>
                    The scanned face does not match the photo registered to{' '}
                    <strong>{employee.staffId}</strong>. You can only check in
                    or out with your own registered face.
                  </p>
                </div>
              </div>
            )}

            {error && cameraState !== 'error' && !mismatch && (
              <div className="submit-error" role="alert" style={{ marginTop: 16 }}>
                <span>{error}</span>
              </div>
            )}

            <div className="step-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setMismatch(false)
                  setError(null)
                  if (activeSession && !site?.pass && employee?.staffId === activeSession.staffId) {
                    setEntryOverride(false)
                  }
                  setStep(STEP.staffId)
                }}
                disabled={loading}
              >
                Back
              </button>
              {cameraState === 'active' && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleScan}
                  disabled={loading || branchVerifying || !isBranchVerified}
                >
                  Scan &amp; {actionLabel}
                </button>
              )}
            </div>
          </section>
        )}

        {step === STEP.success && result && employee && (
          <section className="card success-card">
            <div className="success-icon" aria-hidden="true">
              <svg width="38" height="38" viewBox="0 0 24 24" fill="none">
                <path d="M4 12.5l5 5L20 6.5" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
            <h2 className="step-title">
              {result.type === 'check-in' ? 'Checked In' : 'Checked Out'}
            </h2>
            <p className="step-description" style={{ marginBottom: 0 }}>
              {result.type === 'check-in'
                ? 'Face verified. Have a great day at work.'
                : 'Face verified. Thank you, see you next time.'}
            </p>

            {verifiedBranchSummary && (
              <p className="site-banner is-verified" role="status" style={{ marginTop: 12, marginBottom: 0 }}>
                <span className="site-verified-check" aria-hidden="true">✓</span>
                <span>
                  {verifiedBranchSummary.locationCapturedForHr
                    ? `Verified branch: ${verifiedBranchSummary.shopName} (GPS sent to HR for confirmation)`
                    : `Verified branch: ${verifiedBranchSummary.shopName}${verifiedBranchSummary.distanceM != null ? ` (${Math.round(verifiedBranchSummary.distanceM)}m)` : ''}`}
                </span>
              </p>
            )}

            <div className="verified-employee">
              <img
                className="verified-photo"
                src={capturedPhoto}
                alt={`${employee.fullName} at this scan`}
              />
              <div className="success-details" style={{ margin: 0, flex: 1 }}>
                <div className="success-row">
                  <span className="review-label">Employee</span>
                  <span className="review-value">{employee.fullName}</span>
                </div>
                <div className="success-row">
                  <span className="review-label">Staff ID</span>
                  <span className="review-value staff-id-value">{employee.staffId}</span>
                </div>
                <div className="success-row">
                  <span className="review-label">Company</span>
                  <span className="review-value">{employee.companyName}</span>
                </div>
                <div className="success-row">
                  <span className="review-label">Position</span>
                  <span className="review-value">{result.position}</span>
                </div>
                <div className="success-row">
                  <span className="review-label">Time</span>
                  <span className="review-value">{new Date(result.time).toLocaleString()}</span>
                </div>
                <div className="success-row">
                  <span className="review-label">Status</span>
                  {result.status === 'late' ? (
                    <span className="status-badge status-late">LATE</span>
                  ) : (
                    <span className="status-badge">ON TIME</span>
                  )}
                </div>
              </div>
            </div>

            <p className="success-message">
              {result.type === 'check-in'
                ? result.status === 'late'
                  ? 'You are checked in and marked as late coming (after 9:00 AM). Keep this app open in the background during your shift. You can check out between 5:00 and 7:00 PM.'
                  : 'You are checked in. Keep this app open in the background during your shift. You can check out between 5:00 and 7:00 PM.'
                : 'You are checked out. Your attendance for today is complete.'}
            </p>

            <div className="success-actions">
              {result.type === 'check-in' && !site?.pass && result.trackingToken && trackingSession()?.canRecordVisits && (
                <a className="btn btn-secondary" href="/visit" onClick={() => markInternalNavigation()}>Record a visit</a>
              )}
              {result.type === 'check-in' && !site?.pass && result.trackingToken && (
                <a className="btn btn-secondary" href="/verify-location" onClick={() => markInternalNavigation()}>Verify Branch Location</a>
              )}
              {result.type === 'check-in' && !site?.pass && result.trackingToken && (
                <a className="btn btn-secondary" href="/shop-location" onClick={() => markInternalNavigation()}>Set a shop&apos;s location</a>
              )}
              <button type="button" className="btn btn-primary" onClick={handleDone}>
                Done
              </button>
            </div>
          </section>
        )}
      </div>

      {showQrScanner && !site?.pass && (
        <WorkplaceQrScannerModal
          onVerified={handleQrVerified}
          onClose={() => setShowQrScanner(false)}
        />
      )}

      <LocationGateModal
        open={showCheckInGate}
        mode="check-in"
        status={gpsGate.status}
        staffName={employee?.fullName}
        staffId={employee?.staffId || staffId.trim().toUpperCase()}
        actionLabel={actionLabel}
        onRecovered={handleGpsRecovered}
      />

      {!site?.pass && (
        <LocationTutorialModal
          open={showTutorialModal}
          onClose={() => setShowTutorialModal(false)}
        />
      )}
    </main>
  )
}
