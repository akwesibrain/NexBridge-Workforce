/**
 * Employee SMS attendance verification endpoints (`/verify/:token`).
 *
 * `pingVerificationLocation` captures the employee's real-time GPS coordinates as
 * soon as they open the SMS link without spending the one-time token, while
 * `submitVerificationCheck` completes the face + GPS verification.
 */

import { api } from './backend/client'

export function fetchVerificationCheck(token) {
  return api(`/verify/${encodeURIComponent(token)}`)
}

export function pingVerificationLocation(token, { shopId, latitude, longitude, accuracy = null, isMock = false } = {}) {
  return api(`/verify/${encodeURIComponent(token)}/ping`, {
    method: 'POST',
    body: {
      ...(shopId ? { shopId } : {}),
      latitude,
      longitude,
      accuracy,
      isMock: isMock === true,
    },
  })
}

export function submitVerificationCheck(token, payload) {
  return api(`/verify/${encodeURIComponent(token)}`, {
    method: 'POST',
    body: payload,
  })
}
