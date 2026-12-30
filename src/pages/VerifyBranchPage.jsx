import { useCallback, useEffect, useRef, useState } from 'react'
import BranchLocationVerifier from '../components/tracking/BranchLocationVerifier'
import LocationGateModal from '../components/tracking/LocationGateModal'
import { LocationTutorialModal } from '../components/tracking/LocationTutorialVideo'
import {
  adoptVerifiedBranchResponse,
  capturePhoneGps,
  fetchBranchContext,
  mergeShopIntoAssignedList,
  resolveVerifyTarget,
  toVerificationRejection,
  verifyAttendanceBranch,
} from '../services/branchVerificationService'
import {
  flushLocationQueue,
  markInternalNavigation,
  queueLocationPoint,
} from '../services/locationTrackingService'
import { trackingSession } from '../services/visitService'
import '../styles/registration.css'
import '../styles/checkin-entry.css'

/**
 * Standalone `/verify-location` page for Sales Reps, Merchandisers ("Mechanizers"),
 * and Supervisors to verify physical GPS presence at any registered shop, mall, or
 * supermarket.
 *
 * Flow:
 *  1. Auto-loads employee context from `trackingSession()?.staffId` when clocked in,
 *     or accepts a Staff ID (`Continue`).
 *  2. Select one of the employee's assigned shops (no search, no manual entry)
 *     -> tap "Verify Location" -> captures fresh
 *     smartphone GPS -> compares against registered branch coordinates on the server.
 *  3. Within radius = Green "Verification Successful" banner (+ queues tracking point
 *     if shift is active); Outside radius = Red "Location Rejected" alert with distance.
 */
export default function VerifyBranchPage({ onBack, onAttendance }) {
  const [session] = useState(() => trackingSession())
  const [staffIdInput, setStaffIdInput] = useState(() => session?.staffId ?? '')
  const [branchContext, setBranchContext] = useState(null)
  const [loadingContext, setLoadingContext] = useState(() => Boolean(session?.staffId))
  const [lookupError, setLookupError] = useState('')

  const [selectedShopId, setSelectedShopId] = useState('')
  const [selectedShopMeta, setSelectedShopMeta] = useState(null)
  const [verification, setVerification] = useState(null)
  const [verifying, setVerifying] = useState(false)

  const [gpsGate, setGpsGate] = useState({ open: false, status: 'unavailable' })
  const [showTutorialModal, setShowTutorialModal] = useState(false)
  const pendingVerifyShopRef = useRef(null)

  const loadStaffContext = useCallback(async (rawStaffId) => {
    const trimmed = String(rawStaffId ?? '').trim()
    if (!trimmed) return
    setLoadingContext(true)
    setLookupError('')
    try {
      const ctx = await fetchBranchContext(trimmed, null)
      setBranchContext(ctx)
      const firstShop = ctx?.assignedShops?.[0] ?? null
      setSelectedShopId(firstShop?.shopId ?? '')
      setSelectedShopMeta(firstShop)
      setVerification(null)
    } catch (err) {
      setLookupError(err?.message ?? 'Could not find that Staff ID.')
    } finally {
      setLoadingContext(false)
    }
  }, [])

  // Auto-load branch context when clocked in on an active field shift.
  useEffect(() => {
    if (!session?.staffId) return undefined
    let cancelled = false
    fetchBranchContext(session.staffId, null)
      .then((ctx) => {
        if (cancelled) return
        setBranchContext(ctx)
        const firstShop = ctx?.assignedShops?.[0] ?? null
        setSelectedShopId(firstShop?.shopId ?? '')
        setSelectedShopMeta(firstShop)
        setVerification(null)
      })
      .catch((err) => {
        if (!cancelled) setLookupError(err?.message ?? 'Could not find that Staff ID.')
      })
      .finally(() => {
        if (!cancelled) setLoadingContext(false)
      })
    return () => {
      cancelled = true
    }
  }, [session?.staffId])

  const executeVerifyWithFix = useCallback(async (target, fix) => {
    const { shopId, manualShop, shopMeta } = target ?? {}
    if (!branchContext?.staffId || (!shopId && !manualShop) || !fix) return
    setVerifying(true)
    try {
      const res = await verifyAttendanceBranch({
        staffId: branchContext.staffId,
        shopId,
        manualShop,
        latitude: fix.latitude,
        longitude: fix.longitude,
        accuracy: fix.accuracy,
        isMock: fix.isMock === true,
        context: 'standalone',
      })
      const adopted = adoptVerifiedBranchResponse({
        res,
        fallbackShopId: shopId,
        fallbackMeta: shopMeta,
        manualShop,
        companyId: branchContext.companyId,
        defaultRadius: branchContext.defaultGeofenceRadius ?? 150,
        fix,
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
      setVerification(adopted.verification)
      if (trackingSession()) {
        queueLocationPoint(fix, new Date(), { isMock: fix.isMock === true })
        void flushLocationQueue()
      }
    } catch (err) {
      setVerification(
        toVerificationRejection(
          err,
          shopId,
          shopMeta?.geofenceRadius ?? branchContext.defaultGeofenceRadius ?? 150,
        ),
      )
    } finally {
      setVerifying(false)
    }
  }, [branchContext])

  const handleVerifyLocation = async (arg1, arg2) => {
    const target = resolveVerifyTarget(arg1, arg2, selectedShopId, selectedShopMeta)
    if (!branchContext?.staffId || (!target.shopId && !target.manualShop) || verifying) return
    setVerifying(true)
    const gps = await capturePhoneGps({ timeout: 12000 })
    if (!gps.ok) {
      setVerifying(false)
      pendingVerifyShopRef.current = target
      setGpsGate({ open: true, status: gps.status })
      setVerification({
        status: 'rejected',
        code: 'gps-unavailable',
        shopId: target.shopId,
        shopName: target.manualShop?.shopName ?? target.shopMeta?.shopName ?? '',
        distanceM: null,
        permittedRadiusM: target.shopMeta?.geofenceRadius ?? branchContext.defaultGeofenceRadius ?? 150,
        message: 'Phone GPS is turned off or permission is blocked. Turn on Location Services and try again.',
      })
      return
    }
    pendingVerifyShopRef.current = null
    await executeVerifyWithFix(target, gps.fix)
  }

  const handleGpsRecovered = (pos) => {
    setGpsGate({ open: false, status: 'sharing' })
    const coords = pos?.coords
    if (!Number.isFinite(coords?.latitude) || !Number.isFinite(coords?.longitude)) return
    const fix = {
      latitude: coords.latitude,
      longitude: coords.longitude,
      accuracy: Number.isFinite(coords.accuracy) ? coords.accuracy : null,
      isMock: coords?.isMock === true || pos?.mocked === true,
    }
    const pending = pendingVerifyShopRef.current
    pendingVerifyShopRef.current = null
    if (pending?.shopId || pending?.manualShop) {
      void executeVerifyWithFix(pending, fix)
    }
  }

  const handleSelectShop = (nextShopId, nextShop) => {
    setSelectedShopId(nextShopId)
    setSelectedShopMeta(nextShop ?? null)
    setVerification(null)
  }

  const handleStaffSubmit = (e) => {
    e.preventDefault()
    void loadStaffContext(staffIdInput)
  }

  return (
    <main className="registration-page checkin-entry">
      <div className="registration-shell">
        <header className="registration-brand">
          <span className="registration-brand-mark" aria-hidden="true">NB</span>
          NexBridge Workforce
        </header>

        <section className="card ce-card" aria-labelledby="vb-page-title">
          <p className="step-eyebrow">Field GPS Verification</p>
          <h1 className="step-title" id="vb-page-title">Verify Branch Location</h1>
          <p className="step-description">
            Select the shop, mall, or supermarket you are standing at and tap{' '}
            <strong>Verify Location</strong> to confirm your phone GPS is within
            the registered branch radius.
          </p>

          {!branchContext ? (
            <form onSubmit={handleStaffSubmit}>
              <div className="form-field">
                <label className="form-label" htmlFor="vb-staff-id">
                  Staff ID
                </label>
                <input
                  id="vb-staff-id"
                  type="text"
                  className={`form-input ce-input${lookupError ? ' has-error' : ''}`}
                  placeholder="e.g. RTL-0007"
                  value={staffIdInput}
                  autoComplete="off"
                  autoCapitalize="characters"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={loadingContext}
                  onChange={(e) => setStaffIdInput(e.target.value)}
                />
                {lookupError && (
                  <span className="field-error" role="alert">
                    {lookupError}
                  </span>
                )}
              </div>

              <div className="step-actions">
                {onBack ? (
                  <button type="button" className="btn btn-secondary" onClick={onBack}>
                    Back
                  </button>
                ) : (
                  <a
                    className="btn btn-secondary"
                    href="/attendance"
                    onClick={() => markInternalNavigation()}
                  >
                    Back to Attendance
                  </a>
                )}
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!staffIdInput.trim() || loadingContext}
                >
                  {loadingContext ? 'Loading…' : 'Continue'}
                </button>
              </div>
              <a
                href="/register"
                className="loc-help-trigger"
                style={{ textDecoration: 'none' }}
                onClick={() => markInternalNavigation()}
              >
                <span className="loc-help-trigger-play" aria-hidden="true">+</span>
                <span>First time here? Self-register for your Staff ID</span>
              </a>
            </form>
          ) : (
            <>
              <div className="vb-staff-bar">
                <div className="vb-staff-info">
                  <strong>{branchContext.fullName || branchContext.staffId}</strong>
                  <span>
                    {[branchContext.staffId, branchContext.companyName, branchContext.position]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-secondary vb-change-btn"
                  onClick={() => {
                    setBranchContext(null)
                    setSelectedShopId('')
                    setSelectedShopMeta(null)
                    setVerification(null)
                    setLookupError('')
                  }}
                >
                  Change Staff ID
                </button>
              </div>

              <BranchLocationVerifier
                companyId={branchContext.companyId}
                assignedShops={branchContext.assignedShops ?? []}
                defaultRadius={branchContext.defaultGeofenceRadius ?? 150}
                selectedShopId={selectedShopId}
                selectedBranchMeta={selectedShopMeta}
                onSelectShop={handleSelectShop}
                verification={verification}
                verifying={verifying}
                onVerify={handleVerifyLocation}
                onNeedLocationHelp={() => setShowTutorialModal(true)}
                title="Select Your Shop & Verify Location"
                assignedOnly
              />

              <div className="step-actions">
                {onBack ? (
                  <button type="button" className="btn btn-secondary" onClick={onBack}>
                    Back
                  </button>
                ) : (
                  <a
                    className="btn btn-secondary"
                    href="/"
                    onClick={() => markInternalNavigation()}
                  >
                    Home
                  </a>
                )}
                {onAttendance ? (
                  <button type="button" className="btn btn-secondary" onClick={onAttendance}>
                    Attendance Check-In
                  </button>
                ) : (
                  <a
                    className="btn btn-secondary"
                    href="/attendance"
                    onClick={() => markInternalNavigation()}
                  >
                    Attendance Check-In
                  </a>
                )}
              </div>
            </>
          )}

          <button
            type="button"
            className="loc-help-trigger"
            onClick={() => setShowTutorialModal(true)}
          >
            <span className="loc-help-trigger-play" aria-hidden="true">▶</span>
            <span>How to enable location (1-min video)</span>
          </button>
        </section>
      </div>

      <LocationGateModal
        open={gpsGate.open}
        mode="check-in"
        status={gpsGate.status}
        staffName={branchContext?.fullName}
        staffId={branchContext?.staffId || staffIdInput.trim().toUpperCase()}
        actionLabel="Verify Location"
        onRecovered={handleGpsRecovered}
      />

      <LocationTutorialModal
        open={showTutorialModal}
        onClose={() => setShowTutorialModal(false)}
      />
    </main>
  )
}
