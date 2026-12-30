import { smsRecipient } from './rules/smsPhone.js'
import { getActiveSmsGatewayOverride, sanitizeSmsAscii, sendSmsDetailed, smsConfigured } from './smsSender.ts'

export type PlannedSmsMessage = {
  to: string
  message: string
}

export type PlannedSmsPair = {
  employeeSms: PlannedSmsMessage | null
  hrSms: PlannedSmsMessage | null
}

/**
 * Best-effort background SMS dispatcher for check-in, check-out, and verification notifications.
 * Deduplicates recipient numbers if an employee's phone matches the HR alert phone,
 * and never throws so attendance/verification responses are never blocked.
 */
export async function dispatchPlannedSmsNotifications(plan: PlannedSmsPair): Promise<{ sent: number; failed: number }> {
  if (!plan?.employeeSms && !plan?.hrSms) return { sent: 0, failed: 0 }
  try {
    await getActiveSmsGatewayOverride()
    if (!smsConfigured()) return { sent: 0, failed: 0 }

    const seenRecipients = new Set<string>()
    const queue: PlannedSmsMessage[] = []

    for (const item of [plan.employeeSms, plan.hrSms]) {
      if (!item?.to || !item?.message) continue
      const normalized = smsRecipient(item.to)
      if (!normalized || seenRecipients.has(normalized)) continue
      seenRecipients.add(normalized)
      queue.push({ to: item.to, message: sanitizeSmsAscii(item.message) })
    }

    let sent = 0
    let failed = 0
    for (const item of queue) {
      const res = await sendSmsDetailed(item.to, item.message).catch((err) => {
        console.error('event sms notification error', err)
        return { ok: false, provider: 'unknown', reason: 'unexpected error' }
      })
      if (res.ok) sent += 1
      else failed += 1
    }
    return { sent, failed }
  } catch (err) {
    console.error('could not dispatch planned sms notifications', err)
    return { sent: 0, failed: 0 }
  }
}
