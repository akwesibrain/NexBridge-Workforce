import { useCallback, useEffect, useRef, useState } from 'react'
import BranchLocationVerifier from '../components/tracking/BranchLocationVerifier'
import { LocationTutorialModal } from '../components/tracking/LocationTutorialVideo'
import {
  adoptVerifiedBranchResponse,
  capturePhoneGps,
  resolveVerifyTarget,
  toVerificationRejection,
  verifyTrackingBranch,
} from '../services/branchVerificationService'
import { describeFace, preloadFaceModels } from '../services/faceRecognition'
import { getVisitsToday, recordVisit, trackingSession } from '../services/visitService'
import { captureFrame } from '../utils/captureFrame'
import '../styles/registration.css'

const OTHER = '__other__'
const CLOCKED_OUT = 'You have clocked out. Visits can only be recorded while you are clocked in.'

/** The phone's location, or null if it is refused or takes too long. */
function currentLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { resolve(null); return }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude, accuracy: pos.coords.accuracy }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 },
    )
  })
}

function distanceText(m) {
  if (m == null) return null
  return m < 1000 ? `${Math.round(m / 10) * 10 || m} m` : `${(m / 1000).toFixed(1)} km`
}

/**
 * A Sales Representative or Supervisor records an outlet visit on the phone
 * they clocked in with: choose the outlet (assigned shop, searched company
 * branch, or Other outlet), verify GPS within the branch radius, scan face, save.
 */
export default function RecordVisit() {
  const [session] = useState(() => trackingSession())
  const [today, setToday] = useState(null)
  const [choice, setChoice] = useState('')
  const [selectedShopMeta, setSelectedShopMeta] = useState(null)
  const [branchVerification, setBranchVerification] = useState(null)
  const [verifyingBranch, setVerifyingBranch] = useState(false)
  const [outlet, setOutlet] = useState({ name: '', town: '' })
  const [closed, setClosed] = useState(session ? '' : 'Clock in first. Visits can only be recorded while you are clocked in.')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(null)
  const [busy, setBusy] = useState(false)
  const [cameraOn, setCameraOn] = useState(false)
  const [showTutorialModal, setShowTutorialModal] = useState(false)
  const videoRef = useRef(null)
  const streamRef = useRef(null)

  const stopCamera = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    setCameraOn(false)
  }, [])

  const load = useCallback(() => {
    getVisitsToday()
      .then((data) => {
        setToday(data)
        setChoice((c) => {
          if (c) return c
          const initial = data.shops?.find((s) => !s.visited) || data.shops?.[0] || null
          if (initial) {
            setSelectedShopMeta(initial)
            return initial.shopId
          }
          return OTHER
        })
      })
      .catch((failure) => {
        if (failure.data?.code === 'session_closed' || failure.data?.code === 'invalid_token') setClosed(CLOCKED_OUT)
        else setError(failure.message)
      })
  }, [])

  useEffect(() => {
    if (!session) return undefined
    preloadFaceModels()
    load()
    return stopCamera
  }, [session, load, stopCamera])

  const handleSelectDirectoryShop = (shopId, shopObj = null) => {
    setChoice(shopId)
    setSelectedShopMeta(shopObj ?? today?.shops?.find((s) => s.shopId === shopId) ?? null)
    setBranchVerification(null)
    setError('')
    setSaved(null)
    stopCamera()
  }

  const effectiveCompanyId = today?.companyId || session?.companyId || ''

  const handleVerifyBranch = async (arg1, arg2) => {
    const target = resolveVerifyTarget(
      arg1,
      arg2,
      choice === OTHER ? '' : choice,
      selectedShopMeta,
    )
    if (choice === OTHER || (!target.shopId && !target.manualShop) || verifyingBranch) return
    setVerifyingBranch(true)
    setError('')
    try {
      const gps = await capturePhoneGps({ timeout: 12000 })
      if (!gps.ok) {
        setBranchVerification({
          status: 'rejected',
          code: 'gps-unavailable',
          shopId: target.shopId,
          shopName: target.manualShop?.shopName ?? target.shopMeta?.shopName ?? '',
          distanceM: null,
          permittedRadiusM: target.shopMeta?.geofenceRadius ?? today?.defaultGeofenceRadius ?? 150,
          message: 'Phone GPS is turned off or blocked. Turn on Location Services and try again.',
        })
        return
      }
      const res = await verifyTrackingBranch({
        shopId: target.shopId,
        manualShop: target.manualShop,
        location: {
          latitude: gps.fix.latitude,
          longitude: gps.fix.longitude,
          accuracy: gps.fix.accuracy,
        },
      })
      const adopted = adoptVerifiedBranchResponse({
        res,
        fallbackShopId: target.shopId,
        fallbackMeta: target.shopMeta,
        manualShop: target.manualShop,
        companyId: effectiveCompanyId,
        defaultRadius: today?.defaultGeofenceRadius ?? 150,
        fix: gps.fix,
      })
      if (adopted.shopId) {
        setChoice(adopted.shopId)
        setSelectedShopMeta(adopted.shopMeta)
      }
      setBranchVerification(adopted.verification)
    } catch (failure) {
      if (failure.data?.code === 'session_closed' || failure.data?.code === 'invalid_token') {
        setClosed(CLOCKED_OUT)
        stopCamera()
      } else {
        setBranchVerification(
          toVerificationRejection(
            failure,
            target.shopId,
            target.shopMeta?.geofenceRadius ?? today?.defaultGeofenceRadius ?? 150,
          ),
        )
      }
    } finally {
      setVerifyingBranch(false)
    }
  }

  const startCamera = async () => {
    if (choice === OTHER && (outlet.name.trim().length < 2 || outlet.town.trim().length < 2)) {
      setError('Enter the outlet name and the town or area.')
      return
    }
    setError('')
    setSaved(null)
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' }, audio: false })
      streamRef.current = stream
      setCameraOn(true)
      requestAnimationFrame(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          videoRef.current.play().catch(() => {})
        }
      })
    } catch {
      setError('Allow the camera for this site, then try again.')
    }
  }

  const save = async () => {
    const video = videoRef.current
    if (busy || !video?.videoWidth) return
    if (choice === OTHER && (outlet.name.trim().length < 2 || outlet.town.trim().length < 2)) {
      setError('Enter the outlet name and the town or area.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const faceImage = captureFrame(video)
      const knownLocation = choice !== OTHER && branchVerification?.status === 'verified' && branchVerification?.fix
        ? {
            latitude: branchVerification.fix.latitude,
            longitude: branchVerification.fix.longitude,
            accuracy: branchVerification.fix.accuracy,
          }
        : null
      const [faceDescriptor, liveLoc] = await Promise.all([
        describeFace(faceImage),
        knownLocation ? Promise.resolve(knownLocation) : currentLocation(),
      ])
      const cleanOutlet = { name: outlet.name.trim(), town: outlet.town.trim() }
      const body = choice === OTHER
        ? { outlet: cleanOutlet, location: liveLoc, faceImage, faceDescriptor }
        : { shopId: choice, location: liveLoc, faceImage, faceDescriptor }
      const { visit } = await recordVisit(body)
      const place = choice === OTHER
        ? cleanOutlet.name
        : (branchVerification?.shopName ||
          selectedShopMeta?.shopName ||
          today?.shops?.find((s) => s.shopId === choice)?.shopName ||
          'the outlet')
      setSaved({ place, distance: distanceText(visit.distanceM), noLocation: visit.status === 'location-unavailable' })
      if (choice === OTHER) {
        setOutlet({ name: '', town: '' })
      }
      setBranchVerification(null)
      stopCamera()
      load()
    } catch (failure) {
      if (failure.data?.code === 'session_closed' || failure.data?.code === 'invalid_token') { setClosed(CLOCKED_OUT); stopCamera() }
      else setError(failure.message)
    } finally {
      setBusy(false)
    }
  }

  const selectedListedShop = choice !== OTHER
    ? (selectedShopMeta ?? today?.shops?.find((s) => s.shopId === choice) ?? null)
    : null
  // When `today.companyId` is returned by the backend, enforce radius verification on mapped branches before face scan.
  const requiresRadiusBeforeScan =
    choice !== OTHER &&
    Boolean(effectiveCompanyId) &&
    selectedListedShop?.hasLocation !== false
  const isRadiusBlocked =
    choice !== OTHER &&
    (branchVerification?.status === 'rejected' ||
      (requiresRadiusBeforeScan &&
        (branchVerification?.status !== 'verified' ||
          (branchVerification.shopId && branchVerification.shopId !== choice))))

  return (
    <main className="registration-page">
      <div className="registration-shell">
        <header className="registration-brand">
          <span className="registration-brand-mark" aria-hidden="true">NB</span>
          NexBridge Workforce
        </header>
        <section className="card">
          <p className="step-eyebrow">Field visits</p>
          <h2 className="step-title">Record a visit</h2>

          {closed && <p className="step-description" role="alert">{closed}</p>}
          {!closed && !today && !error && <p className="step-description" role="status">Loading your shops…</p>}

          {!closed && today && (
            <>
              <p className="step-description">
                Choose the outlet you are at, verify your location within the branch radius, then scan your face.
              </p>

              <fieldset className="form-grid" style={{ border: 0, padding: 0 }}>
                <legend className="form-label">Outlet</legend>
                {(today.shops ?? []).map((shop) => (
                  <label key={shop.shopId} className="form-field" style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                    <input
                      type="radio"
                      name="outlet"
                      value={shop.shopId}
                      checked={choice === shop.shopId}
                      onChange={() => handleSelectDirectoryShop(shop.shopId, shop)}
                    />
                    <span>{shop.shopName}{shop.visited ? ' ✓ visited' : ''}{shop.hasLocation ? '' : ' · GPS set on verify'}</span>
                  </label>
                ))}
                {choice && choice !== OTHER && !(today.shops ?? []).some((s) => s.shopId === choice) && selectedShopMeta?.shopName && (
                  <label className="form-field" style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                    <input
                      type="radio"
                      name="outlet"
                      value={choice}
                      checked
                      onChange={() => handleSelectDirectoryShop(choice, selectedShopMeta)}
                    />
                    <span>
                      {selectedShopMeta.shopName}
                      {selectedShopMeta.town ? ` (${selectedShopMeta.town})` : ''}
                      {selectedShopMeta.hasLocation === false ? ' · GPS set on verify' : ''}
                    </span>
                  </label>
                )}
                <label className="form-field" style={{ flexDirection: 'row', gap: 8, alignItems: 'center' }}>
                  <input
                    type="radio"
                    name="outlet"
                    value={OTHER}
                    checked={choice === OTHER}
                    onChange={() => {
                      setChoice(OTHER)
                      setBranchVerification(null)
                      setError('')
                      setSaved(null)
                      stopCamera()
                    }}
                  />
                  <span>Other outlet</span>
                </label>
              </fieldset>

              {choice !== OTHER && (
                <BranchLocationVerifier
                  companyId={effectiveCompanyId}
                  assignedShops={today.shops ?? []}
                  defaultRadius={today.defaultGeofenceRadius ?? 150}
                  selectedShopId={choice}
                  selectedBranchMeta={selectedShopMeta}
                  onSelectShop={handleSelectDirectoryShop}
                  verification={branchVerification}
                  verifying={verifyingBranch}
                  onVerify={handleVerifyBranch}
                  onNeedLocationHelp={() => setShowTutorialModal(true)}
                  title="Verify Branch Location"
                />
              )}

              {choice === OTHER && (
                <div className="form-grid">
                  <div className="form-field">
                    <label className="form-label" htmlFor="rv-name">
                      Outlet name <span className="required-tag">Required</span>
                    </label>
                    <input
                      id="rv-name"
                      className="form-input"
                      style={{ minHeight: 48, fontSize: 16 }}
                      placeholder="e.g. Mama Shop, Corner Supermarket"
                      autoComplete="off"
                      value={outlet.name}
                      onChange={(e) => {
                        setOutlet({ ...outlet, name: e.target.value })
                        if (error) setError('')
                        if (saved) setSaved(null)
                      }}
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label" htmlFor="rv-town">
                      Town or area <span className="required-tag">Required</span>
                    </label>
                    <input
                      id="rv-town"
                      className="form-input"
                      style={{ minHeight: 48, fontSize: 16 }}
                      placeholder="e.g. Osu, Spintex, Kumasi"
                      autoComplete="off"
                      value={outlet.town}
                      onChange={(e) => {
                        setOutlet({ ...outlet, town: e.target.value })
                        if (error) setError('')
                        if (saved) setSaved(null)
                      }}
                    />
                  </div>
                </div>
              )}

              {cameraOn && (
                <div className="scanner-frame">
                  <video ref={videoRef} playsInline muted autoPlay />
                </div>
              )}

              {saved && (
                <p className="form-success" role="status">
                  Visit recorded at {saved.place}{saved.noLocation ? ' — location not available' : saved.distance ? ` — ${saved.distance} from the shop` : ''}.
                </p>
              )}
              {error && <div className="submit-error" role="alert"><span>{error}</span></div>}
              {today.attemptsLeft < 5 && today.attemptsLeft > 0 && <p className="step-description">{today.attemptsLeft} face scan attempts left today.</p>}

              <div className="step-actions">
                {!cameraOn ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={startCamera}
                    disabled={
                      today.attemptsLeft === 0 ||
                      verifyingBranch ||
                      (choice !== OTHER && !choice) ||
                      isRadiusBlocked
                    }
                  >
                    Scan face and save
                  </button>
                ) : (
                  <button type="button" className="btn btn-primary" onClick={save} disabled={busy}>
                    {busy ? 'Saving…' : 'Save visit'}
                  </button>
                )}
                {!cameraOn && <a className="btn btn-secondary" href="/shop-location">Set a shop&apos;s location</a>}
                <a className="btn btn-secondary" href="/attendance">Back to attendance</a>
              </div>

              {!cameraOn && (
                <button
                  type="button"
                  className={`loc-help-trigger${saved?.noLocation ? ' is-alert' : ''}`}
                  onClick={() => setShowTutorialModal(true)}
                >
                  <span className="loc-help-trigger-play" aria-hidden="true">▶</span>
                  <span>Watch 1-min location setup video</span>
                </button>
              )}
            </>
          )}
          {!closed && error && !today && <div className="submit-error" role="alert"><span>{error}</span></div>}
          {(closed || (!today && error)) && (
            <div className="step-actions">
              <a className="btn btn-secondary" href="/attendance">Back to attendance</a>
            </div>
          )}
        </section>
      </div>
      <LocationTutorialModal
        open={showTutorialModal}
        onClose={() => setShowTutorialModal(false)}
      />
    </main>
  )
}
