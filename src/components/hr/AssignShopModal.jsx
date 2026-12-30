import { useEffect, useMemo, useState } from 'react'
import { getShop, listShops } from '../../services/shopsService'
import {
  assignShop,
  getAssignmentHistory,
  getAssignmentWithShop,
  requiresShop,
} from '../../services/shopAssignmentService'
import {
  getVisitList,
  getVisitListHistory,
  saveVisitList,
} from '../../services/visitListService'
import { useCacheVersion } from '../../services/backend/cache'
import { MAX_SHOPS, MIN_SHOPS } from '../../utils/shopSelection'
import { AddShopModal } from '../sales-monitoring/ShopsPanel'

function formatDateTime(iso) {
  if (!iso) return '—'
  return new Date(iso).toLocaleString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

/**
 * HR action: view, reorder, remove, or add more assigned shops (1 to 7) for a
 * field employee, or create a brand-new shop manually (with GPS / map pin) and
 * add it directly to their assigned shops list.
 */
export default function AssignShopModal({ employee, onClose, onAssigned }) {
  useCacheVersion()
  const staffId = employee.staffId ?? employee.employeeId
  const isFieldList = requiresShop(employee.position)
  const initialIds = useMemo(() => {
    const list = getVisitList(staffId)
    if (list.length > 0) return list
    const single = getAssignmentWithShop(staffId)
    return single?.shopId ? [single.shopId] : []
  }, [staffId])

  const [selectedIds, setSelectedIds] = useState(initialIds)
  const [query, setQuery] = useState('')
  const [addingManual, setAddingManual] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const shops = listShops(employee.companyId)
  const current = getAssignmentWithShop(staffId)
  const history = getAssignmentHistory(staffId)
  const listHistory = getVisitListHistory(staffId)

  useEffect(() => {
    const onEscape = (e) => {
      if (e.key === 'Escape' && !addingManual) onClose()
    }
    document.addEventListener('keydown', onEscape)
    return () => document.removeEventListener('keydown', onEscape)
  }, [onClose, addingManual])

  const filteredShops = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return shops
    return shops.filter(
      (sh) =>
        selectedIds.includes(sh.shopId) ||
        String(sh.shopName ?? '').toLowerCase().includes(q) ||
        String(sh.town ?? '').toLowerCase().includes(q) ||
        String(sh.area ?? '').toLowerCase().includes(q) ||
        String(sh.address ?? '').toLowerCase().includes(q),
    )
  }, [shops, query, selectedIds])

  const toggleShop = (shopId) => {
    setError('')
    if (!isFieldList) {
      setSelectedIds([shopId])
      return
    }
    setSelectedIds((prev) => {
      if (prev.includes(shopId)) return prev.filter((id) => id !== shopId)
      if (prev.length >= MAX_SHOPS) return prev
      return [...prev, shopId]
    })
  }

  const makePrimary = (shopId) => {
    setError('')
    setSelectedIds((prev) => [shopId, ...prev.filter((id) => id !== shopId)])
  }

  const removeShop = (shopId) => {
    setError('')
    setSelectedIds((prev) => prev.filter((id) => id !== shopId))
  }

  const handleManualShopCreated = (createdShop) => {
    const newId = createdShop?.shopId || createdShop?.id
    if (newId) {
      setSelectedIds((prev) => {
        if (prev.includes(newId)) return prev
        if (!isFieldList) return [newId]
        if (prev.length >= MAX_SHOPS) return prev
        return [...prev, newId]
      })
    }
    setAddingManual(false)
  }

  const handleSave = async () => {
    if (saving) return
    if (selectedIds.length < MIN_SHOPS) {
      setError('Choose at least one shop to assign.')
      return
    }
    if (isFieldList && selectedIds.length > MAX_SHOPS) {
      setError(`Choose up to ${MAX_SHOPS} shops.`)
      return
    }
    setSaving(true)
    setError('')
    const result = isFieldList
      ? await saveVisitList({ employeeId: staffId, shopIds: selectedIds })
      : await assignShop(staffId, selectedIds[0])
    setSaving(false)
    if (result?.error || result?.errors) {
      setError(
        result?.errors?.shop ??
          result?.errors?.form ??
          result?.error ??
          'Could not save assigned shops.',
      )
      return
    }
    onAssigned?.()
    onClose()
  }

  const full = isFieldList && selectedIds.length >= MAX_SHOPS

  return (
    <>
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
          aria-label={`Assign shops to ${employee.fullName}`}
          style={{ maxWidth: 620 }}
        >
          <div className="sm-modal-head">
            <div>
              <h3>Assigned shops ({selectedIds.length}/{isFieldList ? MAX_SHOPS : 1})</h3>
              <p>
                {employee.fullName} · {staffId}
              </p>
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

          <div className="sm-modal-body">
            {error && <p className="at-form-alert" role="alert">{error}</p>}

            <section className="sm-section" style={{ padding: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                <h4 className="sm-section-title" style={{ margin: 0 }}>
                  Selected assigned shops
                </h4>
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ minHeight: 40, padding: '6px 12px', fontSize: 13 }}
                  disabled={full || saving}
                  onClick={() => setAddingManual(true)}
                >
                  + Add shop manually
                </button>
              </div>

              {selectedIds.length === 0 ? (
                <p className="sm-muted" style={{ margin: 0, fontSize: 13.5 }}>
                  No shops assigned yet. Tick shops from the directory below or click <strong>+ Add shop manually</strong>.
                </p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {selectedIds.map((id, idx) => {
                    const sh = getShop(id) || shops.find((s) => s.shopId === id)
                    return (
                      <div
                        key={id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          padding: '8px 10px',
                          borderRadius: 'var(--radius-sm)',
                          border: '1px solid var(--rule)',
                          background: idx === 0 ? 'var(--brand-soft, rgba(16, 185, 129, 0.08))' : 'var(--surface, #fff)',
                        }}
                      >
                        <div>
                          <strong style={{ fontSize: 14 }}>
                            {idx + 1}. {sh?.shopName ?? id}
                          </strong>{' '}
                          {idx === 0 && (
                            <span className="at-badge at-tone-ok" style={{ marginLeft: 4 }}>
                              Main shop
                            </span>
                          )}
                          {sh && sh.latitude == null && (
                            <span className="at-badge at-tone-warn" style={{ marginLeft: 4 }}>
                              GPS not set
                            </span>
                          )}
                          {sh?.addressLine && (
                            <span className="sm-muted" style={{ display: 'block', fontSize: 12.5 }}>
                              {sh.addressLine}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          {idx > 0 && (
                            <button
                              type="button"
                              className="sm-actions-btn"
                              style={{ minHeight: 36, fontSize: 12.5 }}
                              onClick={() => makePrimary(id)}
                              disabled={saving}
                            >
                              Make main
                            </button>
                          )}
                          <button
                            type="button"
                            className="sm-actions-btn"
                            style={{ minHeight: 36, fontSize: 12.5 }}
                            onClick={() => removeShop(id)}
                            disabled={saving}
                            aria-label={`Remove ${sh?.shopName ?? id}`}
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </section>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
                <label className="sm-detail-label" htmlFor="assign-shop-search">
                  Add more shops from directory ({shops.length} available)
                </label>
                {isFieldList && (
                  <span className="sm-muted" style={{ fontSize: 12.5 }}>
                    {full ? `Maximum ${MAX_SHOPS} shops selected` : `${MAX_SHOPS - selectedIds.length} more allowed`}
                  </span>
                )}
              </div>
              <input
                id="assign-shop-search"
                type="search"
                className="form-input"
                style={{ minHeight: 44, fontSize: 16, marginBottom: 8 }}
                placeholder="Search shop, mall, supermarket, town or area…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <div
                role="group"
                aria-label="Company shops"
                style={{
                  maxHeight: 220,
                  overflowY: 'auto',
                  border: '1px solid var(--rule)',
                  borderRadius: 'var(--radius-md)',
                  padding: 8,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                {filteredShops.map((shop) => {
                  const checked = selectedIds.includes(shop.shopId)
                  const disabled = saving || (!checked && full)
                  return (
                    <label
                      key={shop.shopId}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        minHeight: 44,
                        padding: '6px 10px',
                        borderRadius: 'var(--radius-sm)',
                        background: checked ? 'var(--brand-soft, rgba(16, 185, 129, 0.08))' : 'transparent',
                        opacity: disabled && !checked ? 0.55 : 1,
                        cursor: disabled ? 'not-allowed' : 'pointer',
                      }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <input
                          type={isFieldList ? 'checkbox' : 'radio'}
                          name="assign-shop-choice"
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleShop(shop.shopId)}
                        />
                        <span>
                          <strong style={{ display: 'block', fontSize: 14 }}>
                            {shop.shopName}
                            {current?.shopId === shop.shopId ? ' (current main)' : ''}
                          </strong>
                          <span className="sm-muted" style={{ fontSize: 12.5 }}>
                            {[shop.area, shop.town].filter(Boolean).join(', ') || shop.address || '—'}
                          </span>
                        </span>
                      </span>
                      {shop.latitude == null && (
                        <span className="at-badge at-tone-warn">No GPS pin</span>
                      )}
                    </label>
                  )
                })}
                {filteredShops.length === 0 && (
                  <div style={{ padding: 10 }}>
                    <p className="sm-muted" style={{ margin: '0 0 8px', fontSize: 13.5 }}>
                      No shops match &ldquo;{query}&rdquo;.
                    </p>
                    {!full && (
                      <button
                        type="button"
                        className="btn btn-secondary"
                        style={{ minHeight: 40 }}
                        onClick={() => setAddingManual(true)}
                      >
                        + Add &ldquo;{query.trim() || 'new shop'}&rdquo; manually
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>

            {(listHistory.length > 0 || history.length > 0) && (
              <section className="sm-section">
                <h4 className="sm-section-title">Assignment history</h4>
                <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {listHistory.length > 0
                    ? listHistory.slice(0, 6).map((entry, i) => (
                        <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13 }}>
                          <span style={{ fontWeight: 600, color: 'var(--ink)' }}>
                            {(entry.next ?? []).map((id) => getShop(id)?.shopName ?? id).join(', ') || 'None'}
                          </span>
                          <span className="sm-muted">{formatDateTime(entry.at)}</span>
                        </div>
                      ))
                    : history.slice(0, 6).map((entry, i) => {
                        const shop = shops.find((s) => s.shopId === entry.shopId)
                        return (
                          <div key={i} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13.5 }}>
                            <span style={{ fontWeight: 600, color: 'var(--ink)' }}>
                              {shop?.shopName ?? entry.shopId}
                            </span>
                            <span className="sm-muted">effective {formatDateTime(entry.effectiveDate)}</span>
                          </div>
                        )
                      })}
                </div>
              </section>
            )}

            <div className="sm-alert-actions">
              <button
                type="button"
                className="btn btn-primary"
                style={{ minHeight: 44 }}
                onClick={handleSave}
                disabled={selectedIds.length === 0 || saving}
              >
                {saving
                  ? 'Saving…'
                  : `Save assigned shops (${selectedIds.length})`}
              </button>
              <button type="button" className="btn btn-secondary" style={{ minHeight: 44 }} onClick={onClose}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      </div>

      {addingManual && (
        <AddShopModal
          companyId={employee.companyId}
          canAssign={false}
          onClose={() => setAddingManual(false)}
          onCreated={handleManualShopCreated}
        />
      )}
    </>
  )
}
