/**
 * Pure rules & 1-segment GSM ASCII message builders for SMS notifications
 * sent after check-in, check-out, and verification events.
 * Shared by the Edge Function backend, HR Settings UI, and Vitest suite.
 */

import { accraDateKey } from './accraTime.js'
import { smsRecipient } from './smsPhone.js'

export const DEFAULT_SMS_NOTIFICATIONS = {
  enabled: true,
  employeeCheckIn: true,
  employeeCheckOut: true,
  employeeVerification: true,
  hrExceptions: true,
  hrAllEvents: false,
  hrAlertPhone: '',
}

function toAsciiClean(text) {
  return String(text ?? '')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    // oxlint-disable-next-line no-control-regex
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function clamp160(text) {
  const clean = toAsciiClean(text)
  return clean.length <= 160 ? clean : `${clean.slice(0, 157).trimEnd()}...`
}

/** Format an ISO timestamp as HH:MM in Africa/Accra (UTC+0). */
export function formatAccraHm(iso) {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '--:--'
  const d = new Date(ms)
  const hh = String(d.getUTCHours()).padStart(2, '0')
  const mm = String(d.getUTCMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function shortPersonName(fullName, maxLen = 24) {
  const clean = toAsciiClean(fullName)
  if (!clean) return 'Staff'
  if (clean.length <= maxLen) return clean
  const parts = clean.split(' ')
  if (parts.length >= 2) {
    const compact = `${parts[0]} ${parts[parts.length - 1]}`
    if (compact.length <= maxLen) return compact
  }
  return clean.slice(0, maxLen).trimEnd()
}

function shortPlace(shopName, maxLen = 28) {
  const clean = toAsciiClean(shopName)
  if (!clean) return ''
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 2).trimEnd()}..`
}

export function normalizeSmsNotificationPrefs(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_SMS_NOTIFICATIONS.enabled,
    employeeCheckIn:
      src.employeeCheckIn !== undefined ? Boolean(src.employeeCheckIn) : DEFAULT_SMS_NOTIFICATIONS.employeeCheckIn,
    employeeCheckOut:
      src.employeeCheckOut !== undefined ? Boolean(src.employeeCheckOut) : DEFAULT_SMS_NOTIFICATIONS.employeeCheckOut,
    employeeVerification:
      src.employeeVerification !== undefined
        ? Boolean(src.employeeVerification)
        : DEFAULT_SMS_NOTIFICATIONS.employeeVerification,
    hrExceptions: src.hrExceptions !== undefined ? Boolean(src.hrExceptions) : DEFAULT_SMS_NOTIFICATIONS.hrExceptions,
    hrAllEvents: src.hrAllEvents !== undefined ? Boolean(src.hrAllEvents) : DEFAULT_SMS_NOTIFICATIONS.hrAllEvents,
    hrAlertPhone: typeof src.hrAlertPhone === 'string' ? src.hrAlertPhone.trim().slice(0, 24) : '',
  }
}

export function validateSmsNotificationPrefs(raw = {}) {
  const errors = {}
  const prefs = normalizeSmsNotificationPrefs(raw)
  if (prefs.hrAlertPhone && !smsRecipient(prefs.hrAlertPhone)) {
    errors.hrAlertPhone = 'Enter a valid Ghana phone number (e.g. 0540309637) or leave blank to use the Company phone.'
  }
  return errors
}

function resolveHrTargetPhone(prefs, companyPhone = '') {
  if (prefs.hrAlertPhone && smsRecipient(prefs.hrAlertPhone)) return prefs.hrAlertPhone
  if (companyPhone && smsRecipient(companyPhone)) return companyPhone
  return ''
}

/**
 * Plan SMS notifications for a check-in or check-out event.
 * Returns `{ employeeSms: { to, message } | null, hrSms: { to, message } | null }`.
 */
export function planAttendanceEventSms({
  prefs: rawPrefs,
  companyPhone = '',
  employee,
  event,
  branchShopName = '',
  isTrackedFieldRole = false,
}) {
  const prefs = normalizeSmsNotificationPrefs(rawPrefs)
  if (!prefs.enabled || !employee || !event) {
    return { employeeSms: null, hrSms: null }
  }

  const company = shortPlace(employee.company_name || employee.companyName || 'NexBridge', 20)
  const name = shortPersonName(employee.full_name || employee.fullName || employee.staff_id)
  const staffId = toAsciiClean(employee.staff_id || employee.staffId)
  const empPhone = String(employee.phone ?? '').trim()
  const hrPhone = resolveHrTargetPhone(prefs, companyPhone)
  const hm = formatAccraHm(event.occurred_at || event.time)
  const dateStr = String(event.date || accraDateKey(new Date(event.occurred_at || Date.now())))
  const place = shortPlace(branchShopName, 26)
  const atPlace = place ? ` at ${place}` : ''

  let employeeSms = null
  let hrSms = null

  if (event.type === 'check-in') {
    const isLate = event.status === 'late'
    const isWeekend = Boolean(event.weekend)
    if (prefs.employeeCheckIn && smsRecipient(empPhone)) {
      employeeSms = {
        to: empPhone,
        message: clamp160(
          `${company}: ${isLate ? 'Late clock-in' : 'Clock-in'} confirmed at ${hm} (${dateStr}) for ${name} (${staffId})${atPlace}.`,
        ),
      }
    }
    const needsHrAlert = prefs.hrAllEvents || (prefs.hrExceptions && (isLate || isWeekend))
    if (needsHrAlert && hrPhone) {
      const tag = isLate ? ' LATE' : isWeekend ? ' (off-day)' : ''
      hrSms = {
        to: hrPhone,
        message: clamp160(`${company} HR: ${name} (${staffId}) clocked in${tag} at ${hm}${atPlace}.`),
      }
    }
  } else if (event.type === 'check-out') {
    const ot = Number(event.overtime_hours ?? event.overtimeHours ?? 0)
    const hasOt = Number.isFinite(ot) && ot > 0
    const isWeekend = Boolean(event.weekend)
    const otSuffix = hasOt ? ` (+${Math.round(ot * 10) / 10}h OT)` : ''
    const stopNote = isTrackedFieldRole ? ' GPS sharing stopped.' : ''

    if (prefs.employeeCheckOut && smsRecipient(empPhone)) {
      employeeSms = {
        to: empPhone,
        message: clamp160(
          `${company}: Clock-out confirmed at ${hm} (${dateStr}) for ${name} (${staffId})${otSuffix}${atPlace}.${stopNote}`,
        ),
      }
    }
    const needsHrAlert = prefs.hrAllEvents || (prefs.hrExceptions && (hasOt || isWeekend))
    if (needsHrAlert && hrPhone) {
      hrSms = {
        to: hrPhone,
        message: clamp160(`${company} HR: ${name} (${staffId}) clocked out at ${hm}${otSuffix}${atPlace}.`),
      }
    }
  }

  return { employeeSms, hrSms }
}

/**
 * Plan SMS notifications after an employee completes an SMS verification check
 * (`kind: 'sms-check'`) or standalone branch location verification (`kind: 'branch-location'`).
 */
export function planVerificationEventSms({
  prefs: rawPrefs,
  companyPhone = '',
  employee,
  kind = 'sms-check',
  result = '',
  code = '',
  shopName = '',
  distanceM = null,
  occurredAt = new Date().toISOString(),
}) {
  const prefs = normalizeSmsNotificationPrefs(rawPrefs)
  if (!prefs.enabled || !employee) {
    return { employeeSms: null, hrSms: null }
  }

  const company = shortPlace(employee.company_name || employee.companyName || 'NexBridge', 20)
  const name = shortPersonName(employee.full_name || employee.fullName || employee.staff_id)
  const staffId = toAsciiClean(employee.staff_id || employee.staffId)
  const empPhone = String(employee.phone ?? '').trim()
  const hrPhone = resolveHrTargetPhone(prefs, companyPhone)
  const hm = formatAccraHm(occurredAt)
  const place = shortPlace(shopName, 26)
  const atPlace = place ? ` at ${place}` : ''
  const distText = Number.isFinite(distanceM) ? ` (${Math.round(distanceM)}m)` : ''

  let employeeSms = null
  let hrSms = null

  if (kind === 'sms-check') {
    const passed = result === 'verified'
    const reasonLabel =
      result === 'failed-face'
        ? 'face mismatch'
        : result === 'outside-shop'
          ? `outside shop${distText}`
          : result || 'flagged'

    if (prefs.employeeVerification && smsRecipient(empPhone)) {
      employeeSms = {
        to: empPhone,
        message: clamp160(
          passed
            ? `${company}: Attendance verification passed at ${hm} for ${name} (${staffId})${atPlace}.`
            : `${company}: Verification flagged (${reasonLabel}) at ${hm} for ${staffId}. HR will review.`,
        ),
      }
    }
    const needsHrAlert = (!passed && prefs.hrExceptions) || (passed && prefs.hrAllEvents)
    if (needsHrAlert && hrPhone) {
      hrSms = {
        to: hrPhone,
        message: clamp160(
          passed
            ? `${company} HR: ${name} (${staffId}) passed SMS verification at ${hm}${atPlace}.`
            : `${company} HR Alert: ${name} (${staffId}) verification flagged (${reasonLabel}) at ${hm}${atPlace}.`,
        ),
      }
    }
  } else if (kind === 'branch-location') {
    const isNearReview = code === 'verified-near-branch'
    const isUnmapped = code === 'verified-unmapped-captured'
    const isException = isNearReview || isUnmapped

    if (prefs.employeeVerification && smsRecipient(empPhone)) {
      employeeSms = {
        to: empPhone,
        message: clamp160(
          isException
            ? `${company}: Branch location recorded at ${hm} for ${staffId}${atPlace}${distText} (pending HR review).`
            : `${company}: Branch location verified at ${hm} for ${name} (${staffId})${atPlace}${distText}.`,
        ),
      }
    }
    const needsHrAlert = (isException && prefs.hrExceptions) || (!isException && prefs.hrAllEvents)
    if (needsHrAlert && hrPhone) {
      const detail = isUnmapped ? 'new shop GPS captured' : isNearReview ? `near branch${distText}` : `verified${distText}`
      hrSms = {
        to: hrPhone,
        message: clamp160(`${company} HR: ${name} (${staffId}) ${detail}${atPlace} at ${hm}.`),
      }
    }
  }

  return { employeeSms, hrSms }
}
