/**
 * The server's one SMS interface. Supports:
 * - 'txtconnect' (TxtConnect Ghana — both v2 Bearer POST and v1 api_key GET endpoints)
 * - 'arkesel'    (Arkesel Ghana v2 SMS API)
 * - 'mnotify'    (mNotify Ghana BMS API)
 * - 'log'        (prints messages for testing)
 * - 'none'       (SMS disabled)
 *
 * Credentials come from HR's portal-configured override (`app_private.sms_gateway_config`)
 * when saved via Settings -> Field Staff Monitoring, falling back to Edge Function
 * environment secrets (`SMS_PROVIDER`, `TXTCONNECT_API_KEY`, `TXTCONNECT_SENDER_ID`).
 */

import { smsRecipient } from './rules/smsPhone.js'

const TXTCONNECT_SEND_URL = 'https://api.txtconnect.net/dev/api/sms/send'
const TXTCONNECT_BALANCE_URL = 'https://api.txtconnect.net/dev/api/sms/checkbalance'
const TXTCONNECT_STATUS_URL = 'https://api.txtconnect.net/dev/api/sms/getstatus'
const ARKESEL_SEND_URL = 'https://sms.arkesel.com/api/v2/sms/send'
const MNOTIFY_SEND_URL = 'https://api.mnotify.com/api/sms/quick'
const SEND_TIMEOUT_MS = 15_000
const ACCEPTED_CODES = new Set(['000', '0', '200', '201', '202', 'ok', 'success', '2000'])
const ACCEPTED_STATUSES = new Set(['success', 'ok', 'sent', 'queued', 'accepted', 'submitted'])
const REJECTED_STATUSES = new Set(['error', 'failed', 'fail', 'rejected'])

export type SmsEnv = Record<string, string | undefined>

export type SmsSendOptions = {
  env?: SmsEnv
  fetchImpl?: typeof fetch
}

export type SmsDeliveryResult = {
  ok: boolean
  provider: string
  reason?: string
  status?: number
  messageId?: string
}

export type SmsGatewayOverride = {
  provider?: string | null
  apiKey?: string | null
  senderId?: string | null
  updatedBy?: string | null
  updatedAt?: string | null
} | null

let cachedOverride: { value: SmsGatewayOverride; loadedAt: number } | null = null
let overrideLoader: (() => Promise<SmsGatewayOverride>) | null = null
const OVERRIDE_TTL_MS = 30_000

/** Register a DB-backed override loader (called from the Edge Function bootstrap). */
export function registerSmsGatewayLoader(loader: () => Promise<SmsGatewayOverride>) {
  overrideLoader = loader
}

/** Update or invalidate the in-memory SMS gateway override cache immediately after HR saves settings. */
export function primeSmsGatewayOverride(next: SmsGatewayOverride) {
  cachedOverride = { value: next, loadedAt: Date.now() }
}

export async function getActiveSmsGatewayOverride(force = false): Promise<SmsGatewayOverride> {
  if (!overrideLoader) return cachedOverride?.value ?? null
  if (!force && cachedOverride && Date.now() - cachedOverride.loadedAt < OVERRIDE_TTL_MS) {
    return cachedOverride.value
  }
  try {
    const loaded = await overrideLoader()
    cachedOverride = { value: loaded ?? null, loadedAt: Date.now() }
    return cachedOverride.value
  } catch (err) {
    console.error('could not load sms_gateway_config override', err)
    return cachedOverride?.value ?? null
  }
}

function stripWrappingQuotes(raw: string | undefined): string {
  if (!raw) return ''
  return raw.trim().replace(/^["']+|["']+$/g, '').trim()
}

export function cleanSmsApiKey(raw: string | undefined): string {
  return stripWrappingQuotes(raw).replace(/^Bearer\s+/i, '').trim()
}

export function cleanSmsSenderId(raw: string | undefined): string {
  const unquoted = stripWrappingQuotes(raw)
  return unquoted ? unquoted.replace(/[^A-Za-z0-9 ]/g, '').trim().slice(0, 11) : ''
}

function getEnv(name: string, env?: SmsEnv): string | undefined {
  if (env && name in env) return env[name]
  if (!env && cachedOverride?.value) {
    const ov = cachedOverride.value
    if (name === 'SMS_PROVIDER' && ov.provider) return ov.provider
    if (name === 'TXTCONNECT_API_KEY' && ov.apiKey) return ov.apiKey
    if (name === 'TXTCONNECT_SENDER_ID' && ov.senderId) return ov.senderId
  }
  // deno-lint-ignore no-explicit-any
  const runtime = globalThis as any
  return runtime.Deno?.env?.get?.(name) ?? runtime.process?.env?.[name]
}

/** True when `message` contains any non-ASCII code point (requiring UCS-2/Unicode SMS). */
export function isUnicodeSms(message: string): boolean {
  // oxlint-disable-next-line no-control-regex
  return !/^[\x00-\x7F]*$/.test(message)
}

/** Replace typographic dashes/quotes/ellipses with plain GSM/ASCII characters. */
export function sanitizeSmsAscii(message: string): string {
  return String(message ?? '')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
}

export function smsProvider(env?: SmsEnv): string {
  return stripWrappingQuotes(getEnv('SMS_PROVIDER', env))?.toLowerCase() || 'none'
}

export function smsConfigured(env?: SmsEnv): boolean {
  return smsProvider(env) !== 'none'
}

/** Check live TxtConnect SMS credit balance (`GET /dev/api/sms/checkbalance`). */
export async function checkTxtConnectBalance(
  options: SmsSendOptions = {},
): Promise<{ ok: boolean; smsUnits: number | null; reason?: string }> {
  if (!options.env) await getActiveSmsGatewayOverride()
  const apiKey = cleanSmsApiKey(getEnv('TXTCONNECT_API_KEY', options.env))
  if (!apiKey) return { ok: false, smsUnits: null, reason: 'TXTCONNECT_API_KEY is not configured.' }
  const fetchFn = options.fetchImpl ?? fetch
  try {
    const resp = await fetchFn(TXTCONNECT_BALANCE_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    })
    const body = (await resp.json().catch(() => null)) as Record<string, unknown> | null
    const data = body?.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : null
    const inner = data?.data && typeof data.data === 'object' ? (data.data as Record<string, unknown>) : null
    const units = typeof inner?.sms === 'number' ? inner.sms : Number(inner?.sms)
    if (resp.ok && data?.in_error !== true && Number.isFinite(units)) {
      return { ok: true, smsUnits: units }
    }
    const reason =
      (typeof data?.reason === 'string' && data.reason.trim()) ||
      (typeof data?.message === 'string' && data.message.trim()) ||
      `HTTP ${resp.status}`
    return { ok: false, smsUnits: null, reason }
  } catch (err) {
    return {
      ok: false,
      smsUnits: null,
      reason: err instanceof Error ? err.message : 'Could not check TxtConnect balance.',
    }
  }
}

/** Check TxtConnect delivery report (`GET /dev/api/sms/getstatus/{msgId}` with POST fallback). */
export async function checkTxtConnectMessageStatus(
  messageId: string,
  options: SmsSendOptions = {},
): Promise<{ ok: boolean; statusText: string }> {
  const cleanId = String(messageId ?? '').trim()
  if (!cleanId) return { ok: false, statusText: 'Missing messageId.' }
  if (!options.env) await getActiveSmsGatewayOverride()
  const apiKey = cleanSmsApiKey(getEnv('TXTCONNECT_API_KEY', options.env))
  if (!apiKey) return { ok: false, statusText: 'TXTCONNECT_API_KEY is not configured.' }
  const fetchFn = options.fetchImpl ?? fetch

  try {
    const getResp = await fetchFn(`${TXTCONNECT_STATUS_URL}/${encodeURIComponent(cleanId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(8_000),
    })
    const getBody = (await getResp.json().catch(() => null)) as Record<string, unknown> | null
    if (getResp.ok && typeof getBody?.msg === 'string' && getBody.msg.trim()) {
      return { ok: true, statusText: getBody.msg.trim() }
    }
    const postResp = await fetchFn(TXTCONNECT_STATUS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ messageId: cleanId }),
      signal: AbortSignal.timeout(8_000),
    })
    const postBody = (await postResp.json().catch(() => null)) as Record<string, unknown> | null
    const msg =
      (typeof postBody?.msg === 'string' && postBody.msg.trim()) ||
      (typeof postBody?.message === 'string' && postBody.message.trim()) ||
      `HTTP ${postResp.status}`
    return { ok: postResp.ok, statusText: msg }
  } catch (err) {
    return { ok: false, statusText: err instanceof Error ? err.message : 'Could not check SMS status.' }
  }
}

/** Summarize active SMS configuration safely for HR Settings UI (never exposes API keys). */
export async function getSmsGatewayStatusSummary(env?: SmsEnv, { includeBalance = false } = {}) {
  const override = env ? null : await getActiveSmsGatewayOverride()
  const envProvider = stripWrappingQuotes(
    // deno-lint-ignore no-explicit-any
    env?.SMS_PROVIDER ?? (globalThis as any).Deno?.env?.get?.('SMS_PROVIDER'),
  ).toLowerCase()
  const envKey = cleanSmsApiKey(
    // deno-lint-ignore no-explicit-any
    env?.TXTCONNECT_API_KEY ?? (globalThis as any).Deno?.env?.get?.('TXTCONNECT_API_KEY'),
  )
  const envSender = cleanSmsSenderId(
    // deno-lint-ignore no-explicit-any
    env?.TXTCONNECT_SENDER_ID ?? (globalThis as any).Deno?.env?.get?.('TXTCONNECT_SENDER_ID'),
  )

  const provider = (override?.provider || envProvider || 'none').toLowerCase()
  const senderId = cleanSmsSenderId(override?.senderId ?? undefined) || envSender || ''
  const activeKey = cleanSmsApiKey(override?.apiKey ?? undefined) || envKey || ''
  let smsUnits: number | null = null
  if (includeBalance && provider === 'txtconnect' && activeKey) {
    const bal = await checkTxtConnectBalance({
      env: { SMS_PROVIDER: 'txtconnect', TXTCONNECT_API_KEY: activeKey, TXTCONNECT_SENDER_ID: senderId },
    })
    if (bal.ok) smsUnits = bal.smsUnits
  }
  return {
    provider,
    senderId,
    hasApiKey: Boolean(activeKey),
    keyMask: activeKey.length >= 6 ? `••••${activeKey.slice(-4)}` : activeKey ? '••••' : '',
    smsUnits,
    source: override?.provider ? 'portal' : envProvider ? 'env' : 'none',
    updatedBy: override?.updatedBy ?? null,
    updatedAt: override?.updatedAt ?? null,
  }
}

/** Parse TxtConnect v1 / dev gateway responses into a normalized delivery result. */
export function parseTxtConnectResponse(httpStatus: number, httpOk: boolean, body: unknown): SmsDeliveryResult {
  const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null
  const data =
    record?.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : null

  const inError = data?.in_error === true || record?.in_error === true || record?.success === false
  const rawStatus = String(data?.status ?? record?.status ?? '').trim().toLowerCase()
  const statusFailed = REJECTED_STATUSES.has(rawStatus)

  const rawCode = data?.status_code ?? record?.status_code ?? record?.code
  const codeText = rawCode != null && rawCode !== '' ? String(rawCode).trim() : null
  const codeAccepted = codeText !== null && ACCEPTED_CODES.has(codeText.toLowerCase())
  const codeRejected = codeText !== null && !codeAccepted

  const statusAccepted = ACCEPTED_STATUSES.has(rawStatus)
  const messageId =
    typeof record?.messageId === 'string' && record.messageId
      ? record.messageId
      : typeof data?.messageId === 'string' && data.messageId
        ? data.messageId
        : typeof data?.id === 'string' && data.id
          ? data.id
          : undefined

  const accepted =
    httpOk &&
    !inError &&
    !statusFailed &&
    !codeRejected &&
    (codeAccepted || statusAccepted || record?.success === true || Boolean(messageId))

  if (accepted) {
    return {
      ok: true,
      provider: 'txtconnect',
      status: httpStatus,
      ...(messageId ? { messageId } : {}),
    }
  }

  const errsObj =
    (data?.errors && typeof data.errors === 'object' && !Array.isArray(data.errors)
      ? (data.errors as Record<string, unknown>)
      : null) ??
    (record?.errors && typeof record.errors === 'object' && !Array.isArray(record.errors)
      ? (record.errors as Record<string, unknown>)
      : null)
  const validationReason = errsObj
    ? Object.values(errsObj)
        .flat()
        .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
        .join(' ')
        .trim()
    : ''

  const detailReason =
    validationReason ||
    (typeof data?.reason === 'string' && data.reason.trim()) ||
    (typeof record?.reason === 'string' && record.reason.trim()) ||
    ''
  const genericMsg =
    (typeof data?.message === 'string' && data.message.trim()) ||
    (typeof record?.message === 'string' && record.message.trim()) ||
    (typeof record?.msg === 'string' && record.msg.trim()) ||
    (typeof record?.error === 'string' && record.error.trim()) ||
    ''

  const rawReason =
    detailReason &&
    detailReason.toLowerCase() !== 'action unsuccessful' &&
    detailReason.toLowerCase() !== 'something went wrong'
      ? detailReason
      : genericMsg || detailReason

  const lowerDetail = rawReason.toLowerCase()
  const isInvalidApiKey =
    lowerDetail.includes('user_slug') ||
    lowerDetail.includes('user unknown') ||
    lowerDetail.includes('unauthenticated') ||
    lowerDetail.includes('invalid token')

  let reason: string
  if (isInvalidApiKey) {
    reason =
      'TxtConnect rejected the configured API key (999: invalid or expired key). Paste a valid API Key & Sender ID in Settings → Monitoring → SMS Gateway, or use Copy link / Send on WhatsApp below.'
  } else if (codeText === '999') {
    const specific =
      rawReason && rawReason.toLowerCase() !== 'action unsuccessful'
        ? `${rawReason} (999)`
        : 'TxtConnect gateway returned 999 (check API Key, SMS credit balance, or Sender ID approval in Settings → Monitoring → SMS Gateway)'
    reason = `${specific} — use Copy link or Send on WhatsApp below.`
  } else if (rawReason) {
    reason = codeText && !rawReason.includes(codeText) ? `${rawReason} (${codeText})` : rawReason
  } else if (!httpOk) {
    reason = `TxtConnect HTTP ${httpStatus}`
  } else if (codeText) {
    reason = `TxtConnect status code ${codeText}`
  } else {
    reason = 'Unexpected response from TxtConnect.'
  }

  return {
    ok: false,
    provider: 'txtconnect',
    status: httpStatus,
    reason,
  }
}

/** Detailed SMS delivery result for diagnostics, setup links, and HR test-SMS. */
export async function sendSmsDetailed(
  to: string,
  message: string,
  options: SmsSendOptions = {},
): Promise<SmsDeliveryResult> {
  if (!options.env) {
    await getActiveSmsGatewayOverride()
  }
  const provider = smsProvider(options.env)
  if (!to || !to.trim()) {
    return { ok: false, provider, reason: 'Missing recipient phone number.' }
  }
  switch (provider) {
    case 'none':
      return { ok: false, provider: 'none', reason: 'SMS provider is not configured.' }
    case 'log':
      console.log('sms (log provider)', to.slice(-4), message)
      return { ok: true, provider: 'log', status: 200 }
    case 'txtconnect':
      return await sendWithTxtConnect(to, message, options)
    case 'arkesel':
      return await sendWithArkesel(to, message, options)
    case 'mnotify':
      return await sendWithMnotify(to, message, options)
    default:
      console.error('unknown SMS provider', provider)
      return { ok: false, provider, reason: `Unknown SMS provider: ${provider}.` }
  }
}

/** @returns whether the message was handed over for delivery */
export async function sendSms(to: string, message: string): Promise<boolean> {
  const result = await sendSmsDetailed(to, message)
  return result.ok
}

async function sendWithTxtConnect(
  to: string,
  message: string,
  options: SmsSendOptions,
): Promise<SmsDeliveryResult> {
  const apiKey = cleanSmsApiKey(getEnv('TXTCONNECT_API_KEY', options.env))
  const sender = cleanSmsSenderId(getEnv('TXTCONNECT_SENDER_ID', options.env))
  if (!apiKey || !sender) {
    console.error('txtconnect is missing TXTCONNECT_API_KEY or TXTCONNECT_SENDER_ID')
    return {
      ok: false,
      provider: 'txtconnect',
      reason: 'TXTCONNECT_API_KEY or TXTCONNECT_SENDER_ID is not configured.',
    }
  }
  const recipient = smsRecipient(to)
  if (!recipient) {
    console.error('sms not sent: phone number cannot be used', to.slice(-4))
    return {
      ok: false,
      provider: 'txtconnect',
      reason: 'Phone number cannot be formatted for SMS delivery.',
    }
  }

  const fetchFn = options.fetchImpl ?? fetch
  const unicode = isUnicodeSms(message)

  // 1. TxtConnect POST (`POST /dev/api/sms/send`) — Laravel validator requires boolean `unicode: true | false`
  let response: Response
  try {
    response = await fetchFn(TXTCONNECT_SEND_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        to: recipient,
        from: sender,
        unicode,
        sms: message,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Network error contacting TxtConnect.'
    console.error('txtconnect request failed', reason)
    return { ok: false, provider: 'txtconnect', reason }
  }

  const body = await response.json().catch(() => null)
  const parsed = parseTxtConnectResponse(response.status, response.ok, body)
  if (parsed.ok) {
    console.log('sms sent via txtconnect', recipient.slice(-4), parsed.messageId ?? '')
    return parsed
  }

  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  const data = record?.data && typeof record.data === 'object' ? (record.data as Record<string, unknown>) : null
  const rawCode = String(data?.status_code ?? record?.status_code ?? '')
  const rawDetail = String(data?.reason ?? record?.reason ?? '')

  // 2. Live fallback to TxtConnect's path GET (`GET /dev/api/sms/send/{to}/{from}/{unicode}/{sms}` using '1'|'0' for Laravel boolean)
  if (!options.fetchImpl && !rawDetail.toLowerCase().includes('user_slug')) {
    try {
      const pathFlag = unicode ? '1' : '0'
      const pathUrl = `${TXTCONNECT_SEND_URL}/${encodeURIComponent(recipient)}/${encodeURIComponent(sender)}/${pathFlag}/${encodeURIComponent(message)}`
      const getResp = await fetchFn(pathUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      })
      const getBody = await getResp.json().catch(() => null)
      const getParsed = parseTxtConnectResponse(getResp.status, getResp.ok, getBody)
      if (getParsed.ok) {
        console.log('sms sent via txtconnect (GET path fallback)', recipient.slice(-4), getParsed.messageId ?? '')
        return getParsed
      }
    } catch {
      // Keep primary parsed result below
    }
  }

  console.error(
    'txtconnect refused sms',
    response.status,
    rawCode,
    rawDetail || parsed.reason,
    JSON.stringify(data?.errors ?? record?.errors ?? {}),
  )
  return parsed
}

async function sendWithArkesel(
  to: string,
  message: string,
  options: SmsSendOptions,
): Promise<SmsDeliveryResult> {
  const apiKey = cleanSmsApiKey(getEnv('TXTCONNECT_API_KEY', options.env))
  const sender = cleanSmsSenderId(getEnv('TXTCONNECT_SENDER_ID', options.env))
  if (!apiKey || !sender) {
    return { ok: false, provider: 'arkesel', reason: 'Arkesel API key or Sender ID is not configured.' }
  }
  const recipient = smsRecipient(to)
  if (!recipient) {
    return { ok: false, provider: 'arkesel', reason: 'Phone number cannot be formatted for SMS delivery.' }
  }
  const fetchFn = options.fetchImpl ?? fetch
  try {
    const response = await fetchFn(ARKESEL_SEND_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'api-key': apiKey },
      body: JSON.stringify({ sender, message, recipients: [recipient] }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
    const statusStr = String(body?.status ?? '').toLowerCase()
    if (response.ok && (statusStr === 'success' || statusStr === 'ok')) {
      return { ok: true, provider: 'arkesel', status: response.status }
    }
    const reason =
      (typeof body?.message === 'string' && body.message.trim()) || `Arkesel HTTP ${response.status}`
    return { ok: false, provider: 'arkesel', status: response.status, reason }
  } catch (error) {
    return {
      ok: false,
      provider: 'arkesel',
      reason: error instanceof Error ? error.message : 'Network error contacting Arkesel.',
    }
  }
}

async function sendWithMnotify(
  to: string,
  message: string,
  options: SmsSendOptions,
): Promise<SmsDeliveryResult> {
  const apiKey = cleanSmsApiKey(getEnv('TXTCONNECT_API_KEY', options.env))
  const sender = cleanSmsSenderId(getEnv('TXTCONNECT_SENDER_ID', options.env))
  if (!apiKey || !sender) {
    return { ok: false, provider: 'mnotify', reason: 'mNotify API key or Sender ID is not configured.' }
  }
  const recipient = smsRecipient(to)
  if (!recipient) {
    return { ok: false, provider: 'mnotify', reason: 'Phone number cannot be formatted for SMS delivery.' }
  }
  const fetchFn = options.fetchImpl ?? fetch
  try {
    const response = await fetchFn(`${MNOTIFY_SEND_URL}?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipient: [recipient],
        sender,
        message,
        is_schedule: false,
        schedule_date: '',
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    })
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null
    const code = String(body?.code ?? '').trim()
    const statusStr = String(body?.status ?? '').toLowerCase()
    if (response.ok && (code === '2000' || statusStr === 'success')) {
      return { ok: true, provider: 'mnotify', status: response.status }
    }
    const reason =
      (typeof body?.message === 'string' && body.message.trim()) || `mNotify HTTP ${response.status}`
    return { ok: false, provider: 'mnotify', status: response.status, reason }
  } catch (error) {
    return {
      ok: false,
      provider: 'mnotify',
      reason: error instanceof Error ? error.message : 'Network error contacting mNotify.',
    }
  }
}
