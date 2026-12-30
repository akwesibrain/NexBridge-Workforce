import { useEffect, useRef, useState } from 'react'
import { REP_STATUS, formatTime, initials } from './labels'

function ActionsMenu({ rep, onViewDetails, onViewHistory, onViewShop, onAssignShops, onTrackMovement }) {
  const [open, setOpen] = useState(false)
  const ref = useRef(null)

  useEffect(() => {
    if (!open) return undefined
    const onDocClick = (e) => {
      if (ref.current && !ref.current.contains(e.target)) setOpen(false)
    }
    const onEscape = (e) => {
      if (e.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDocClick)
    document.addEventListener('keydown', onEscape)
    return () => {
      document.removeEventListener('mousedown', onDocClick)
      document.removeEventListener('keydown', onEscape)
    }
  }, [open])

  const choose = (fn) => () => {
    setOpen(false)
    fn(rep)
  }

  return (
    <div className="sm-actions" ref={ref}>
      <button
        type="button"
        className="sm-actions-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        Actions
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="m6 9 6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="sm-menu" role="menu">
          <button type="button" role="menuitem" className="sm-menu-item" onClick={choose(onViewDetails)}>
            View Details
          </button>
          <button type="button" role="menuitem" className="sm-menu-item" onClick={choose(onViewHistory)}>
            View Verification History
          </button>
          <button type="button" role="menuitem" className="sm-menu-item" onClick={choose(onViewShop)}>
            View Assigned Shop
          </button>
          {onAssignShops && (
            <button type="button" role="menuitem" className="sm-menu-item" onClick={choose(onAssignShops)}>
              Assign / Add Shops
            </button>
          )}
          {onTrackMovement && (
            <button type="button" role="menuitem" className="sm-menu-item" onClick={choose(onTrackMovement)}>
              Track Live Movement
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Merchandiser monitoring table.
 * Shows only actual, past verification activity — never future schedules.
 */
export default function RepTable({ reps, onViewDetails, onViewHistory, onViewShop, onAssignShops, onTrackMovement }) {
  if (reps.length === 0) {
    return (
      <p className="sm-empty">
        No merchandisers match the selected filters.
      </p>
    )
  }

  return (
    <div className="sm-table-wrap">
      <table className="sm-table">
        <thead>
          <tr>
            <th>Employee</th>
            <th>Employee ID</th>
            <th>Phone Number</th>
            <th>Assigned Shop</th>
            <th>Current Attendance Status</th>
            <th>Last Verification</th>
            <th>Verification Progress</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {reps.map((rep) => {
            const status = REP_STATUS[rep.day.status]
            return (
              <tr key={rep.employeeId}>
                <td>
                  <button
                    type="button"
                    className="sm-rep-cell sm-rep-link"
                    onClick={() => onViewDetails(rep)}
                  >
                    {rep.profileImage ? (
                      <img className="sm-avatar" src={rep.profileImage} alt="" />
                    ) : (
                      <span className="sm-avatar sm-avatar-fallback">
                        {initials(rep.fullName)}
                      </span>
                    )}
                    {rep.fullName}
                  </button>
                </td>
                <td className="sm-mono">{rep.employeeId}</td>
                <td>{rep.phoneNumber}</td>
                <td>
                  {rep.shop?.shopName ?? '—'}
                  {Array.isArray(rep.assignedShops) && rep.assignedShops.length > 1 && (
                    <span className="sm-muted" style={{ display: 'block', fontSize: 12 }}>
                      +{rep.assignedShops.length - 1} more ({rep.assignedShops.slice(1).map((s) => s.shopName).join(', ')})
                    </span>
                  )}
                </td>
                <td>
                  <span className={`sm-status ${status.className}`}>{status.label}</span>
                </td>
                <td>
                  {rep.day.lastVerification ? (
                    <div className="sm-last-verify">
                      <span className="sm-mono">
                        {formatTime(rep.day.lastVerification.dispatchedAt)}
                      </span>
                      {Number.isFinite(rep.day.lastVerification.latitude) &&
                        Number.isFinite(rep.day.lastVerification.longitude) && (
                          <a
                            className="sm-map-link"
                            href={`https://www.google.com/maps?q=${rep.day.lastVerification.latitude},${rep.day.lastVerification.longitude}`}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            Open on Map
                          </a>
                        )}
                    </div>
                  ) : (
                    <span className="sm-muted">—</span>
                  )}
                </td>
                <td>
                  <span className="sm-progress">
                    <span className="sm-progress-track" aria-hidden="true">
                      <span
                        className={`sm-progress-fill${rep.day.completedCount >= (rep.day.checksPerDay ?? 3) ? ' is-complete' : ''}`}
                        style={{
                          width: `${Math.min(100, (rep.day.completedCount / Math.max(1, rep.day.checksPerDay ?? 3)) * 100)}%`,
                        }}
                      />
                    </span>
                    {rep.day.progress}
                  </span>
                </td>
                <td>
                  <ActionsMenu
                    rep={rep}
                    onViewDetails={onViewDetails}
                    onViewHistory={onViewHistory}
                    onViewShop={onViewShop}
                    onAssignShops={onAssignShops}
                    onTrackMovement={onTrackMovement}
                  />
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
