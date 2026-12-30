import { useEffect, useId, useMemo, useState } from 'react'
import {
  fetchCompanyBranches,
  filterBranches,
  peekCachedCompanyBranches,
  submitManualBranchVerification,
  validateManualBranchInput,
} from '../../services/branchVerificationService'
import '../../styles/checkin-entry.css'

const MAX_VISIBLE_BRANCHES = 25
const EMPTY_MANUAL_SHOP = { shopName: '', town: '', area: '' }
const EMPTY_SHOPS = []

function normalizeShopItem(raw, defaultRadius = 150) {
  if (!raw || typeof raw !== 'object') return null
  const shopId = String(raw.shopId ?? raw.shop_id ?? '').trim()
  if (!shopId) return null
  const radiusNum = Number(raw.geofenceRadius ?? raw.geofence_radius)
  return {
    shopId,
    companyId: String(raw.companyId ?? raw.company_id ?? '').trim(),
    shopName: String(raw.shopName ?? raw.shop_name ?? shopId).trim(),
    town: String(raw.town ?? '').trim(),
    area: String(raw.area ?? '').trim(),
    address: String(raw.address ?? '').trim(),
    hasLocation: raw.hasLocation !== false,
    geofenceRadius: Number.isFinite(radiusNum) && radiusNum > 0 ? radiusNum : defaultRadius,
    visited: Boolean(raw.visited),
  }
}

/**
 * Reusable searchable Branch Selector + Manual Shop Entry + "Verify Location" GPS verifier card.
 *
 * Supports:
 *  - 1-tap Assigned Branches quick-pick chips/cards (including unmapped shops with "GPS set on verify")
 *  - Instant client-side search across all 854 Retail / 853 Operations branches,
 *    malls, supermarkets, towns & areas
 *  - "+ Shop not in the list? Enter shop manually" inline manual entry mode
 *  - Prominent "Verify Location" CTA (`min-height >= 44px`)
 *  - Automatic reset of stale verification state when switching branches
 *  - Clear Green Successful (`role="status"`) and Red Rejected (`role="alert"`) cards
 */
export default function BranchLocationVerifier({
  companyId,
  assignedShops = [],
  defaultRadius = 150,
  selectedShopId = '',
  selectedBranchMeta = null,
  onSelectShop,
  verification = null,
  onVerify,
  verifying = false,
  onNeedLocationHelp,
  title = 'Select Branch & Verify Location',
  initialSearch = '',
  branches: propBranches = null,
  defaultManualMode = false,
  initialManualShop = null,
  defaultManualShowErrors = false,
  // Employee verification: only the employee's assigned shops, no directory
  // search and no manual shop entry.
  assignedOnly = false,
}) {
  const searchInputId = useId()
  const manualNameId = useId()
  const manualTownId = useId()
  const manualAreaId = useId()
  const [query, setQuery] = useState(initialSearch)
  const [fetchedShops, setFetchedShops] = useState([])
  const [loadingDirectory, setLoadingDirectory] = useState(false)
  const [directoryError, setDirectoryError] = useState('')
  const [manualMode, setManualMode] = useState(defaultManualMode && !assignedOnly)
  const [manualShop, setManualShop] = useState(() => ({
    ...EMPTY_MANUAL_SHOP,
    ...(initialManualShop ?? {}),
  }))
  const [manualShowErrors, setManualShowErrors] = useState(defaultManualShowErrors)
  // Track local dismissal if selectedShopId or manual fields change before parent clears `verification`.
  const [clearedVerificationRef, setClearedVerificationRef] = useState(null)

  const cachedShops = assignedOnly ? null : peekCachedCompanyBranches(companyId)
  const directoryShops = assignedOnly
    ? EMPTY_SHOPS
    : Array.isArray(propBranches)
      ? propBranches
      : (cachedShops ?? fetchedShops)

  useEffect(() => {
    if (assignedOnly || Array.isArray(propBranches)) return undefined
    const cid = String(companyId ?? '').trim()
    if (!cid || peekCachedCompanyBranches(cid)) return undefined

    let cancelled = false
    Promise.resolve()
      .then(() => {
        if (cancelled) return null
        setLoadingDirectory(true)
        setDirectoryError('')
        return fetchCompanyBranches(cid)
      })
      .then((res) => {
        if (cancelled || !res) return
        setFetchedShops(res?.shops ?? [])
      })
      .catch((err) => {
        if (cancelled) return
        setDirectoryError(err?.message ?? 'Could not load company branch directory.')
      })
      .finally(() => {
        if (!cancelled) setLoadingDirectory(false)
      })
    return () => {
      cancelled = true
    }
  }, [companyId, propBranches, assignedOnly])

  const normalizedAssigned = useMemo(
    () => (Array.isArray(assignedShops) ? assignedShops : [])
      .map((item) => normalizeShopItem(item, defaultRadius))
      .filter(Boolean),
    [assignedShops, defaultRadius],
  )

  const allBranches = useMemo(() => {
    const byId = new Map()
    for (const item of normalizedAssigned) {
      byId.set(item.shopId, item)
    }
    for (const raw of Array.isArray(directoryShops) ? directoryShops : []) {
      const normalized = normalizeShopItem(raw, defaultRadius)
      if (!normalized) continue
      const existing = byId.get(normalized.shopId)
      if (existing) {
        byId.set(normalized.shopId, {
          ...normalized,
          ...existing,
          hasLocation: existing.hasLocation && normalized.hasLocation,
          town: existing.town || normalized.town,
          area: existing.area || normalized.area,
          address: existing.address || normalized.address,
          geofenceRadius: existing.geofenceRadius || normalized.geofenceRadius || defaultRadius,
        })
      } else {
        byId.set(normalized.shopId, normalized)
      }
    }
    if (!assignedOnly && selectedBranchMeta?.shopId && !byId.has(selectedBranchMeta.shopId)) {
      const normalizedSelected = normalizeShopItem(selectedBranchMeta, defaultRadius)
      if (normalizedSelected) byId.set(normalizedSelected.shopId, normalizedSelected)
    }
    return [...byId.values()]
  }, [normalizedAssigned, directoryShops, selectedBranchMeta, defaultRadius, assignedOnly])

  const { totalMatches, items: visibleBranches } = useMemo(
    () => filterBranches(allBranches, query, MAX_VISIBLE_BRANCHES),
    [allBranches, query],
  )

  const selectedBranch = useMemo(
    () => allBranches.find((b) => b.shopId === selectedShopId) ?? null,
    [allBranches, selectedShopId],
  )

  // Changing the selected branch invalidates any verification captured for another branch.
  const activeVerification = useMemo(() => {
    if (!verification) return null
    if (clearedVerificationRef && clearedVerificationRef === verification) return null
    if (!manualMode && verification.shopId && selectedShopId && verification.shopId !== selectedShopId) {
      return null
    }
    return verification
  }, [verification, selectedShopId, clearedVerificationRef, manualMode])

  const manualValidation = useMemo(
    () => validateManualBranchInput(manualShop),
    [manualShop],
  )

  const handlePickBranch = (shop) => {
    if (!shop?.shopId) return
    if (assignedOnly && !normalizedAssigned.some((a) => a.shopId === shop.shopId)) return
    if (manualMode) setManualMode(false)
    setManualShowErrors(false)
    if (shop.shopId !== selectedShopId && verification) {
      setClearedVerificationRef(verification)
    }
    onSelectShop?.(shop.shopId, shop)
  }

  const handleEnterManualMode = () => {
    setManualMode(true)
    setManualShowErrors(false)
    if (query.trim() && !manualShop.shopName.trim()) {
      setManualShop((prev) => ({ ...prev, shopName: query.trim() }))
    }
    if (verification) {
      setClearedVerificationRef(verification)
    }
    onSelectShop?.('', null)
  }

  const handleBackToBranchList = () => {
    setManualMode(false)
    setManualShowErrors(false)
    if (verification?.status === 'rejected') {
      setClearedVerificationRef(verification)
    }
  }

  const handleManualFieldChange = (field, value) => {
    setManualShop((prev) => ({ ...prev, [field]: value }))
    if (verification) {
      setClearedVerificationRef(verification)
    }
  }

  const handleVerifyClick = () => {
    if (verifying) return
    if (manualMode && !selectedShopId) {
      const submitted = submitManualBranchVerification(manualShop, (payload, meta) => {
        setClearedVerificationRef(null)
        onVerify?.(payload, meta)
      })
      setManualShowErrors(!submitted.ok)
      return
    }
    if (!selectedShopId) return
    setClearedVerificationRef(null)
    onVerify?.(selectedShopId, selectedBranch)
  }

  const selectedRadius = selectedBranch?.geofenceRadius ?? defaultRadius ?? 150
  const verifiedShopName =
    activeVerification?.shopName ||
    selectedBranch?.shopName ||
    manualShop.shopName.trim() ||
    'Selected branch'
  const verifiedDistance =
    activeVerification?.distanceM != null ? Math.round(activeVerification.distanceM) : 0
  const verifiedRadius = activeVerification?.permittedRadiusM ?? selectedRadius
  const isLocationCapturedForHr = Boolean(
    activeVerification?.locationCapturedForHr ||
      activeVerification?.code === 'verified-unmapped-captured',
  )
  const isNearBranchReview = Boolean(
    activeVerification?.flaggedForHrReview ||
      activeVerification?.code === 'verified-near-branch',
  )

  const handleAddAnotherManualShop = () => {
    setManualShop({ ...EMPTY_MANUAL_SHOP })
    setManualMode(true)
    setManualShowErrors(false)
    if (verification) {
      setClearedVerificationRef(verification)
    }
    onSelectShop?.('', null)
  }

  return (
    <div className="bv-card" data-branch-verifier="true">
      <div className="bv-header">
        <h3 className="bv-title">{title}</h3>
        {!assignedOnly && allBranches.length > 0 && (
          <span className="bv-count-pill">
            {allBranches.length} {allBranches.length === 1 ? 'branch' : 'branches'}
          </span>
        )}
      </div>

      {normalizedAssigned.length > 0 && (
        <div className="bv-assigned-group">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 6 }}>
            <p className="bv-sub-label" style={{ margin: 0 }}>
              {assignedOnly
                ? `Your assigned shops · ${normalizedAssigned.length}`
                : `Assigned branches (1-tap select) · ${normalizedAssigned.length}/7`}
            </p>
            {!assignedOnly && !manualMode && normalizedAssigned.length < 7 && (
              <button
                type="button"
                className="bv-manual-back"
                onClick={handleAddAnotherManualShop}
              >
                + Add another shop manually
              </button>
            )}
          </div>
          <div className="bv-assigned-list" role="group" aria-label="Assigned branches">
            {normalizedAssigned.map((shop) => {
              const isSelected = !manualMode && shop.shopId === selectedShopId
              return (
                <button
                  key={shop.shopId}
                  type="button"
                  className={`bv-assigned-chip${isSelected ? ' is-selected' : ''}`}
                  aria-pressed={isSelected}
                  onClick={() => handlePickBranch(shop)}
                >
                  <span className="bv-chip-text">
                    {shop.shopName}
                    {shop.town ? ` (${shop.town})` : ''}
                    {shop.hasLocation === false ? ' · GPS set on verify' : ''}
                    {shop.visited ? ' · ✓' : ''}
                  </span>
                  <span aria-hidden="true">{isSelected ? '✓' : '→'}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}

      {assignedOnly && normalizedAssigned.length === 0 && (
        <p className="bv-list-note" role="status">
          You have no assigned shops yet. Ask HR to assign your shops.
        </p>
      )}

      {!assignedOnly && !manualMode && (
        <>
          {(allBranches.length > normalizedAssigned.length || normalizedAssigned.length === 0 || Boolean(companyId)) && (
            <div className="bv-search-wrap">
              <label className="bv-sub-label" htmlFor={searchInputId}>
                Search branch, mall, supermarket, town or area
              </label>
              <input
                id={searchInputId}
                type="search"
                className="form-input bv-search-input"
                placeholder="Type shop, mall, town or area…"
                value={query}
                autoComplete="off"
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          )}

          {loadingDirectory && allBranches.length === 0 && (
            <p className="bv-list-note" role="status">Loading company branches…</p>
          )}
          {directoryError && allBranches.length === 0 && (
            <p className="bv-list-note" role="alert">{directoryError}</p>
          )}

          {visibleBranches.length > 0 ? (
            <div className="bv-branch-list" role="listbox" aria-label="Matching branches">
              {visibleBranches.map((shop) => {
                const isSelected = shop.shopId === selectedShopId
                const placeParts = [shop.town, shop.area].filter(Boolean).join(' / ') || shop.address
                const radiusM = shop.geofenceRadius ?? defaultRadius ?? 150
                return (
                  <button
                    key={shop.shopId}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`bv-branch-item${isSelected ? ' is-selected' : ''}`}
                    onClick={() => handlePickBranch(shop)}
                  >
                    <span className="bv-branch-row-top">
                      <span className="bv-branch-name">{shop.shopName}</span>
                      <span className="bv-branch-pills">
                        {shop.hasLocation === false && (
                          <span className="bv-unmapped-pill">GPS set on verify</span>
                        )}
                        {isSelected && <span className="bv-selected-pill">✓ Selected</span>}
                      </span>
                    </span>
                    <span className="bv-branch-meta">
                      {placeParts ? `${placeParts} · ` : ''}
                      {`Radius: ${radiusM}m`}
                      {shop.hasLocation === false ? ' · GPS set on verify' : ''}
                      {shop.visited ? ' · ✓ Visited' : ''}
                    </span>
                  </button>
                )
              })}
            </div>
          ) : (
            !loadingDirectory && allBranches.length > 0 && (
              <p className="bv-list-note" role="status">
                No branches match &ldquo;{query}&rdquo;. Try another shop name, town, or enter the shop manually below.
              </p>
            )
          )}

          {totalMatches > MAX_VISIBLE_BRANCHES && (
            <p className="bv-list-note">
              Showing {MAX_VISIBLE_BRANCHES} of {totalMatches} matching branches — type above to narrow further.
            </p>
          )}

          <button
            type="button"
            className="bv-manual-toggle"
            onClick={handleEnterManualMode}
          >
            + Shop not in the list? Enter shop manually
          </button>
        </>
      )}

      {manualMode && activeVerification?.status !== 'verified' && (
        <div className="bv-manual-box" role="group" aria-label="Manual shop entry">
          <div className="bv-manual-head">
            <h4 className="bv-manual-title">Enter shop manually</h4>
            <button
              type="button"
              className="bv-manual-back"
              onClick={handleBackToBranchList}
            >
              Back to branch list
            </button>
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor={manualNameId}>
              Shop / Outlet name <span className="required-tag">Required</span>
            </label>
            <input
              id={manualNameId}
              type="text"
              className={`form-input bv-manual-input${manualShowErrors && manualValidation.errors.shopName ? ' has-error' : ''}`}
              placeholder="e.g. Kofi Supermarket, China Mall, Melcom"
              value={manualShop.shopName}
              autoComplete="off"
              aria-required="true"
              aria-invalid={Boolean(manualShowErrors && manualValidation.errors.shopName)}
              onChange={(e) => handleManualFieldChange('shopName', e.target.value)}
            />
            {manualShowErrors && manualValidation.errors.shopName && (
              <span className="field-error" role="alert">
                {manualValidation.errors.shopName}
              </span>
            )}
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor={manualTownId}>
              City or town <span className="required-tag">Required</span>
            </label>
            <input
              id={manualTownId}
              type="text"
              className={`form-input bv-manual-input${manualShowErrors && manualValidation.errors.town ? ' has-error' : ''}`}
              placeholder="e.g. Accra, Kumasi, Tema"
              value={manualShop.town}
              autoComplete="off"
              aria-required="true"
              aria-invalid={Boolean(manualShowErrors && manualValidation.errors.town)}
              onChange={(e) => handleManualFieldChange('town', e.target.value)}
            />
            {manualShowErrors && manualValidation.errors.town && (
              <span className="field-error" role="alert">
                {manualValidation.errors.town}
              </span>
            )}
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor={manualAreaId}>
              Area / Landmark <span className="optional-tag">(optional)</span>
            </label>
            <input
              id={manualAreaId}
              type="text"
              className="form-input bv-manual-input"
              placeholder="e.g. Spintex Road, Near Main Station"
              value={manualShop.area}
              autoComplete="off"
              onChange={(e) => handleManualFieldChange('area', e.target.value)}
            />
          </div>

          <p className="bv-list-note">
            Your live phone GPS will be captured to verify this location, added to your assigned shops (up to 7), and sent to HR for confirmation if this shop is new.
          </p>
        </div>
      )}

      {!manualMode && selectedBranch && (
        <div className="bv-selected-summary">
          <span>
            Selected: <strong>{selectedBranch.shopName}</strong>
            {(() => {
              const place = [selectedBranch.area, selectedBranch.town].filter(Boolean).join(', ') || selectedBranch.address
              return place ? ` (${place})` : ''
            })()}
          </span>
          <span>
            {selectedBranch.hasLocation === false
              ? 'GPS set on verify'
              : `Radius: ${selectedRadius}m`}
          </span>
        </div>
      )}

      {activeVerification?.status === 'verified' && (
        <div className="bv-result bv-result-ok" role="status">
          <p className="bv-result-headline">
            {isLocationCapturedForHr
              ? `✓ Verification Successful — GPS captured at ${verifiedShopName} & sent to HR for confirmation`
              : isNearBranchReview
                ? `✓ Verified Near Branch (HR Review) — ${verifiedDistance} m from ${verifiedShopName} (within ${activeVerification?.nearBranchMaxM ?? Math.max(500, verifiedRadius * 2)} m near-branch range)`
                : activeVerification?.appliedCushionM > 0
                  ? `✓ Verification Successful — At ${verifiedShopName} (${verifiedDistance} m from branch, within ${verifiedRadius} m + ±${activeVerification.appliedCushionM} m indoor GPS cushion)`
                  : `✓ Verification Successful — At ${verifiedShopName} (${verifiedDistance} m from branch, within ${verifiedRadius} m radius)`}
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="btn btn-secondary bv-reverify-btn"
              onClick={handleVerifyClick}
              disabled={verifying || (!selectedShopId && !manualMode)}
            >
              {verifying ? 'Verifying Location…' : 'Re-verify Location'}
            </button>
            {!assignedOnly && normalizedAssigned.length < 7 && (
              <button
                type="button"
                className="bv-manual-back"
                onClick={handleAddAnotherManualShop}
              >
                + Add another shop manually
              </button>
            )}
            {manualMode && (
              <button
                type="button"
                className="bv-manual-back"
                onClick={handleBackToBranchList}
              >
                Back to branch list
              </button>
            )}
          </div>
        </div>
      )}

      {activeVerification?.status === 'rejected' && (
        <div className="bv-result bv-result-err" role="alert">
          <p className="bv-result-headline">
            {`✕ Location Rejected — ${activeVerification.message || 'Outside permitted branch radius.'}`}
          </p>
          {activeVerification.distanceM != null && (
            <p className="bv-result-metrics">
              {`${Math.round(activeVerification.distanceM)} m away · permitted radius: ${activeVerification.permittedRadiusM ?? selectedRadius} m`}
            </p>
          )}
          <p className="bv-result-hint">
            {assignedOnly
              ? 'Move within the permitted shop radius or select the right assigned shop above, then tap Verify Location again.'
              : 'Move within the permitted branch radius or select the right branch above, then tap Verify Location again.'}
          </p>

          {!assignedOnly && Array.isArray(activeVerification.nearbyBranches) && activeVerification.nearbyBranches.length > 0 && (
            <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                Nearby registered branches at your GPS location:
              </span>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {activeVerification.nearbyBranches.map((nb) => {
                  const nbPlace = [nb.area, nb.town].filter(Boolean).join(', ')
                  return (
                    <button
                      key={nb.shopId}
                      type="button"
                      className="btn btn-secondary bv-reverify-btn"
                      onClick={() => handlePickBranch(nb)}
                    >
                      {`Select ${nb.shopName}${nbPlace ? ` (${nbPlace})` : ''} · ${nb.distanceM} m`}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {!assignedOnly && activeVerification.distanceM != null && activeVerification.distanceM > 1000 && (
            <div style={{ marginTop: 10 }}>
              <button
                type="button"
                className="btn btn-secondary bv-reverify-btn"
                onClick={() => {
                  const baseName =
                    activeVerification.shopName ||
                    selectedBranch?.shopName ||
                    ''
                  setManualShop((prev) => ({
                    ...prev,
                    shopName: prev.shopName.trim() || baseName,
                  }))
                  setManualMode(true)
                  setManualShowErrors(false)
                  setClearedVerificationRef(activeVerification)
                  onSelectShop?.('', null)
                }}
              >
                {`At a different ${activeVerification.shopName || selectedBranch?.shopName || 'branch'} location? Enter this branch manually`}
              </button>
            </div>
          )}

          {onNeedLocationHelp && activeVerification.code === 'gps-unavailable' && (
            <button
              type="button"
              className="btn btn-secondary bv-reverify-btn"
              onClick={onNeedLocationHelp}
            >
              How to enable phone location
            </button>
          )}
        </div>
      )}

      {activeVerification?.status !== 'verified' && (
        <button
          type="button"
          className="btn btn-primary bv-verify-btn"
          onClick={handleVerifyClick}
          disabled={(!manualMode && !selectedShopId) || verifying}
        >
          {verifying ? (
            <>
              <span className="btn-spinner" aria-hidden="true" />
              Verifying Location…
            </>
          ) : (
            'Verify Location'
          )}
        </button>
      )}
    </div>
  )
}
