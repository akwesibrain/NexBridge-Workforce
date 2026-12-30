/**
 * Workplace QR displays on the server: finding a display's secret and checking
 * the pass a phone got by scanning its code.
 */

import { checkSitePass, passDisplayId, SHARED_DISPLAY_COMPANIES_LABEL } from '../_shared/rules/siteCode.js'
import { ApiError, db, must } from './lib.ts'

export type Site = { displayId: string; companyId: string; name: string }

export const SCAN_AGAIN = 'Your workplace QR scan has expired. Scan the code on the screen again.'
export const DISPLAY_EXPIRED = 'This workplace QR display has expired. Ask HR to extend it or set up a new display.'

export type ActiveDisplayInfo = {
  id: string
  companyId: string
  companyName: string
  name: string
  secret: string
  expiresAt: string | null
  expired: boolean
}

/**
 * Inspects a workplace display (`status === 'active'`), returning its secret and
 * expiration state (`expired: true` when `expires_at <= now`), or `null` when
 * switched off, missing, or not yet paired. Works universally across companies.
 */
export async function activeDisplay(id: string): Promise<ActiveDisplayInfo | null> {
  const display = await must(
    db.from('workplace_displays').select('id, company_id, name, status, expires_at').eq('id', id).maybeSingle(),
  )
  if (!display || display.status !== 'active') return null
  const expiresAt = (display.expires_at as string | null) ?? null
  const expired = Boolean(expiresAt && Date.parse(expiresAt) <= Date.now())
  const secret = await must(db.from('display_secrets').select('secret').eq('display_id', id).maybeSingle())
  if (expired) {
    return {
      id: display.id as string,
      companyId: display.company_id as string,
      companyName: SHARED_DISPLAY_COMPANIES_LABEL,
      name: display.name as string,
      secret: (secret?.secret as string | undefined) ?? '',
      expiresAt,
      expired: true,
    }
  }
  if (!secret) return null
  return {
    id: display.id as string,
    companyId: display.company_id as string,
    companyName: SHARED_DISPLAY_COMPANIES_LABEL,
    name: display.name as string,
    secret: secret.secret as string,
    expiresAt,
    expired: false,
  }
}

export const inspectDisplay = activeDisplay

/**
 * The workplace a pass proves, or null when none was sent.
 * A pass that was sent for an expired display throws `410 site-display-expired`;
 * an expired/invalid pass throws `410 site-expired`.
 */
export async function siteFromPass(pass: unknown): Promise<Site | null> {
  if (pass == null || pass === '') return null
  const id = typeof pass === 'string' ? passDisplayId(pass) : null
  const display = id ? await activeDisplay(id) : null
  if (display?.expired) {
    throw new ApiError(410, DISPLAY_EXPIRED, { code: 'site-display-expired' })
  }
  if (!display || !display.secret || !(await checkSitePass(pass as string, display.secret))) {
    throw new ApiError(410, SCAN_AGAIN, { code: 'site-expired' })
  }
  return { displayId: display.id, companyId: display.companyId, name: display.name }
}
