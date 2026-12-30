/**
 * Workplace QR displays.
 *
 * HR adds a display and opens its one-time setup link on a tablet at the
 * workplace (or launches it directly from HR Settings). The screen shows a QR
 * code that rotates on the configured interval (default 30s). Scanning it opens
 * the check-in page, which swaps the code for a short-lived phone pass.
 */

import {
  CODE_STEP_SECONDS,
  PASS_MINUTES,
  SHARED_DISPLAY_COMPANIES_LABEL,
} from '../../supabase/functions/_shared/rules/siteCode.js'
import { accraTodayKey } from '../utils/accraTime'
import { api, ApiFailure, submit } from './backend/client'
import { refresh, rows } from './backend/cache'
import { getSettings } from './settingsService'

export const QR_STEP_PRESETS = [
  { value: 30, label: '30 seconds' },
  { value: 60, label: '1 minute (60s)' },
  { value: 120, label: '2 minutes (120s)' },
  { value: 300, label: '5 minutes (300s)' },
  { value: 900, label: '15 minutes (900s)' },
  { value: 1800, label: '30 minutes (1800s)' },
  { value: 3600, label: '1 hour (3600s)' },
]

export const DISPLAY_EXPIRY_OPTIONS = [
  { value: 'never', label: 'Never expires (until switched off)' },
  { value: 'today', label: 'End of today (23:59)' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
  { value: 'custom', label: 'Custom date & time' },
]

/** Convert an HR expiry preset or Accra datetime-local string into an ISO timestamp (or null). */
export function resolveDisplayExpiry(mode, customDateTime = '', nowMs = Date.now()) {
  if (!mode || mode === 'never') return null
  if (mode === 'expire-now') return new Date(nowMs - 1000).toISOString()
  if (mode === 'today') {
    const todayKey = accraTodayKey(new Date(nowMs))
    return `${todayKey}T23:59:59.000Z`
  }
  if (mode === '24h') return new Date(nowMs + 24 * 60 * 60 * 1000).toISOString()
  if (mode === '7d') return new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString()
  if (mode === '30d') return new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString()
  if (mode === 'custom') {
    const trimmed = String(customDateTime ?? '').trim()
    if (!trimmed) return undefined
    // Africa/Accra is UTC+0 year-round (GMT), so local wall time maps directly to Z.
    const isoCandidate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed}:00.000Z`
      : trimmed
    const ms = Date.parse(isoCandidate)
    if (!Number.isFinite(ms)) return undefined
    return new Date(ms).toISOString()
  }
  return null
}

const DISPLAY_KEY = 'workforce:display'
const PASS_KEY = 'workforce:site-pass'
const encoder = new TextEncoder()

function base64Url(bytes) {
  let binary = ''
  bytes.forEach((byte) => { binary += String.fromCharCode(byte) })
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function signCodeMessage(secret, message) {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)))
  return base64Url(mac.slice(0, 12))
}

/**
 * Compute `<displayId>.<step>.<sig>` for any dynamic `stepSeconds` (compatible
 * both before and after backend `siteCode.js` 4th-arg merge).
 */
export async function buildDynamicSiteCode(displayId, secret, nowMs = Date.now(), stepSeconds = CODE_STEP_SECONDS) {
  const safeStepSeconds = Number(stepSeconds) > 0 ? Number(stepSeconds) : CODE_STEP_SECONDS
  const step = Math.floor(nowMs / 1000 / safeStepSeconds)
  const signature = await signCodeMessage(secret, `code:${displayId}:${step}`)
  return `${displayId}.${step}.${signature}`
}

/** Milliseconds until the next QR step boundary for a dynamic `stepSeconds`. */
export function msUntilNextDynamicStep(nowMs = Date.now(), stepSeconds = CODE_STEP_SECONDS) {
  const safeStepSeconds = Number(stepSeconds) > 0 ? Number(stepSeconds) : CODE_STEP_SECONDS
  const stepMs = safeStepSeconds * 1000
  const remainder = ((nowMs % stepMs) + stepMs) % stepMs
  return stepMs - remainder
}

/* ------------------------------------------------------------------ HR */

function displayFromRow(row) {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    status: row.status,
    pairedAt: row.paired_at,
    setupExpiresAt: row.setup_expires_at,
    expiresAt: row.expires_at ?? null,
    createdAt: row.created_at,
    createdBy: row.created_by,
  }
}

export function isDisplayExpired(display, nowMs = Date.now()) {
  if (!display?.expiresAt) return false
  const parsed = Date.parse(display.expiresAt)
  return Number.isFinite(parsed) && parsed <= nowMs
}

export function listDisplays() {
  return rows('workplace_displays')
    .map(displayFromRow)
    .sort((a, b) => (a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'active' ? -1 : 1))
}

export function workplaceCodeRequired(companyId) {
  return Boolean(getSettings().workplaceCodeRequired?.[companyId])
}

export function displayQrSettings() {
  const fromComposed = getSettings().displayQr
  const fromRaw = rows('settings_general').find((r) => r.key === 'display_qr')?.value
  const source = fromComposed ?? fromRaw ?? {}
  const codeStepSeconds = Number(source?.codeStepSeconds ?? CODE_STEP_SECONDS)
  const passMinutes = Number(source?.passMinutes ?? PASS_MINUTES)
  return {
    codeStepSeconds: Number.isFinite(codeStepSeconds) && codeStepSeconds > 0 ? codeStepSeconds : CODE_STEP_SECONDS,
    passMinutes: Number.isFinite(passMinutes) && passMinutes > 0 ? passMinutes : PASS_MINUTES,
  }
}

export function setupUrl(token) {
  return `${window.location.origin}/display/setup/${token}`
}

const reload = () => refresh('workplace_displays', 'settings_company', 'audit_events')

/** @returns {Promise<{ id, setupToken, expiresAt, displayExpiresAt } | { errors }>} */
export async function addDisplay(companyIdOrName, maybeName, expiresAt = null) {
  const body = maybeName !== undefined
    ? { companyId: companyIdOrName, name: maybeName, expiresAt: expiresAt ?? null }
    : { name: companyIdOrName, expiresAt: null }
  const result = await submit('/hr/displays', { method: 'POST', body })
  if (!result.errors) await reload()
  return result
}

export async function updateDisplayExpiry(displayId, expiresAt, name) {
  const body = { expiresAt: expiresAt ?? null }
  if (name !== undefined) body.name = name
  const result = await submit(`/hr/displays/${displayId}`, { method: 'PATCH', body })
  if (!result.errors) await reload()
  return result
}

export async function saveDisplayQrSettings({ codeStepSeconds, passMinutes }) {
  const result = await submit('/hr/displays/qr-settings', {
    method: 'PUT',
    body: {
      codeStepSeconds: Number(codeStepSeconds),
      passMinutes: Number(passMinutes),
    },
  })
  if (!result.errors) await refresh('settings_general', 'audit_events')
  return result
}

export async function activateDisplayHere(displayId) {
  const result = await submit(`/hr/displays/${displayId}/claim-here`, { method: 'POST', body: {} })
  if (result.errors) return result
  const display = { ...result, companyName: SHARED_DISPLAY_COMPANIES_LABEL }
  window.localStorage.setItem(DISPLAY_KEY, JSON.stringify(display))
  await reload()
  return display
}

export async function newSetupLink(displayId) {
  const result = await submit(`/hr/displays/${displayId}/setup-link`, { method: 'POST', body: {} })
  if (!result.errors) await reload()
  return result
}

export async function switchOffDisplay(displayId) {
  const result = await submit(`/hr/displays/${displayId}/revoke`, { method: 'POST', body: {} })
  if (!result.errors) await reload()
  return result
}

export async function setWorkplaceCodeRequired(companyId, required) {
  const result = await submit(`/hr/displays/required/${companyId}`, { method: 'PUT', body: { required } })
  if (!result.errors) await reload()
  return result
}

/* ------------------------------------------------------------------ The display device */

function readStored(storage, key) {
  try {
    return JSON.parse(storage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}

/** The display this device was set up as, or null. Always carries the shared dual-company label. */
export function thisDisplay() {
  const stored = readStored(window.localStorage, DISPLAY_KEY)
  return stored ? { ...stored, companyName: SHARED_DISPLAY_COMPANIES_LABEL } : null
}

export function updateStoredDisplay(patch) {
  const existing = readStored(window.localStorage, DISPLAY_KEY)
  if (!existing) return null
  const updated = { ...existing, ...patch, companyName: SHARED_DISPLAY_COMPANIES_LABEL }
  window.localStorage.setItem(DISPLAY_KEY, JSON.stringify(updated))
  return updated
}

export async function claimDisplay(token) {
  const claimed = await api('/displays/claim', { method: 'POST', body: { token } })
  const display = { ...claimed, companyName: SHARED_DISPLAY_COMPANIES_LABEL }
  window.localStorage.setItem(DISPLAY_KEY, JSON.stringify(display))
  return display
}

export function forgetDisplay() {
  window.localStorage.removeItem(DISPLAY_KEY)
}

/** How far this device's clock is from the server's, in milliseconds. */
export async function clockOffsetMs() {
  const before = Date.now()
  const { now } = await api('/public/time')
  const after = Date.now()
  return Date.parse(now) - (before + after) / 2
}

/**
 * Poll live display state (clock offset, active/expired status, dynamic stepSeconds & passMinutes).
 * Falls back gracefully to `/public/time` if `/public/display-state/:id` returns 404.
 */
export async function fetchDisplayState(displayId) {
  const before = Date.now()
  try {
    const state = await api(`/public/display-state/${encodeURIComponent(displayId)}`)
    const after = Date.now()
    const offsetMs = state?.now ? Date.parse(state.now) - (before + after) / 2 : 0
    return {
      ...state,
      offsetMs: Number.isFinite(offsetMs) ? offsetMs : 0,
      active: state?.active !== false,
      expired: Boolean(state?.expired),
      expiresAt: state?.expiresAt ?? null,
      codeStepSeconds: Number(state?.codeStepSeconds ?? CODE_STEP_SECONDS),
      passMinutes: Number(state?.passMinutes ?? PASS_MINUTES),
    }
  } catch (err) {
    if (err instanceof ApiFailure && err.status === 404) {
      const tBefore = Date.now()
      const { now } = await api('/public/time')
      const tAfter = Date.now()
      const offsetMs = Date.parse(now) - (tBefore + tAfter) / 2
      return {
        now,
        offsetMs: Number.isFinite(offsetMs) ? offsetMs : 0,
        active: true,
        expired: false,
        expiresAt: null,
        codeStepSeconds: CODE_STEP_SECONDS,
        passMinutes: PASS_MINUTES,
        fallback: true,
      }
    }
    throw err
  }
}

/* ------------------------------------------------------------------ The employee's phone */

export function extractSiteCode(rawInput) {
  const trimmed = String(rawInput ?? '').trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const site = new URL(trimmed).searchParams.get('site')
      if (site) return site.trim()
    } catch {
      // fall through to raw input
    }
  } else if (trimmed.includes('site=')) {
    try {
      const base = typeof window !== 'undefined' && window.location?.origin
        ? window.location.origin
        : 'https://workforce.local'
      const site = new URL(trimmed, base).searchParams.get('site')
      if (site) return site.trim()
    } catch {
      // fall through to raw input
    }
  }
  return trimmed
}

/** Swap a scanned code (or full `?site=` URL) for a pass, and keep it for this browser tab. */
export async function passFromCode(rawInput) {
  const code = extractSiteCode(rawInput)
  const pass = await api('/attendance/site-pass', { method: 'POST', body: { code } })
  window.sessionStorage.setItem(PASS_KEY, JSON.stringify(pass))
  return pass
}

/** The pass from a recent scan, if it has not run out. */
export function currentPass() {
  const pass = readStored(window.sessionStorage, PASS_KEY)
  return pass && Date.parse(pass.expiresAt) > Date.now() ? pass : null
}

export function clearPass() {
  window.sessionStorage.removeItem(PASS_KEY)
}
