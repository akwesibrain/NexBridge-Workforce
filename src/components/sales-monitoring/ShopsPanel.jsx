import { useEffect, useMemo, useRef, useState } from 'react'
import { initials } from './labels'
import {
  GEOFENCE_RADIUS_M,
  acceptLocationProposal,
  assignEmployeesToShop,
  buildCreateShopPayload,
  createShop,
  dismissLocationProposal,
  pendingLocationProposals,
  removeShop,
  setShopLocation,
  shopMatches,
  validateHrShopForm,
} from '../../services/shopsService'
import { getVisitList } from '../../services/visitListService'
import { reverseGeocode } from '../../services/geocodingService'
import { useCacheVersion } from '../../services/backend/cache'
import { distanceMeters, formatDistance } from '../../utils/distance'
import { formatAccraDateTime } from '../../utils/accraTime'
import { MAX_SHOPS } from '../../utils/shopSelection'
import ShopLocationPicker from '../shops/ShopLocationPicker'
import ShopMap from '../shops/ShopMap'

function repShopIds(rep) {
  if (Array.isArray(rep?.shopIds) && rep.shopIds.length > 0) return rep.shopIds
  const fromCache = getVisitList(rep?.employeeId)
  if (fromCache.length > 0) return fromCache
  return rep?.assignedShopId ? [rep.assignedShopId] : []
}

function repHasShop(rep, shopId) {
  if (!shopId) return false
  return rep?.assignedShopId === shopId || repShopIds(rep).includes(shopId)
}

function StaffShopChecklist({
  reps = [],
  shopId = '',
  selectedIds = [],
  onToggle,
  disabled = false,
  label = 'Assign shop to field staff (adds to their assigned shops)',
}) {
  const [query, setQuery] = useState('')

  const alreadyAssigned = useMemo(
    () => (shopId ? reps.filter((r) => repHasShop(r, shopId)) : []),
    [reps, shopId],
  )
  const candidates = useMemo(
    () => (shopId ? reps.filter((r) => !repHasShop(r, shopId)) : reps),
    [reps, shopId],
  )
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return candidates
    return candidates.filter(
      (r) =>
        selectedIds.includes(r.employeeId) ||
        String(r.fullName ?? '').toLowerCase().includes(q) ||
        String(r.employeeId ?? '').toLowerCase().includes(q) ||
        String(r.position ?? '').toLowerCase().includes(q),
    )
  }, [candidates, query, selectedIds])

  if (!reps.length) return null

  return (
    <section className="sm-section" style={{ padding: 14 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <h4 className="sm-section-title" style={{ margin: 0 }}>{label}</h4>
        <span className="sm-muted" style={{ fontSize: 12.5 }}>
          {selectedIds.length > 0 ? `${selectedIds.length} to add` : `Up to ${MAX_SHOPS} shops per employee`}
        </span>
      </div>

      {alreadyAssigned.length > 0 && (
        <div style={{ marginBottom: 10 }}>
          <span className="sm-detail-label" style={{ display: 'block', marginBottom: 6 }}>
            Currently assigned ({alreadyAssigned.length})
          </span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {alreadyAssigned.map((rep) => (
              <span
                key={rep.employeeId}
                className="at-badge at-tone-ok"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
              >
                {rep.fullName} ({rep.employeeId}) · {repShopIds(rep).length}/{MAX_SHOPS}
              </span>
            ))}
          </div>
        </div>
      )}

      {candidates.length === 0 ? (
        <p className="sm-muted" style={{ margin: 0, fontSize: 13 }}>
          All field staff in this company already have this shop in their assigned shops list.
        </p>
      ) : (
        <>
          {candidates.length > 5 && (
            <input
              type="search"
              className="form-input"
              style={{ minHeight: 44, fontSize: 16, marginBottom: 8 }}
              placeholder="Search employee by name, ID, or role…"
              aria-label="Search field staff to assign"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          )}
          <div
            role="group"
            aria-label={label}
            style={{
              maxHeight: 196,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              border: '1px solid var(--rule)',
              borderRadius: 'var(--radius-md)',
              padding: 8,
            }}
          >
            {filtered.map((rep) => {
              const currentCount = repShopIds(rep).length
              const checked = selectedIds.includes(rep.employeeId)
              const atCap = !checked && currentCount >= MAX_SHOPS
              return (
                <label
                  key={rep.employeeId}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    minHeight: 44,
                    padding: '6px 10px',
                    borderRadius: 'var(--radius-sm)',
                    background: checked ? 'var(--brand-soft, rgba(16, 185, 129, 0.08))' : 'transparent',
                    opacity: atCap ? 0.6 : 1,
                    cursor: disabled || atCap ? 'not-allowed' : 'pointer',
                  }}
                >
                  <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled || atCap}
                      onChange={() => onToggle(rep.employeeId)}
                    />
                    <span>
                      <strong style={{ display: 'block', fontSize: 14 }}>
                        {rep.fullName}{' '}
                        <span className="sm-mono sm-muted" style={{ fontWeight: 400 }}>
                          ({rep.employeeId})
                        </span>
                      </strong>
                      <span className="sm-muted" style={{ fontSize: 12.5 }}>
                        {rep.position || 'Field staff'}
                      </span>
                    </span>
                  </span>
                  <span className="sm-muted" style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>
                    {atCap ? `Full (${MAX_SHOPS}/${MAX_SHOPS})` : `${currentCount}/${MAX_SHOPS} shops`}
                  </span>
                </label>
              )
            })}
            {filtered.length === 0 && (
              <span className="sm-muted" style={{ padding: 6, fontSize: 13 }}>
                No matching field staff found.
              </span>
            )}
          </div>
        </>
      )}
    </section>
  )
}

function AssignModal({ shop, reps, onClose, onAssigned }) {
  const [selectedIds, setSelectedIds] = useState([])
  const [makePrimary, setMakePrimary] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    const onEscape = (e) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [onClose])

  const toggleStaff = (staffId) => {
    setSelectedIds((prev) =>
      prev.includes(staffId) ? prev.filter((id) => id !== staffId) : [...prev, staffId],
    )
    setError('')
  }

  const handleAssign = async () => {
    if (!selectedIds.length || saving) return
    setSaving(true)
    setError('')
    const result = await assignEmployeesToShop(shop.shopId, {
      staffIds: selectedIds,
      mode: makePrimary ? 'primary' : 'append',
    })
    setSaving(false)
    if (result?.errors || result?.error) {
      setError(
        result?.errors?.assignStaffIds ??
          result?.errors?.form ??
          result?.error ??
          'Could not assign employees to this shop.',
      )
      return
    }
    onAssigned()
    onClose()
  }

  return (
    <div
      className="sm-modal-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="sm-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Assign field staff to ${shop.shopName}`}
        style={{ maxWidth: 560 }}
      >
        <div className="sm-modal-head">
          <div>
            <h3>Assign field staff</h3>
            <p>{shop.shopName}</p>
          </div>
          <button
            type="button"
            className="sm-modal-close"
            onClick={onClose}
            aria-label="Close"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <div className="sm-modal-body">
          {error && <p className="at-form-alert" role="alert">{error}</p>}
          <p className="sm-muted" style={{ margin: 0, fontSize: 13.5 }}>
            Tick one or more employees to <strong>add {shop.shopName}</strong> to their assigned shops list (up to {MAX_SHOPS} shops per employee) without removing their existing shops.
          </p>

          <StaffShopChecklist
            reps={reps}
            shopId={shop.shopId}
            selectedIds={selectedIds}
            onToggle={toggleStaff}
            disabled={saving}
            label="Field staff to add to this shop"
          />

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, minHeight: 40, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={makePrimary}
              disabled={saving}
              onChange={(e) => setMakePrimary(e.target.checked)}
            />
            <span>Make this their main (#1) assigned shop</span>
          </label>

          <div className="sm-alert-actions">
            <button
              type="button"
              className="btn btn-primary"
              style={{ minHeight: 44 }}
              onClick={handleAssign}
              disabled={!selectedIds.length || saving}
            >
              {saving
                ? 'Assigning…'
                : selectedIds.length > 1
                  ? `Add shop to ${selectedIds.length} employees`
                  : 'Add to assigned shops'}
            </button>
            <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Assigned shop management. The geofence radius is fixed at 150 metres.
 * Location is shown as a clean information panel — no map dependency.
 */
/**
 * GPS readings field staff took standing at the shop. HR looks at each on the
 * map and uses one as the shop's location, or dismisses it.
 */
function SuggestedLocations({ shop, proposals, onAccepted, onError }) {
  const [pickedId, setPickedId] = useState(proposals[0]?.id ?? null)
  const [busy, setBusy] = useState(false)
  const picked = proposals.find((p) => p.id === pickedId) ?? proposals[0]
  if (!picked) return null

  const decide = async (action) => {
    setBusy(true)
    onError('')
    const r = action === 'accept' ? await acceptLocationProposal(shop.shopId, picked.id) : await dismissLocationProposal(picked.id)
    setBusy(false)
    if (r.errors) { onError(Object.values(r.errors)[0]); return }
    if (action === 'accept') onAccepted()
  }

  return (
    <div className="slp">
      <div className="slp-head">
        <span className="slp-title">Suggested from the shop</span>
        <span className="slp-hint">{proposals.length === 1 ? '1 reading' : `${proposals.length} readings`} waiting for you</span>
      </div>
      <fieldset className="slp-results">
        <legend className="slp-hint">Taken by field staff standing at the shop. Check the pin, then use it or dismiss it.</legend>
        {proposals.map((p) => {
          const moved = distanceMeters(shop, p)
          return (
            <label key={p.id} className={`slp-result${p.id === picked.id ? ' is-picked' : ''}`}>
              <input type="radio" name="slp-suggested" checked={p.id === picked.id} onChange={() => setPickedId(p.id)} />
              <span>
                <strong>{p.proposer}</strong> · {formatAccraDateTime(p.proposedAt)} · accurate to {p.accuracyM} m
                <span className="slp-hint"> · {moved == null ? 'the shop has no location yet' : `${formatDistance(moved)} from the current pin`}</span>
              </span>
            </label>
          )
        })}
      </fieldset>
      <ShopMap
        latitude={picked.latitude}
        longitude={picked.longitude}
        height={200}
        label={`Location suggested by ${picked.proposer}`}
      />
      <div className="slp-row">
        <button type="button" className="btn btn-primary at-btn" onClick={() => decide('accept')} disabled={busy}>Use this location</button>
        <button type="button" className="btn btn-secondary at-btn" onClick={() => decide('dismiss')} disabled={busy}>Dismiss</button>
      </div>
    </div>
  )
}

/** Set or change a shop's GPS location, permitted distance radius, and field staff assignments. */
function LocationModal({ shop, proposals, reps = [], canAssign = false, onClose, onSaved }) {
  const initialRadius = Number(shop.geofenceRadius ?? GEOFENCE_RADIUS_M) || GEOFENCE_RADIUS_M
  const [loc, setLoc] = useState(shop.latitude != null ? { latitude: shop.latitude, longitude: shop.longitude, locationSource: shop.locationSource ?? 'manual', locationLabel: shop.locationLabel ?? null } : null)
  const [radiusInput, setRadiusInput] = useState(String(initialRadius))
  const [assignStaffIds, setAssignStaffIds] = useState([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const locChanged = Boolean(loc && (loc.latitude !== shop.latitude || loc.longitude !== shop.longitude))
  const parsedRadius = Number(String(radiusInput).trim())
  const radiusChanged = String(radiusInput).trim() !== '' && parsedRadius !== initialRadius
  const canSubmit = (locChanged || radiusChanged || assignStaffIds.length > 0) && !saving

  useEffect(() => {
    const onEscape = (e) => { if (e.key === 'Escape') onClose() }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [onClose])

  const toggleStaff = (staffId) => {
    setAssignStaffIds((prev) =>
      prev.includes(staffId) ? prev.filter((id) => id !== staffId) : [...prev, staffId],
    )
    setError('')
  }

  const save = async () => {
    if (!canSubmit) return
    if (radiusChanged && (!Number.isInteger(parsedRadius) || parsedRadius < 25 || parsedRadius > 2000)) {
      setError('Permitted distance radius must be a whole number between 25 and 2000 metres.')
      return
    }
    setSaving(true)
    setError('')
    let r
    if (locChanged || radiusChanged) {
      r = await setShopLocation(shop.shopId, {
        ...(locChanged ? loc : {}),
        ...(radiusChanged ? { geofenceRadius: parsedRadius } : {}),
        assignStaffIds,
      })
    } else {
      r = await assignEmployeesToShop(shop.shopId, { staffIds: assignStaffIds, mode: 'append' })
    }
    setSaving(false)
    if (r?.errors || r?.error) {
      setError(
        (r?.errors && Object.values(r.errors)[0]) ||
          r?.error ||
          'Could not save shop location and distance range.',
      )
      return
    }
    onSaved()
    onClose()
  }

  return (
    <div className="sm-modal-overlay" role="presentation" onClick={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <div className="sm-modal" role="dialog" aria-modal="true" aria-label={`Set location for ${shop.shopName}`} style={{ maxWidth: 640 }}>
        <div className="sm-modal-head">
          <div>
            <h3>{shop.latitude == null ? 'Set shop location & distance range' : 'Change shop location & distance range'}</h3>
            <p>{shop.shopName}</p>
          </div>
          <button type="button" className="sm-modal-close" onClick={onClose} aria-label="Close">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className="sm-modal-body">
          {proposals.length > 0 && (
            <SuggestedLocations shop={shop} proposals={proposals} onError={setError} onAccepted={() => { onSaved(); onClose() }} />
          )}
          <ShopLocationPicker shop={{ shopName: shop.baseName ?? shop.shopName, town: shop.town, area: shop.area, address: shop.address }} value={loc} onChange={setLoc} />

          <div className="form-field">
            <label className="form-label" htmlFor="edit-shop-geofence-radius">
              Permitted core distance radius (metres · 25–2000 m)
            </label>
            <input
              id="edit-shop-geofence-radius"
              type="number"
              min={25}
              max={2000}
              className="form-input"
              style={{ minHeight: 44, fontSize: 16 }}
              value={radiusInput}
              disabled={saving}
              onChange={(e) => {
                setRadiusInput(e.target.value)
                setError('')
              }}
            />
            <span className="sm-muted" style={{ fontSize: 12.5 }}>
              0–{Number.isFinite(parsedRadius) && parsedRadius > 0 ? parsedRadius : initialRadius} m passes immediately (plus indoor ±GPS accuracy cushion). Use 250–400 m for large malls/warehouses.
            </span>
          </div>

          {canAssign && reps.length > 0 && (
            <StaffShopChecklist
              reps={reps}
              shopId={shop.shopId}
              selectedIds={assignStaffIds}
              onToggle={toggleStaff}
              disabled={saving}
              label="Assigned field staff — add more employees to this shop"
            />
          )}
          <p className="at-sub" style={{ margin: 0 }}>Saved to the Shop Directory. GPS checks use this point and the {Number.isFinite(parsedRadius) && parsedRadius > 0 ? parsedRadius : initialRadius} m core range. The previous location is kept in the audit log.</p>
          {error && <p className="at-form-alert" role="alert">{error}</p>}
          <div className="sm-alert-actions">
            <button type="button" className="btn btn-primary" style={{ minHeight: 44 }} onClick={save} disabled={!canSubmit}>
              {saving
                ? 'Saving…'
                : (locChanged || radiusChanged) && assignStaffIds.length > 0
                  ? `Save changes & assign (${assignStaffIds.length})`
                  : !(locChanged || radiusChanged) && assignStaffIds.length > 0
                    ? `Add shop to ${assignStaffIds.length} employee${assignStaffIds.length === 1 ? '' : 's'}`
                    : 'Save changes'}
            </button>
            <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={onClose}>Cancel</button>
          </div>
        </div>
      </div>
    </div>
  )
}

const FIELD_LABELS = { shopName: 'Shop Name', town: 'City / Town', area: 'Area', address: 'Address' }

/** What OpenStreetMap has at the entered coordinates, and shops already listed there. */
export function PlaceFound({ lookup, onPick }) {
  if (!lookup || lookup.status === 'idle') return null
  const existing = Array.isArray(lookup.existingShops) ? lookup.existingShops : []
  const others = (lookup.candidates ?? []).filter((c) => c.name && c.name !== lookup.place?.name)
  const filled = lookup.place
    ? Object.entries({ shopName: lookup.place.name, town: lookup.place.town, area: lookup.place.area, address: lookup.place.address })
        .filter(([, v]) => v).map(([k]) => FIELD_LABELS[k])
    : []
  return (
    <div className="sm-place-found" role="status" aria-live="polite">
      {lookup.status === 'loading' && <p className="sm-muted">Looking up the place at these coordinates…</p>}
      {lookup.status === 'ok' && lookup.place && (
        <>
          <p>
            <strong>Found at these coordinates:</strong>{' '}
            {lookup.place.name || 'no shop name'}
            {[lookup.place.area, lookup.place.town].filter(Boolean).length ? ` — ${[lookup.place.area, lookup.place.town].filter(Boolean).join(', ')}` : ''}
            {lookup.place.distanceM != null ? ` · ${lookup.place.distanceM} m from the point` : ''}
          </p>
          <p className="sm-muted">
            Filled from {lookup.place.provider}: {filled.join(', ') || 'nothing'}. Check the details and edit them if they are wrong.
            {!lookup.place.name && ' No shop name was found here — type it yourself.'}
          </p>
        </>
      )}
      {lookup.status === 'no-results' && <p className="sm-muted">No named place was found at these coordinates. Type the shop details yourself.</p>}
      {['error', 'invalid', 'not-configured'].includes(lookup.status) && <p className="sm-muted">{lookup.message}</p>}
      {others.length > 0 && (
        <div className="sm-place-others">
          <span className="sm-muted">Not the right place? Other places nearby:</span>
          {others.map((c) => (
            <button key={`${c.name}-${c.distanceM}`} type="button" className="sm-actions-btn" onClick={() => onPick({ ...c, town: c.town || lookup.place?.town, area: c.area || lookup.place?.area, address: c.address || lookup.place?.address })}>
              {c.name} · {c.distanceM} m
            </button>
          ))}
        </div>
      )}
      {existing.length > 0 && (
        <p className="at-form-alert" role="alert">
          Already in your shops: {existing.map((e) => `${e.shopName} (${e.distanceM} m away)`).join(', ')}. Check this is not the same shop before saving.
        </p>
      )}
    </div>
  )
}

export function AddShopModal({ companyId, reps = [], canAssign = false, onClose, onCreated }) {
  const [form, setForm] = useState({
    shopName: '',
    town: '',
    area: '',
    address: '',
    geofenceRadius: String(GEOFENCE_RADIUS_M),
  })
  const [loc, setLoc] = useState(null)
  const [assignStaffIds, setAssignStaffIds] = useState([])
  const [errors, setErrors] = useState({})
  const [saving, setSaving] = useState(false)

  // Coordinates → place details. Fills empty fields (or ones it filled itself);
  // never overwrites what HR typed unless HR picks another place.
  const [point, setPoint] = useState(null)
  const [lookup, setLookup] = useState({ status: 'idle', candidates: [] })
  const autoFilled = useRef({})
  const pointKey = point ? `${point.latitude.toFixed(6)},${point.longitude.toFixed(6)}` : ''
  const fillFrom = (place, { overwrite = false } = {}) => {
    const found = { shopName: place.name, town: place.town, area: place.area, address: place.address }
    setForm((prev) => {
      const next = { ...prev }
      for (const [field, value] of Object.entries(found)) {
        if (!value) continue
        const current = String(prev[field] ?? '').trim()
        if (overwrite || !current || current === autoFilled.current[field]) {
          next[field] = value
          autoFilled.current[field] = value
        }
      }
      return next
    })
    setErrors((prev) => {
      const next = { ...prev }
      for (const field of Object.keys(found)) if (found[field]) delete next[field]
      return next
    })
  }
  useEffect(() => {
    if (!pointKey) return undefined
    let active = true
    setLookup({ status: 'loading', candidates: [] })
    const timer = setTimeout(async () => {
      const result = await reverseGeocode(point.latitude, point.longitude)
      if (!active) return
      setLookup(result)
      if (result.place) fillFrom(result.place)
    }, 400)
    return () => { active = false; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pointKey])

  useEffect(() => {
    const onEscape = (e) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [onClose])

  const updateField = (field, value) => {
    setForm((prev) => ({ ...prev, [field]: value }))
    setErrors((prev) => {
      if (!prev[field] && !prev.form) return prev
      const next = { ...prev }
      delete next[field]
      delete next.form
      return next
    })
  }

  const toggleStaff = (staffId) => {
    setAssignStaffIds((prev) =>
      prev.includes(staffId) ? prev.filter((id) => id !== staffId) : [...prev, staffId],
    )
    setErrors((prev) => {
      if (!prev.assignStaffIds && !prev.form) return prev
      const next = { ...prev }
      delete next.assignStaffIds
      delete next.form
      return next
    })
  }

  const handleSubmit = async (e) => {
    e?.preventDefault?.()
    if (saving) return
    const validationErrors = validateHrShopForm({ ...form, companyId })
    if (Object.keys(validationErrors).length) {
      setErrors(validationErrors)
      return
    }
    setSaving(true)
    setErrors({})
    const payload = buildCreateShopPayload(companyId, form, loc, assignStaffIds)
    const res = await createShop(payload)
    setSaving(false)
    if (res?.errors || res?.error) {
      setErrors(res.errors ?? { form: res.error })
      return
    }
    onCreated?.(res?.shop ?? null)
    onClose()
  }

  return (
    <div
      className="sm-modal-overlay"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="sm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-shop-modal-title"
        style={{ maxWidth: 640 }}
      >
        <div className="sm-modal-head">
          <div>
            <h3 id="add-shop-modal-title">Add shop manually</h3>
            <p>Add a new branch, mall, or supermarket to the company directory.</p>
          </div>
          <button
            type="button"
            className="sm-modal-close"
            style={{ minWidth: 44, minHeight: 44 }}
            onClick={onClose}
            aria-label="Close"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M18 6 6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </button>
        </div>

        <form className="sm-modal-body" onSubmit={handleSubmit}>
          {(errors.form || errors.assignStaffIds) && (
            <p className="at-form-alert" role="alert">
              {errors.form || errors.assignStaffIds}
            </p>
          )}

          <div className="form-grid">
            <div className="form-field">
              <label className="form-label" htmlFor="hr-add-shop-name">
                Shop Name <span className="required-tag">Required</span>
              </label>
              <input
                id="hr-add-shop-name"
                className={`form-input${errors.shopName ? ' has-error' : ''}`}
                style={{ minHeight: 44, fontSize: 16 }}
                value={form.shopName}
                placeholder="e.g. Melcom Spintex, China Mall"
                autoComplete="off"
                aria-required="true"
                aria-invalid={Boolean(errors.shopName)}
                onChange={(e) => updateField('shopName', e.target.value)}
              />
              {errors.shopName && (
                <span className="field-error" role="alert">
                  {errors.shopName}
                </span>
              )}
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="hr-add-shop-town">
                City / Town <span className="required-tag">Required</span>
              </label>
              <input
                id="hr-add-shop-town"
                className={`form-input${errors.town ? ' has-error' : ''}`}
                style={{ minHeight: 44, fontSize: 16 }}
                value={form.town}
                placeholder="e.g. Accra, Kumasi, Tema"
                autoComplete="off"
                aria-required="true"
                aria-invalid={Boolean(errors.town)}
                onChange={(e) => updateField('town', e.target.value)}
              />
              {errors.town && (
                <span className="field-error" role="alert">
                  {errors.town}
                </span>
              )}
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="hr-add-shop-area">
                Area <span className="optional-tag">(optional)</span>
              </label>
              <input
                id="hr-add-shop-area"
                className="form-input"
                style={{ minHeight: 44, fontSize: 16 }}
                value={form.area}
                placeholder="e.g. Spintex Road, Osu"
                autoComplete="off"
                onChange={(e) => updateField('area', e.target.value)}
              />
            </div>

            <div className="form-field">
              <label className="form-label" htmlFor="hr-add-shop-radius">
                Geofence radius (m)
              </label>
              <input
                id="hr-add-shop-radius"
                className={`form-input${errors.geofenceRadius ? ' has-error' : ''}`}
                style={{ minHeight: 44, fontSize: 16 }}
                inputMode="numeric"
                value={form.geofenceRadius}
                placeholder="150"
                aria-invalid={Boolean(errors.geofenceRadius)}
                onChange={(e) => updateField('geofenceRadius', e.target.value)}
              />
              {errors.geofenceRadius && (
                <span className="field-error" role="alert">
                  {errors.geofenceRadius}
                </span>
              )}
            </div>

            <div className="form-field is-full">
              <label className="form-label" htmlFor="hr-add-shop-address">
                Address <span className="optional-tag">(optional)</span>
              </label>
              <input
                id="hr-add-shop-address"
                className="form-input"
                style={{ minHeight: 44, fontSize: 16 }}
                value={form.address}
                placeholder="e.g. Near Coca-Cola Roundabout"
                autoComplete="off"
                onChange={(e) => updateField('address', e.target.value)}
              />
            </div>
          </div>

          <ShopLocationPicker
            shop={{
              shopName: form.shopName,
              town: form.town,
              area: form.area,
              address: form.address,
            }}
            value={loc}
            onChange={(next) => { setLoc(next); if (next) setPoint({ latitude: next.latitude, longitude: next.longitude }) }}
            onPoint={setPoint}
          />

          <PlaceFound lookup={lookup} onPick={(place) => fillFrom(place, { overwrite: true })} />

          {canAssign && reps.length > 0 && (
            <StaffShopChecklist
              reps={reps}
              selectedIds={assignStaffIds}
              onToggle={toggleStaff}
              disabled={saving}
              label="Assign shop to field staff (adds to their assigned shops)"
            />
          )}

          <div className="sm-alert-actions">
            <button
              type="submit"
              className="btn btn-primary"
              style={{ minHeight: 44 }}
              disabled={saving}
            >
              {saving
                ? 'Saving shop…'
                : assignStaffIds.length > 0
                  ? `Save shop & assign (${assignStaffIds.length})`
                  : 'Save shop'}
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              style={{ minHeight: 44 }}
              onClick={onClose}
            >
              Cancel
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/** Confirm removing a shop. The server refuses while staff still have it on their list. */
export function RemoveShopModal({ shop, assigned = [], onClose, onRemoved }) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    const onEscape = (e) => { if (e.key === 'Escape' && !saving) onClose() }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [onClose, saving])
  const blocked = assigned.length > 0

  const confirm = async () => {
    setSaving(true)
    setError('')
    const result = await removeShop(shop.shopId)
    setSaving(false)
    if (result?.errors || result?.error) {
      setError(result.errors?.form || result.error || 'The shop could not be removed. Please try again.')
      return
    }
    onRemoved?.()
    onClose()
  }

  return (
    <div className="sm-modal-overlay" role="presentation" onClick={(e) => { if (e.target === e.currentTarget && !saving) onClose() }}>
      <div className="sm-modal" role="dialog" aria-modal="true" aria-labelledby="remove-shop-title" style={{ maxWidth: 520 }}>
        <div className="sm-modal-head">
          <div>
            <h3 id="remove-shop-title">Remove shop</h3>
            <p>{shop.shopName}{shop.addressLine ? ` — ${shop.addressLine}` : ''}</p>
          </div>
          <button type="button" className="sm-modal-close" style={{ minWidth: 44, minHeight: 44 }} onClick={onClose} disabled={saving} aria-label="Close">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          </button>
        </div>
        <div className="sm-modal-body">
          {blocked ? (
            <p className="at-form-alert" role="alert">
              {assigned.length} employee{assigned.length === 1 ? ' has' : 's have'} this shop on their list:{' '}
              {assigned.map((r) => r.fullName).join(', ')}. Use <strong>Assign field staff</strong> on another shop to move
              them first, then remove this one.
            </p>
          ) : (
            <p style={{ lineHeight: 1.5 }}>
              The shop leaves the directory, registration and check-in. Past attendance, visits and verifications at
              this shop are kept. An employee who registers a shop with the same name later brings it back.
            </p>
          )}
          {error && <p className="at-form-alert" role="alert">{error}</p>}
          <div className="sm-alert-actions">
            {!blocked && (
              <button type="button" className="btn btn-danger" style={{ minHeight: 44 }} onClick={confirm} disabled={saving}>
                {saving ? 'Removing…' : 'Remove shop'}
              </button>
            )}
            <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={onClose} disabled={saving}>
              {blocked ? 'Close' : 'Cancel'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function ShopsPanel({
  shops,
  reps,
  companyId = '',
  onChanged,
  onViewShop,
  canAssign = true,
  defaultAdding = false,
}) {
  const [assigning, setAssigning] = useState(null)
  const [locating, setLocating] = useState(null)
  const [adding, setAdding] = useState(defaultAdding)
  const [removing, setRemoving] = useState(null)
  const [query, setQuery] = useState('')

  useCacheVersion()
  const visibleShops = useMemo(() => shops.filter((s) => shopMatches(s, query)), [shops, query])
  const suggested = pendingLocationProposals()
  const resolvedCompanyId =
    companyId || shops?.[0]?.companyId || reps?.[0]?.companyId || ''

  const repsFor = (shopId) => reps.filter((r) => repHasShop(r, shopId))

  return (
    <>
      <div className="sm-shop-search">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="2" />
          <path d="m20 20-3.5-3.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
        <input
          type="search"
          className="form-input"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search shops by name, town, area or address…"
          aria-label="Search shops"
          autoComplete="off"
        />
        <span className="sm-muted" aria-live="polite">
          {query.trim() ? `${visibleShops.length} of ${shops.length} shops` : `${shops.length} shops`}
        </span>
      </div>

      {canAssign && resolvedCompanyId && (
        <div
          className="sm-shops-toolbar"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '12px 16px',
            borderBottom: '1px solid var(--rule)',
          }}
        >
          <span className="sm-muted" style={{ fontSize: 13 }}>
            Add a new branch, mall, or supermarket directly with map pin, manual coordinates, and employee assignments.
          </span>
          <button
            type="button"
            className="btn btn-primary"
            style={{ minHeight: 44 }}
            onClick={() => setAdding(true)}
          >
            + Add shop manually
          </button>
        </div>
      )}

      {visibleShops.length === 0 && (
        <p className="sm-empty" style={{ padding: 24 }}>
          {query.trim() ? <>No shops match &ldquo;{query.trim()}&rdquo;.</> : 'No shops yet.'}
        </p>
      )}

      <div className="sm-shop-grid">
        {visibleShops.map((shop) => {
          const assigned = repsFor(shop.shopId)
          return (
            <div className="sm-shop-card" key={shop.shopId}>
              <div className="sm-shop-head">
                <div>
                  <h4 className="sm-shop-name">{shop.shopName}</h4>
                  <p className="sm-shop-address">{shop.addressLine}</p>
                </div>
                <span className="sm-shop-status">{shop.status}</span>
              </div>

              {canAssign && suggested.has(shop.shopId) && (
                <button type="button" className="sm-shop-suggested" onClick={() => setLocating(shop)}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <path d="M12 21s-7-5.1-7-11a7 7 0 1 1 14 0c0 5.9-7 11-7 11z" stroke="currentColor" strokeWidth="2" />
                    <path d="M12 7v4M12 13.5v.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                  Location suggested. Review
                </button>
              )}

              <div className="sm-location-panel">
                <div className="sm-location-row">
                  <span className="sm-detail-label">GPS latitude</span>
                  <span className="sm-location-value">{shop.latitude != null ? shop.latitude.toFixed(4) : 'Not set'}</span>
                </div>
                <div className="sm-location-row">
                  <span className="sm-detail-label">GPS longitude</span>
                  <span className="sm-location-value">{shop.longitude != null ? shop.longitude.toFixed(4) : 'Not set'}</span>
                </div>
                <div className="sm-geofence-visual">
                  <span className="sm-geofence-ring" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
                      <path d="M12 21s-7-5.1-7-11a7 7 0 1 1 14 0c0 5.9-7 11-7 11z" stroke="currentColor" strokeWidth="2" />
                      <circle cx="12" cy="10" r="2.5" stroke="currentColor" strokeWidth="2" />
                    </svg>
                  </span>
                  <span className="sm-geofence-text">
                    Geofence radius: <strong>{shop.geofenceRadius ?? GEOFENCE_RADIUS_M} metres</strong>.
                    Verification passes only inside this ring.
                  </span>
                </div>
              </div>

              <div>
                <span className="sm-detail-label">
                  Assigned representatives ({assigned.length})
                </span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
                  {assigned.length === 0 && (
                    <span className="sm-muted">No representatives assigned.</span>
                  )}
                  {assigned.map((rep) => (
                    <span key={rep.employeeId} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, fontWeight: 600 }}>
                      <span className="sm-avatar sm-avatar-fallback" style={{ width: 26, height: 26, fontSize: 10.5 }}>
                        {initials(rep.fullName)}
                      </span>
                      {rep.fullName}
                    </span>
                  ))}
                </div>
              </div>

              <div className="sm-alert-actions">
                {canAssign && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => setAssigning(shop)}
                  >
                    Assign field staff
                  </button>
                )}
                {canAssign && (
                  <button type="button" className="btn btn-secondary" onClick={() => setLocating(shop)}>
                    {shop.latitude == null ? 'Set location' : 'Change location'}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => onViewShop(shop)}
                >
                  View location
                </button>
                {canAssign && (
                  <button type="button" className="btn btn-outline sm-shop-remove" onClick={() => setRemoving(shop)}>
                    Remove shop
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>

      {adding && resolvedCompanyId && (
        <AddShopModal
          companyId={resolvedCompanyId}
          reps={reps}
          canAssign={canAssign}
          onClose={() => setAdding(false)}
          onCreated={() => onChanged?.()}
        />
      )}

      {locating && (
        <LocationModal
          shop={locating}
          proposals={suggested.get(locating.shopId) ?? []}
          reps={reps}
          canAssign={canAssign}
          onClose={() => setLocating(null)}
          onSaved={onChanged}
        />
      )}

      {removing && (
        <RemoveShopModal
          shop={removing}
          assigned={repsFor(removing.shopId)}
          onClose={() => setRemoving(null)}
          onRemoved={onChanged}
        />
      )}

      {assigning && (
        <AssignModal
          shop={assigning}
          reps={reps}
          onClose={() => setAssigning(null)}
          onAssigned={onChanged}
        />
      )}
    </>
  )
}
