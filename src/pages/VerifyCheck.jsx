import { useCallback, useEffect, useRef, useState } from 'react'
import BranchLocationVerifier from '../components/tracking/BranchLocationVerifier'
import LocationGateModal from '../components/tracking/LocationGateModal'
import { LocationTutorialModal } from '../components/tracking/LocationTutorialVideo'
import {
  adoptVerifiedBranchResponse,
  resolveVerifyTarget,
  toVerificationRejection,
  verifySmsBranchWithManualShop,
} from '../services/branchVerificationService'
import { describeFace, preloadFaceModels } from '../services/faceRecognition'
import {
  flushLocationQueue,
  markInternalNavigation,
  queueLocationPoint,
} from '../services/locationTrackingService'
import {
  fetchVerificationCheck,
  pingVerificationLocation,
  submitVerificationCheck,
} from '../services/verificationService'
import { trackingSession } from '../services/visitService'
import { captureFrame } from '../utils/captureFrame'
import '../styles/registration.css'

const VERIFY_GEO_OPTIONS = {
  enableHighAccuracy: true,
  maximumAge: 0,
  timeout: 12000,
}

const RESULT_TEXT = {
  verified: { title: 'Check complete', body: 'Thank you. Your attendance check and live location have been recorded.' },
  'outside-shop': { title: 'Check recorded', body: 'Your live location was outside your assigned shop radius. HR will review this check.' },
  'outside-branch-radius': { title: 'Check recorded', body: 'Your live location was outside the permitted branch radius. HR will review this check.' },
  'gps-unavailable': { title: 'Check recorded', body: 'Your location could not be read. HR will review this check.' },
  'failed-face': { title: 'Check recorded', body: 'Your face did not match your registered photo. HR will review this check.' },
}

/** Request fresh high-accuracy GPS coordinates (`maximumAge: 0, timeout: 12000`). */
function requestFreshPosition() {
  return new Promise((resolve) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation?.getCurrentPosition) {
      resolve({ ok: false, status: 'unsupported' })
      return
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const coords = pos?.coords
        if (Number.isFinite(coords?.latitude) && Number.isFinite(coords?.longitude)) {
          resolve({
            ok: true,
            fix: {
              latitude: coords.latitude,
              longitude: coords.longitude,
              accuracy: coords.accuracy ?? null,
              isMock: coords?.isMock === true || pos?.mocked === true,
            },
          })
        } else {
          resolve({ ok: false, status: 'unavailable' })
        }
      },
      (err) => {
        resolve({
          ok: false,
          status: err?.code === 1 ? 'denied' : 'unavailable',
        })
      },
      VERIFY_GEO_OPTIONS,
    )
  })
}

/**
 * The page an SMS link opens (`/verify/:token`):
 * Immediately acquires fresh GPS and pings `/verify/:token/ping` (without spending
 * the token) so HR sees the worker's live coordinates right away, supports branch
 * selection + GPS radius verification when `check.companyId` or `check.assignedShops`
 * is present, gates submission with `LocationGateModal` if GPS is off/denied, and
 * submits face + live GPS + verified `shopId`.
 */
export default function VerifyCheck({ token }) {
  const [check, setCheck] = useState(null)
  const [closed, setClosed] = useState('')
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [cameraReady, setCameraReady] = useState(false)
  const [liveFix, setLiveFix] = useState(null)
  const [gpsGate, setGpsGate] = useState({ open: false, status: 'unavailable' })
  const [showTutorialModal, setShowTutorialModal] = useState(false)

  const [selectedShopId, setSelectedShopId] = useState('')
  const [selectedShopMeta, setSelectedShopMeta] = useState(null)
  const [verifiedManualShop, setVerifiedManualShop] = useState(null)
  const [branchVerification, setBranchVerification] = useState(null)
  const [branchVerifying, setBranchVerifying] = useState(false)

  const videoRef = useRef(null)
  const streamRef = useRef(null)

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((track) => track.stop())
    streamRef.current = null
  }, [])

  const recordLivePing = useCallback((fix) => {
    if (!fix || !Number.isFinite(fix.latitude) || !Number.isFinite(fix.longitude)) return
    setLiveFix({ ...fix, at: Date.now() })
    setGpsGate({ open: false, status: 'sharing' })
    // Fire non-blocking live location ping to `/verify/:token/ping` without spending the token.
    pingVerificationLocation(token, fix).catch(() => {})
    if (trackingSession()) {
      queueLocationPoint(fix, new Date(), { isMock: fix.isMock === true })
      void flushLocationQueue()
    }
  }, [token])

  useEffect(() => {
    fetchVerificationCheck(token)
      .then((data) => {
        setCheck(data)
        const firstAssigned = data?.assignedShops?.[0] ?? null
        if (firstAssigned?.shopId) {
          setSelectedShopId(firstAssigned.shopId)
          setSelectedShopMeta(firstAssigned)
        }
      })
      .catch((failure) => setClosed(failure.message))
  }, [token])

  // Immediately acquire live GPS as soon as the open check metadata loads.
  useEffect(() => {
    if (!check || closed || result) return undefined
    let cancelled = false
    requestFreshPosition().then((gps) => {
      if (cancelled) return
      if (gps.ok) {
        recordLivePing(gps.fix)
      } else if (check.gpsRequired !== false) {
        setGpsGate({ open: true, status: gps.status })
      }
    })
    return () => {
      cancelled = true
    }
  }, [check, closed, result, recordLivePing])

  const faceRequired = check?.faceRequired
  useEffect(() => {
    if (!faceRequired || result || closed) return undefined
    preloadFaceModels()
    let active = true
    navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'user' }, audio: false })
      .then(async (stream) => {
        if (!active) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        streamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          await videoRef.current.play().catch(() => {})
        }
        setCameraReady(true)
      })
      .catch(() => setError('Please allow camera access and reload this page.'))
    return () => {
      active = false
      stopCamera()
    }
  }, [faceRequired, result, closed, stopCamera])

  const handleLocationRecovered = useCallback((pos) => {
    const coords = pos?.coords
    if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) return
    recordLivePing({
      latitude: coords.latitude,
      longitude: coords.longitude,
      accuracy: coords.accuracy ?? null,
      isMock: coords?.isMock === true || pos?.mocked === true,
    })
  }, [recordLivePing])

  const handleSelectShop = (nextShopId, nextShop = null) => {
    setSelectedShopId(nextShopId)
    setSelectedShopMeta(nextShop)
    setVerifiedManualShop(null)
    setBranchVerification(null)
    setError('')
  }

  const handleVerifyBranch = async (arg1, arg2) => {
    const target = resolveVerifyTarget(arg1, arg2, selectedShopId, selectedShopMeta)
    if ((!target.shopId && !target.manualShop) || branchVerifying) return
    setBranchVerifying(true)
    setError('')
    try {
      const freshGps = await requestFreshPosition()
      if (!freshGps.ok) {
        if (check?.gpsRequired !== false) {
          setGpsGate({ open: true, status: freshGps.status })
        }
        setBranchVerification({
          status: 'rejected',
          code: 'gps-unavailable',
          shopId: target.shopId,
          shopName: target.manualShop?.shopName ?? target.shopMeta?.shopName ?? '',
          distanceM: null,
          permittedRadiusM: target.shopMeta?.geofenceRadius ?? check?.defaultGeofenceRadius ?? 150,
          message: 'Phone GPS is turned off or blocked. Turn on Location Services and try again.',
        })
        return
      }

      setLiveFix({ ...freshGps.fix, at: Date.now() })
      if (trackingSession()) {
        queueLocationPoint(freshGps.fix, new Date(), { isMock: freshGps.fix.isMock === true })
        void flushLocationQueue()
      }

      const res = target.manualShop
        ? await verifySmsBranchWithManualShop(token, {
            ...freshGps.fix,
            manualShop: target.manualShop,
          })
        : await pingVerificationLocation(token, {
            ...freshGps.fix,
            shopId: target.shopId,
          })
      const adopted = adoptVerifiedBranchResponse({
        res,
        fallbackShopId: target.shopId,
        fallbackMeta: target.shopMeta,
        manualShop: target.manualShop,
        companyId: check?.companyId || '',
        defaultRadius: check?.defaultGeofenceRadius ?? 150,
        fix: freshGps.fix,
      })
      if (adopted.shopId) {
        setSelectedShopId(adopted.shopId)
        setSelectedShopMeta(adopted.shopMeta)
        setVerifiedManualShop(null)
      } else if (target.manualShop) {
        setVerifiedManualShop(target.manualShop)
      }
      setBranchVerification(adopted.verification)
    } catch (failure) {
      if (failure.status === 410) {
        setClosed(failure.message)
      } else {
        setBranchVerification(
          toVerificationRejection(
            failure,
            target.shopId,
            target.shopMeta?.geofenceRadius ?? check?.defaultGeofenceRadius ?? 150,
          ),
        )
      }
    } finally {
      setBranchVerifying(false)
    }
  }

  // Employees verify only at their assigned shops (no directory, no manual entry).
  const hasBranchSelector = Boolean(check?.assignedShops?.length)
  const isBranchReady =
    !hasBranchSelector ||
    (branchVerification?.status === 'verified' &&
      ((Boolean(selectedShopId) &&
        (!branchVerification.shopId || branchVerification.shopId === selectedShopId)) ||
        Boolean(verifiedManualShop)))

  const submit = async () => {
    if (busy || !check) return
    if (hasBranchSelector && !isBranchReady) return
    setBusy(true)
    setError('')
    try {
      const gpsRequired = check.gpsRequired !== false
      let activeFix = null
      if (branchVerification?.status === 'verified' && branchVerification?.fix) {
        activeFix = branchVerification.fix
      } else {
        const freshGps = await requestFreshPosition()
        if (!freshGps.ok && gpsRequired) {
          setGpsGate({ open: true, status: freshGps.status })
          return
        }
        activeFix = freshGps.ok ? freshGps.fix : null
      }

      if (activeFix && trackingSession()) {
        queueLocationPoint(activeFix, new Date(), { isMock: activeFix.isMock === true })
        void flushLocationQueue()
      }

      const faceImage = faceRequired ? captureFrame(videoRef.current) : undefined
      const faceDescriptor = faceImage ? await describeFace(faceImage) : undefined

      const payload = {
        faceImage,
        faceDescriptor,
        ...(activeFix
          ? {
              latitude: activeFix.latitude,
              longitude: activeFix.longitude,
              accuracy: activeFix.accuracy,
              isMock: activeFix.isMock === true,
            }
          : {}),
        ...(hasBranchSelector && selectedShopId
          ? {
              shopId: selectedShopId,
              requireWithinRadius: Boolean(selectedShopId),
            }
          : hasBranchSelector && verifiedManualShop
            ? {
                manualShop: verifiedManualShop,
                requireWithinRadius: true,
              }
            : {}),
      }

      const response = await submitVerificationCheck(token, payload)
      stopCamera()
      setResult(response.result)
    } catch (failure) {
      if (failure.status === 410) setClosed(failure.message)
      else setError(failure.message)
    } finally {
      setBusy(false)
    }
  }

  const message = result && (RESULT_TEXT[result] ?? RESULT_TEXT.verified)
  const totalChecks = check?.checksPerDay ?? 3
  const showLocationGate = Boolean(gpsGate.open && check && !closed && !result && check.gpsRequired !== false)

  return (
    <main className="registration-page">
      <div className="registration-shell">
        <header className="registration-brand">
          <span className="registration-brand-mark" aria-hidden="true">NB</span>
          NexBridge Workforce
        </header>
        <section className="card">
          {closed && (
            <>
              <h2 className="step-title">Link closed</h2>
              <p className="step-description">{closed}</p>
              <div className="step-actions">
                <a className="btn btn-secondary" href="/attendance" onClick={() => markInternalNavigation()}>
                  Back to Attendance
                </a>
              </div>
            </>
          )}
          {!closed && !check && <p className="step-description" role="status">Opening your check…</p>}
          {message && (
            <>
              <h2 className="step-title">{message.title}</h2>
              <p className="step-description">{message.body}</p>
              {result === 'gps-unavailable' && (
                <button
                  type="button"
                  className="loc-help-trigger is-alert"
                  onClick={() => setShowTutorialModal(true)}
                >
                  <span className="loc-help-trigger-play" aria-hidden="true">▶</span>
                  <span>Watch 1-min location setup video</span>
                </button>
              )}
              <div className="step-actions">
                <a className="btn btn-primary" href="/attendance" onClick={() => markInternalNavigation()}>
                  Back to Active Shift
                </a>
              </div>
            </>
          )}
          {check && !closed && !message && (
            <>
              <p className="step-eyebrow">Attendance check {check.verificationNumber} of {totalChecks}</p>
              <h2 className="step-title">{check.fullName}</h2>
              <p className="step-description">
                {faceRequired ? 'Center your face in the frame. ' : ''}
                {check.gpsRequired !== false ? 'Your live GPS location is captured immediately for HR verification.' : ''}
              </p>
              {liveFix && (
                <p className="site-banner is-verified" role="status" style={{ marginBottom: 14 }}>
                  <span className="site-verified-check" aria-hidden="true">✓</span>
                  <span>
                    Live GPS location captured
                    {liveFix.accuracy != null ? ` (±${Math.round(liveFix.accuracy)} m)` : ''}
                  </span>
                </p>
              )}
              {hasBranchSelector && (
                <BranchLocationVerifier
                  companyId={check.companyId || ''}
                  assignedShops={check.assignedShops ?? []}
                  defaultRadius={check.defaultGeofenceRadius ?? 150}
                  selectedShopId={selectedShopId}
                  selectedBranchMeta={selectedShopMeta}
                  onSelectShop={handleSelectShop}
                  verification={branchVerification}
                  verifying={branchVerifying}
                  onVerify={handleVerifyBranch}
                  onNeedLocationHelp={() => setShowTutorialModal(true)}
                  title="Select Your Shop & Verify Location"
                  assignedOnly
                />
              )}
              {faceRequired && (
                <div className="scanner-frame">
                  <video ref={videoRef} playsInline muted autoPlay />
                </div>
              )}
              {error && <div className="submit-error" role="alert" style={{ marginTop: 16 }}><span>{error}</span></div>}
              <div className="step-actions">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={submit}
                  disabled={busy || branchVerifying || (faceRequired && !cameraReady) || !isBranchReady}
                >
                  {busy ? 'Checking…' : 'Complete check'}
                </button>
              </div>
              {check.gpsRequired !== false && (
                <button
                  type="button"
                  className="loc-help-trigger"
                  onClick={() => setShowTutorialModal(true)}
                >
                  <span className="loc-help-trigger-play" aria-hidden="true">▶</span>
                  <span>Watch 1-min location setup video</span>
                </button>
              )}
            </>
          )}
        </section>
      </div>

      <LocationGateModal
        open={showLocationGate}
        mode="check-in"
        context="checkin"
        status={gpsGate.status}
        staffName={check?.fullName}
        actionLabel="Complete check"
        onRecovered={handleLocationRecovered}
        onRetry={handleLocationRecovered}
      />

      <LocationTutorialModal
        open={showTutorialModal}
        onClose={() => setShowTutorialModal(false)}
      />
    </main>
  )
}
