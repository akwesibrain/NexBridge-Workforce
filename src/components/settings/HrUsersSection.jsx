import { useCallback, useEffect, useState } from 'react'
import { can } from '../../services/permissionsService'
import {
  addJobRole,
  cancelInvite,
  createHrRole,
  deleteHrRole,
  deleteHrUser,
  deleteJobRole,
  hrSetupUrl,
  inviteHrUser,
  listHrAccess,
  resendInvite,
  resetHrAuthenticator,
  setHrUserStatus,
  updateHrUserRole,
} from '../../services/onboardingService'
import { formatAccraDateTime } from '../../utils/accraTime'
import LinkResult from '../hr/LinkResult'
import { ConfirmChange, Field, SectionCard } from './SettingsKit'
import ResetPasswordDialog from './ResetPasswordDialog'

const BLANK = { name: '', email: '', phone: '' }
const BLANK_ROLE = { label: '', description: '' }

/**
 * Who can use the HR portal, HR portal roles, and employee job roles.
 * HR can invite people, assign/create/delete roles, and deactivate or permanently delete HR accounts.
 */
export default function HrUsersSection({ user }) {
  const readOnly = !can(user, 'settings', 'edit')
  const [access, setAccess] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [form, setForm] = useState(BLANK)
  const [roleForm, setRoleForm] = useState(BLANK_ROLE)
  const [jobRoleInput, setJobRoleInput] = useState('')
  const [errors, setErrors] = useState({})
  const [flash, setFlash] = useState('')
  const [link, setLink] = useState(null)
  const [confirming, setConfirming] = useState(null)
  const [resetting, setResetting] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    listHrAccess().then((data) => { setAccess(data); setLoadError('') }).catch((failure) => setLoadError(failure.message))
  }, [])

  useEffect(() => { load() }, [load])

  const run = async (action, onDone) => {
    setBusy(true)
    setErrors({})
    setFlash('')
    try {
      const result = await action()
      if (result?.errors || result?.error) {
        setErrors(result.errors ?? { form: result.error })
        return
      }
      onDone(result)
      load()
    } finally {
      setBusy(false)
    }
  }

  const invite = (e) => {
    e.preventDefault()
    const targetPhone = form.phone
    run(() => inviteHrUser(form), (r) => {
      setLink({ name: form.name.trim(), phone: targetPhone, ...r })
      setForm(BLANK)
    })
  }

  const relink = (inv) => run(() => resendInvite(inv.id), (r) => setLink({ name: inv.name, phone: inv.phone, ...r }))

  const handleAddRole = (e) => {
    e.preventDefault()
    run(() => createHrRole(roleForm), (r) => {
      setFlash(`Created role "${r.role?.label ?? roleForm.label.trim()}".`)
      setRoleForm(BLANK_ROLE)
    })
  }

  const handleAddJobRole = (e) => {
    e.preventDefault()
    const trimmed = jobRoleInput.trim()
    if (!trimmed) return
    run(() => addJobRole(trimmed), () => {
      setFlash(`Added employee job role "${trimmed}".`)
      setJobRoleInput('')
    })
  }

  const handleRoleChange = (targetUser, roleId) => {
    run(() => updateHrUserRole(targetUser.id, roleId), (r) => {
      setFlash(`Assigned ${targetUser.name} to role "${r.roleLabel ?? roleId}".`)
    })
  }

  const confirm = () => {
    const { kind, target } = confirming
    setConfirming(null)
    if (kind === 'authenticator') {
      run(() => resetHrAuthenticator(target.id), () => setFlash(`${target.name}'s authenticator was reset. They set up a new one at their next sign-in.`))
    } else if (kind === 'cancel') {
      run(() => cancelInvite(target.id), () => {
        if (link?.name === target.name) setLink(null)
        setFlash(`The invite for ${target.name} was cancelled. Its link no longer works.`)
      })
    } else if (kind === 'delete-user') {
      run(() => deleteHrUser(target.id), () => setFlash(`Permanently deleted HR account ${target.name} (${target.email}).`))
    } else if (kind === 'delete-role') {
      run(() => deleteHrRole(target.id), () => setFlash(`Deleted HR role "${target.label}".`))
    } else if (kind === 'delete-job-role') {
      run(() => deleteJobRole(target.title), () => setFlash(`Deleted employee job role "${target.title}".`))
    } else {
      const status = kind === 'remove' ? 'inactive' : 'active'
      run(() => setHrUserStatus(target.id, status), () => setFlash(status === 'inactive'
        ? `${target.name} can no longer use the HR portal.`
        : `${target.name} can use the HR portal again.`))
    }
  }

  const users = access?.users ?? []
  const invites = access?.invites ?? []
  const roles = access?.roles ?? [{ id: 'hr-manager', label: 'HR Manager', description: 'Full access', isSystem: true }]
  const jobRoles = access?.jobRoles ?? []

  return (
    <SectionCard
      title="HR users & roles"
      description="Manage HR portal accounts, HR roles, and employee job roles. HR can deactivate or permanently delete accounts and delete custom or unused roles."
      readOnly={readOnly}
      readOnlyReason={readOnly ? 'Managing HR users and roles needs Settings → Edit.' : null}
      flash={flash}
      error={errors.form ?? loadError}
    >
      {!readOnly && (
        <form className="st-grid hol-form" onSubmit={invite} noValidate>
          <Field id="hu-name" label="Full name" error={errors.name}>
            <input id="hu-name" className="sh-form-input" maxLength={80} autoComplete="off" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field id="hu-email" label="Email" hint="They sign in with this." error={errors.email}>
            <input id="hu-email" type="email" className="sh-form-input" maxLength={120} autoComplete="off" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
          </Field>
          <Field id="hu-phone" label="Phone (optional)" hint="The setup link is texted here." error={errors.phone}>
            <input id="hu-phone" className="sh-form-input" inputMode="tel" maxLength={20} autoComplete="off" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          </Field>
          <div className="st-field hol-add">
            <button type="submit" className="btn btn-primary at-btn" disabled={busy}>Invite</button>
          </div>
        </form>
      )}

      {link && (
        <div className="hu-link">
          <h4 className="sm-section-title">Setup link for {link.name}</h4>
          <p className="sm-muted">They open it, choose a password, then set up their authenticator app.</p>
          <LinkResult url={hrSetupUrl(link.token, link.appUrl)} phone={link.phone} {...link} />
          <div className="sm-alert-actions">
            <button type="button" className="btn btn-secondary" onClick={() => setLink(null)}>Done</button>
          </div>
        </div>
      )}

      {invites.length > 0 && (
        <>
          <h4 className="sm-section-title hol-title">Invited</h4>
          <ul className="hol-list">
            {invites.map((inv) => (
              <li key={inv.id} className="hol-item">
                <span className="hol-name">{inv.name}<span className="sm-muted"> · {inv.email}</span></span>
                <span className="hol-date">{inv.expiresAt ? `Link expires ${formatAccraDateTime(inv.expiresAt)}` : 'Link expired'}</span>
                <span className="at-badge at-tone-warn">Invited</span>
                {!readOnly ? (
                  <span className="wd-actions">
                    <button type="button" className="sm-actions-btn" disabled={busy} onClick={() => relink(inv)}>Send new link</button>
                    <button type="button" className="sm-actions-btn" disabled={busy} onClick={() => setConfirming({ kind: 'cancel', target: inv })}>Cancel invite</button>
                  </span>
                ) : <span className="hol-spacer" aria-hidden="true" />}
              </li>
            ))}
          </ul>
        </>
      )}

      <h4 className="sm-section-title hol-title">People with access</h4>
      {!access && !loadError && <p className="sm-muted" role="status">Loading…</p>}
      {access && (
        <ul className="hol-list">
          {users.map((u) => {
            const active = u.status === 'active'
            const isMe = u.id === user.id
            return (
              <li key={u.id} className={`hol-item${active ? '' : ' is-past'}`}>
                <span className="hol-name">
                  {u.name}{isMe ? ' (you)' : ''}
                  <span className="sm-muted"> · {u.email}</span>
                </span>
                <span className="hol-date">
                  {!readOnly && roles.length > 0 ? (
                    <select
                      className="sh-form-select"
                      aria-label={`Role for ${u.name}`}
                      style={{ minHeight: 34, padding: '4px 8px', fontSize: 13 }}
                      value={u.roleId ?? 'hr-manager'}
                      disabled={busy}
                      onChange={(e) => handleRoleChange(u, e.target.value)}
                    >
                      {roles.map((r) => (
                        <option key={r.id} value={r.id}>{r.label}</option>
                      ))}
                    </select>
                  ) : (
                    <span>{u.roleLabel || 'HR Manager'}</span>
                  )}
                </span>
                <span className={`at-badge at-tone-${active ? 'ok' : 'muted'}`}>{active ? 'Active' : 'Removed'}</span>
                {!readOnly && !isMe ? (
                  <span className="wd-actions">
                    {active && (
                      <>
                        <button type="button" className="sm-actions-btn" disabled={busy} onClick={() => { setFlash(''); setResetting(u) }}>Reset password</button>
                        <button type="button" className="sm-actions-btn" disabled={busy} onClick={() => setConfirming({ kind: 'authenticator', target: u })}>Reset authenticator</button>
                      </>
                    )}
                    <button type="button" className="sm-actions-btn" disabled={busy} onClick={() => setConfirming({ kind: active ? 'remove' : 'restore', target: u })}>
                      {active ? 'Remove access' : 'Restore access'}
                    </button>
                    <button
                      type="button"
                      className="sm-actions-btn"
                      style={{ color: 'var(--crit, #dc2626)' }}
                      disabled={busy}
                      onClick={() => setConfirming({ kind: 'delete-user', target: u })}
                    >
                      Delete account
                    </button>
                  </span>
                ) : <span className="hol-spacer" aria-hidden="true" />}
              </li>
            )
          })}
        </ul>
      )}

      <h4 className="sm-section-title hol-title">HR portal roles</h4>
      {!readOnly && (
        <form className="st-grid hol-form" onSubmit={handleAddRole} noValidate>
          <Field id="hr-role-label" label="Role name" error={errors.label}>
            <input
              id="hr-role-label"
              className="sh-form-input"
              maxLength={60}
              placeholder="e.g. Payroll Officer, Branch Supervisor"
              value={roleForm.label}
              onChange={(e) => setRoleForm({ ...roleForm, label: e.target.value })}
            />
          </Field>
          <Field id="hr-role-desc" label="Description (optional)">
            <input
              id="hr-role-desc"
              className="sh-form-input"
              maxLength={200}
              placeholder="What this role manages"
              value={roleForm.description}
              onChange={(e) => setRoleForm({ ...roleForm, description: e.target.value })}
            />
          </Field>
          <div className="st-field hol-add">
            <button type="submit" className="btn btn-secondary at-btn" disabled={busy || !roleForm.label.trim()}>
              Add HR role
            </button>
          </div>
        </form>
      )}
      <ul className="hol-list">
        {roles.map((r) => (
          <li key={r.id} className="hol-item">
            <span className="hol-name">
              {r.label}
              {r.description ? <span className="sm-muted"> · {r.description}</span> : null}
            </span>
            <span className={`at-badge at-tone-${r.isSystem ? 'ok' : 'muted'}`}>
              {r.isSystem ? 'System role' : 'Custom role'}
            </span>
            {!readOnly && !r.isSystem ? (
              <span className="wd-actions">
                <button
                  type="button"
                  className="sm-actions-btn"
                  style={{ color: 'var(--crit, #dc2626)' }}
                  disabled={busy}
                  onClick={() => setConfirming({ kind: 'delete-role', target: r })}
                >
                  Delete role
                </button>
              </span>
            ) : <span className="hol-spacer" aria-hidden="true" />}
          </li>
        ))}
      </ul>

      <h4 className="sm-section-title hol-title">Employee job roles (registration & onboarding)</h4>
      {!readOnly && (
        <form className="st-grid hol-form" onSubmit={handleAddJobRole} noValidate>
          <Field id="job-role-title" label="Job position / role" error={errors.title}>
            <input
              id="job-role-title"
              className="sh-form-input"
              maxLength={60}
              placeholder="e.g. Storekeeper, Cashier, Promoters"
              value={jobRoleInput}
              onChange={(e) => setJobRoleInput(e.target.value)}
            />
          </Field>
          <div className="st-field hol-add">
            <button type="submit" className="btn btn-secondary at-btn" disabled={busy || !jobRoleInput.trim()}>
              Add job role
            </button>
          </div>
        </form>
      )}
      {jobRoles.length > 0 && (
        <ul className="hol-list">
          {jobRoles.map((title) => (
            <li key={title} className="hol-item">
              <span className="hol-name">{title}</span>
              {!readOnly && jobRoles.length > 1 ? (
                <span className="wd-actions">
                  <button
                    type="button"
                    className="sm-actions-btn"
                    style={{ color: 'var(--crit, #dc2626)' }}
                    disabled={busy}
                    onClick={() => setConfirming({ kind: 'delete-job-role', target: { title } })}
                  >
                    Delete role
                  </button>
                </span>
              ) : <span className="hol-spacer" aria-hidden="true" />}
            </li>
          ))}
        </ul>
      )}

      {confirming && (
        <ConfirmChange
          title={{
            remove: `Remove ${confirming.target.name}'s access?`,
            restore: `Restore ${confirming.target.name}'s access?`,
            'delete-user': `Permanently delete ${confirming.target.name}'s HR account?`,
            'delete-role': `Delete HR role "${confirming.target.label}"?`,
            'delete-job-role': `Delete employee job role "${confirming.target.title}"?`,
            cancel: `Cancel the invite for ${confirming.target.name}?`,
            authenticator: `Reset ${confirming.target.name}'s authenticator?`,
          }[confirming.kind]}
          lines={{
            remove: ['They are signed out on their next action and cannot sign in again.', 'Their past actions stay in the audit log.'],
            restore: ['They can sign in again with their existing password and authenticator app.'],
            'delete-user': [
              `Permanently removes ${confirming.target.email} from HR portal access and deletes their sign-in account.`,
              'All active sessions are ended immediately. Historical audit logs remain preserved.',
            ],
            'delete-role': [
              `Removes the "${confirming.target.label}" role from the HR portal.`,
              'Any HR users currently assigned to this role will revert to HR Manager.',
            ],
            'delete-job-role': [
              `Removes "${confirming.target.title}" from the quick-pick job role buttons on employee registration.`,
              'Existing employees already holding this title are not affected.',
            ],
            cancel: ['Their setup link stops working straight away.'],
            authenticator: [
              'Use this when they lost or changed their phone.',
              'Their authenticator app is removed and they are signed out on every device.',
              'At their next sign-in they scan a new QR code. Their password stays the same.',
            ],
          }[confirming.kind]}
          confirmLabel={{
            remove: 'Remove access',
            restore: 'Restore access',
            'delete-user': 'Delete account',
            'delete-role': 'Delete role',
            'delete-job-role': 'Delete role',
            cancel: 'Cancel invite',
            authenticator: 'Reset authenticator',
          }[confirming.kind]}
          onConfirm={confirm}
          onCancel={() => setConfirming(null)}
        />
      )}

      {resetting && (
        <ResetPasswordDialog
          target={resetting}
          onClose={() => setResetting(null)}
          onDone={(message) => { setFlash(message); load() }}
        />
      )}
    </SectionCard>
  )
}
