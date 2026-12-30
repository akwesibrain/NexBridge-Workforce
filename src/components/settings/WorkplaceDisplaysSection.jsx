import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { authorisedCompanies, can } from '../../services/permissionsService'
import {
  activateDisplayHere,
  addDisplay,
  DISPLAY_EXPIRY_OPTIONS,
  displayQrSettings,
  isDisplayExpired,
  listDisplays,
  newSetupLink,
  QR_STEP_PRESETS,
  resolveDisplayExpiry,
  saveDisplayQrSettings,
  setupUrl,
  setWorkplaceCodeRequired,
  switchOffDisplay,
  updateDisplayExpiry,
  workplaceCodeRequired,
} from '../../services/workplaceDisplayService'
import { formatAccraDateTime } from '../../utils/accraTime'
import { ConfirmChange, Field, SectionCard, Toggle } from './SettingsKit'

function toAccraDateTimeLocal(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  return new Date(ms).toISOString().slice(0, 16)
}

/**
 * Workplace QR displays: a tablet or laptop at each workplace shows a rotating QR code.
 * Every active display works universally for both Retail and Operations staff,
 * so one screen at a shared entrance serves everyone. Field staff keep their SMS and GPS checks.
 */
export default function WorkplaceDisplaysSection({ user, defaultCompanyId }) {
  const companies = authorisedCompanies(user)
  const backingCompanyId = defaultCompanyId ?? companies[0]?.id ?? 'retail'
  const initialQr = displayQrSettings()

  const [codeStepSeconds, setCodeStepSeconds] = useState(initialQr.codeStepSeconds)
  const [customStepMode, setCustomStepMode] = useState(
    () => !QR_STEP_PRESETS.some((p) => p.value === initialQr.codeStepSeconds),
  )
  const [passMinutes, setPassMinutes] = useState(initialQr.passMinutes)

  const [name, setName] = useState('')
  const [addExpiryMode, setAddExpiryMode] = useState('never')
  const [addExpiryCustom, setAddExpiryCustom] = useState('')

  const [editingExpiryId, setEditingExpiryId] = useState(null)
  const [editExpiryCustom, setEditExpiryCustom] = useState('')

  const [errors, setErrors] = useState({})
  const [flash, setFlash] = useState('')
  const [link, setLink] = useState(null)
  const [switchingOff, setSwitchingOff] = useState(null)
  const [busy, setBusy] = useState(false)
  const [, setVersion] = useState(0)

  const readOnly = !can(user, 'settings', 'edit')
  const displays = listDisplays()
  const anyRequired = companies.some((c) => workplaceCodeRequired(c.id))
  const savedQr = displayQrSettings()
  const qrDirty = Number(codeStepSeconds) !== savedQr.codeStepSeconds || Number(passMinutes) !== savedQr.passMinutes

  const run = async (action, onDone) => {
    setBusy(true)
    setErrors({})
    setFlash('')
    try {
      const result = await action()
      if (result?.errors) {
        setErrors(result.errors)
        return
      }
      onDone(result)
      setVersion((v) => v + 1)
    } finally {
      setBusy(false)
    }
  }

  const handlePresetChange = (rawValue) => {
    if (rawValue === 'custom') {
      setCustomStepMode(true)
      return
    }
    setCustomStepMode(false)
    setCodeStepSeconds(Number(rawValue))
  }

  const handleCustomSecondsChange = (rawValue) => {
    const next = rawValue === '' ? '' : Number(rawValue)
    setCodeStepSeconds(next)
    if (next !== '' && !QR_STEP_PRESETS.some((p) => p.value === next)) {
      setCustomStepMode(true)
    }
  }

  const saveQrRules = () => {
    const stepNum = Number(codeStepSeconds)
    const passNum = Number(passMinutes)
    const nextErrors = {}
    if (!Number.isInteger(stepNum) || stepNum < 15 || stepNum > 3600) {
      nextErrors.codeStepSeconds = 'Enter a whole number between 15 and 3600 seconds.'
    }
    if (!Number.isInteger(passNum) || passNum < 2 || passNum > 120) {
      nextErrors.passMinutes = 'Enter a whole number between 2 and 120 minutes.'
    }
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors)
      return
    }
    run(
      () => saveDisplayQrSettings({ codeStepSeconds: stepNum, passMinutes: passNum }),
      () => {
        setCustomStepMode(!QR_STEP_PRESETS.some((p) => p.value === stepNum))
        setFlash(`QR expiry rules saved (${stepNum}s code rotation, ${passNum} min phone pass). Active screens update within 30 seconds.`)
      },
    )
  }

  const add = (e) => {
    e.preventDefault()
    const resolvedExpiresAt = resolveDisplayExpiry(addExpiryMode, addExpiryCustom)
    if (resolvedExpiresAt === undefined) {
      setErrors({ expiresAt: 'Choose a valid expiration date and time.' })
      return
    }
    if (resolvedExpiresAt && Date.parse(resolvedExpiresAt) <= Date.now()) {
      setErrors({ expiresAt: 'Expiration time must be in the future.' })
      return
    }
    run(
      () => addDisplay(backingCompanyId, name, resolvedExpiresAt),
      (r) => {
        setLink({ id: r.id, name: name.trim(), token: r.setupToken, expiresAt: r.expiresAt })
        setName('')
        setAddExpiryMode('never')
        setAddExpiryCustom('')
      },
    )
  }

  const openHere = (display) =>
    run(
      () => activateDisplayHere(display.id),
      () => {
        if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open('/display', '_blank', 'noopener')
        }
        setFlash(`Opened live check-in QR for "${display.name}" in a new tab.`)
      },
    )

  const relink = (display) =>
    run(
      () => newSetupLink(display.id),
      (r) => setLink({ id: display.id, name: display.name, token: r.setupToken, expiresAt: r.expiresAt }),
    )

  const applyExpiryChange = (display, mode) => {
    const nextExpiresAt = resolveDisplayExpiry(mode, editExpiryCustom)
    if (nextExpiresAt === undefined) {
      setErrors({ expiresAt: 'Choose a valid custom expiration date and time.' })
      return
    }
    run(
      () => updateDisplayExpiry(display.id, nextExpiresAt),
      () => {
        setEditingExpiryId(null)
        setEditExpiryCustom('')
        if (mode === 'expire-now') {
          setFlash(`"${display.name}" has been marked expired. Its QR codes are paused until you extend its expiry.`)
        } else if (nextExpiresAt === null) {
          setFlash(`"${display.name}" now stays active with no expiry until switched off.`)
        } else {
          setFlash(`Updated expiry for "${display.name}" to ${formatAccraDateTime(nextExpiresAt)}.`)
        }
      },
    )
  }

  const switchOff = () => {
    const display = switchingOff
    setSwitchingOff(null)
    run(
      () => switchOffDisplay(display.id),
      () => {
        if (link?.name === display.name) setLink(null)
        setFlash(`"${display.name}" is switched off. Its QR codes no longer work.`)
      },
    )
  }

  const toggleRequired = (targetCompanyId, targetCompanyName, next) =>
    run(
      () => setWorkplaceCodeRequired(targetCompanyId, targetCompanyName ? next : next),
      () => {
        setFlash(
          next
            ? `Office staff at ${targetCompanyName} now have to scan a workplace QR code to check in or out.`
            : `Office staff at ${targetCompanyName} can check in without scanning a workplace QR code.`,
        )
      },
    )

  const selectedPresetValue = customStepMode || !QR_STEP_PRESETS.some((p) => p.value === Number(codeStepSeconds))
    ? 'custom'
    : String(codeStepSeconds)

  return (
    <SectionCard
      title="Workplace displays"
      description="A tablet or screen at each workplace shows a rotating QR code. Every display works universally for both Retail and Operations staff, so one screen at a shared workplace serves everyone. Sales reps, supervisors, and merchandisers are not affected; their SMS and GPS checks continue."
      readOnly={readOnly}
      readOnlyReason={readOnly ? 'Managing displays needs Settings → Edit.' : null}
      flash={flash}
      error={errors.form}
    >
      <div className="st-grid">
        {companies.map((c) => {
          const isRequired = workplaceCodeRequired(c.id)
          const toggleId = companies.length === 1 ? 'wd-required' : `wd-required-${c.id}`
          return (
            <Field
              key={c.id}
              id={toggleId}
              label={companies.length > 1 ? `Require the workplace QR code — ${c.name}` : 'Require the workplace QR code'}
              hint="Turn this on once at least one shared display is set up, or nobody in the office can check in."
              full={companies.length === 1}
            >
              <Toggle
                id={toggleId}
                checked={isRequired}
                disabled={readOnly || busy}
                onChange={(next) => toggleRequired(c.id, c.name, next)}
                label={isRequired ? 'Office staff must scan the code' : 'Not required'}
              />
            </Field>
          )
        })}
      </div>

      <div className="wd-rules-box">
        <div className="wd-rules-head">
          <div>
            <h4 className="sm-section-title hol-title">QR code expiry rules</h4>
            <p className="st-hint">
              Control how fast the QR code on workplace screens rotates and how long a worker&apos;s phone pass stays valid after scanning.
            </p>
          </div>
          {!readOnly && (
            <button
              type="button"
              className="btn btn-primary at-btn"
              disabled={busy || !qrDirty}
              onClick={saveQrRules}
            >
              Save QR expiry rules
            </button>
          )}
        </div>
        <div className="st-grid">
          <Field
            id="wd-code-step-preset"
            label="QR code refresh / expiry time"
            hint="Shorter intervals prevent workers from photographing a screen and forwarding it elsewhere."
            error={errors.codeStepSeconds}
          >
            <div className="wd-step-controls">
              <select
                id="wd-code-step-preset"
                className="sh-form-select"
                value={selectedPresetValue}
                disabled={readOnly || busy}
                onChange={(e) => handlePresetChange(e.target.value)}
              >
                {QR_STEP_PRESETS.map((p) => (
                  <option key={p.value} value={String(p.value)}>{p.label}</option>
                ))}
                <option value="custom">Custom seconds</option>
              </select>
              <input
                id="wd-code-step"
                type="number"
                min={15}
                max={3600}
                aria-label="Custom QR refresh seconds"
                className="sh-form-input wd-step-custom-input"
                value={codeStepSeconds}
                disabled={readOnly || busy}
                onChange={(e) => handleCustomSecondsChange(e.target.value)}
              />
            </div>
          </Field>

          <Field
            id="wd-pass-minutes"
            label="Phone pass validity after scan (minutes)"
            hint="How long a worker has after scanning the QR code to enter their Staff ID and complete the face scan (2–120 minutes)."
            error={errors.passMinutes}
          >
            <input
              id="wd-pass-minutes"
              type="number"
              min={2}
              max={120}
              className="sh-form-input"
              value={passMinutes}
              disabled={readOnly || busy}
              onChange={(e) => setPassMinutes(e.target.value === '' ? '' : Number(e.target.value))}
            />
          </Field>
        </div>
      </div>

      {!readOnly && (
        <form className="st-grid hol-form wd-add-form" onSubmit={add} noValidate>
          <Field
            id="wd-name"
            label="New shared display"
            hint='Name it after where it stands, for example "Tema warehouse entrance". Works for both Retail and Operations.'
            error={errors.name}
          >
            <input
              id="wd-name"
              className="sh-form-input"
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>

          <Field
            id="wd-expiry"
            label="Display expiration"
            hint="Optional automatic cut-off when this workplace screen stops accepting check-ins."
            error={errors.expiresAt}
          >
            <select
              id="wd-expiry"
              className="sh-form-select"
              value={addExpiryMode}
              disabled={busy}
              onChange={(e) => setAddExpiryMode(e.target.value)}
            >
              {DISPLAY_EXPIRY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            {addExpiryMode === 'custom' && (
              <input
                id="wd-expiry-custom"
                type="datetime-local"
                aria-label="Custom display expiration date and time"
                className="sh-form-input wd-expiry-custom-input"
                value={addExpiryCustom}
                disabled={busy}
                onChange={(e) => setAddExpiryCustom(e.target.value)}
              />
            )}
          </Field>

          <div className="st-field hol-add is-full">
            <button type="submit" className="btn btn-primary at-btn" disabled={busy}>Add display</button>
          </div>
        </form>
      )}

      {link && (
        <SetupLink
          link={link}
          busy={busy}
          onOpenHere={link.id ? () => openHere({ id: link.id, name: link.name }) : null}
          onClose={() => setLink(null)}
        />
      )}

      <h4 className="sm-section-title hol-title">Shared workplace displays</h4>
      <p className="st-hint">
        Staff from both Retail and Operations can scan any active display below to check in or out.
      </p>
      {displays.length === 0 ? (
        <p className="sm-empty">No displays yet.</p>
      ) : (
        <ul className="hol-list">
          {displays.map((d) => {
            const expired = d.status === 'active' && isDisplayExpired(d)
            const badgeTone = d.status !== 'active'
              ? 'muted'
              : expired
                ? 'crit'
                : d.pairedAt
                  ? 'ok'
                  : 'warn'
            const badgeLabel = d.status !== 'active'
              ? 'Off'
              : expired
                ? 'Expired'
                : d.pairedAt
                  ? 'Working'
                  : 'Not set up'
            const expiryText = d.status !== 'active'
              ? null
              : d.expiresAt
                ? `${expired ? 'Expired' : 'Expires'} ${formatAccraDateTime(d.expiresAt)}`
                : 'No expiry'
            const isEditingExpiry = editingExpiryId === d.id

            return (
              <li key={d.id} className={`hol-item wd-display-row${d.status === 'active' && !expired ? '' : ' is-past'}`}>
                <div className="wd-display-meta">
                  <span className="hol-name">{d.name}</span>
                  <span className="hol-date wd-submeta">
                    {d.status !== 'active'
                      ? 'Switched off'
                      : d.pairedAt
                        ? `Set up ${formatAccraDateTime(d.pairedAt)}`
                        : 'Waiting for a device'}
                    {expiryText ? ` · ${expiryText}` : ''}
                  </span>
                </div>
                <span className={`at-badge at-tone-${badgeTone}`}>
                  {badgeLabel}
                </span>
                {d.status === 'active' && !readOnly ? (
                  <span className="wd-actions">
                    <button
                      type="button"
                      className="sm-actions-btn wd-btn-primary-inline"
                      disabled={busy || expired}
                      title={expired ? 'Extend expiry first to open a live QR code' : 'Activate on this computer/tablet and open the live check-in QR screen in a new tab'}
                      onClick={() => openHere(d)}
                    >
                      Open live QR here
                    </button>
                    <button
                      type="button"
                      className="sm-actions-btn"
                      disabled={busy}
                      onClick={() => relink(d)}
                    >
                      Pair another tablet
                    </button>
                    <button
                      type="button"
                      className="sm-actions-btn"
                      disabled={busy}
                      onClick={() => {
                        if (isEditingExpiry) {
                          setEditingExpiryId(null)
                        } else {
                          setEditingExpiryId(d.id)
                          setEditExpiryCustom(toAccraDateTimeLocal(d.expiresAt))
                        }
                      }}
                    >
                      Set / change expiry
                    </button>
                    <button
                      type="button"
                      className="sm-actions-btn"
                      disabled={busy}
                      onClick={() => setSwitchingOff(d)}
                    >
                      Switch off
                    </button>
                  </span>
                ) : (
                  <span className="hol-spacer" aria-hidden="true" />
                )}

                {isEditingExpiry && d.status === 'active' && !readOnly && (
                  <div className="wd-expiry-editor">
                    <span className="wd-expiry-editor-label">Change expiry for &ldquo;{d.name}&rdquo;:</span>
                    <div className="wd-expiry-quick">
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => applyExpiryChange(d, 'never')}>
                        Never
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => applyExpiryChange(d, '24h')}>
                        +24h
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => applyExpiryChange(d, '7d')}>
                        +7d
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => applyExpiryChange(d, 'expire-now')}>
                        Expire now
                      </button>
                    </div>
                    <div className="wd-expiry-custom-row">
                      <input
                        type="datetime-local"
                        aria-label={`Custom expiry for ${d.name}`}
                        className="sh-form-input wd-expiry-custom-input"
                        value={editExpiryCustom}
                        disabled={busy}
                        onChange={(e) => setEditExpiryCustom(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || !editExpiryCustom}
                        onClick={() => applyExpiryChange(d, 'custom')}
                      >
                        Save custom
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={busy}
                        onClick={() => setEditingExpiryId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}

      {switchingOff && (
        <ConfirmChange
          title={`Switch off "${switchingOff.name}"?`}
          lines={[
            'Its QR codes stop working straight away for both Retail and Operations.',
            anyRequired
              ? 'If it is the only display, office staff cannot check in until another one is set up.'
              : 'Past check-ins keep the display name.',
          ]}
          confirmLabel="Switch off"
          onConfirm={switchOff}
          onCancel={() => setSwitchingOff(null)}
        />
      )}
    </SectionCard>
  )
}

/** The one-time tablet pairing link, clearly distinguished from the employee check-in QR screen. */
function SetupLink({ link, busy, onOpenHere, onClose }) {
  const url = setupUrl(link.token)
  const [image, setImage] = useState('')
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    QRCode.toDataURL(url, { margin: 1, width: 220 }).then(setImage).catch(() => setImage(''))
  }, [url])
  const copy = () => navigator.clipboard?.writeText(url).then(() => setCopied(true)).catch(() => {})

  return (
    <div className="st-status-list wd-setup" role="status">
      <div>
        <p className="wd-setup-warning">
          <strong>1-Time Tablet Pairing Link — Open on the workplace tablet only (do NOT scan this to check in)</strong>
        </p>
        <h4 className="sm-section-title">Pair &ldquo;{link.name}&rdquo; on a workplace tablet</h4>
        <p className="sm-muted">
          Open this link once on the dedicated workplace tablet to turn it into the live check-in screen. Pairing link expires at{' '}
          {formatAccraDateTime(link.expiresAt)}. Employees must scan the live rotating QR screen on `/display`, not this pairing code.
        </p>
        <p className="wd-setup-url"><code>{url}</code></p>
        <div className="sm-alert-actions">
          <button type="button" className="btn btn-secondary" onClick={copy}>{copied ? 'Copied' : 'Copy pairing link'}</button>
          {onOpenHere && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={onOpenHere}>
              Open live QR here instead
            </button>
          )}
          <button type="button" className="btn btn-secondary" onClick={onClose}>Done</button>
        </div>
      </div>
      {image && <img className="wd-setup-qr" src={image} alt={`1-time tablet pairing QR for ${link.name}`} width={220} height={220} />}
    </div>
  )
}
