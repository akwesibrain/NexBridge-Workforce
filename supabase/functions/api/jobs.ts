/** Scheduled work. Only the database scheduler holds the secret these need. */

import { Hono } from 'npm:hono@4.6.14'
import { getActiveSmsGatewayOverride, sendSmsDetailed, smsConfigured } from '../_shared/smsSender.ts'
import { accraDateKey } from '../_shared/rules/accraTime.js'
import { loadFacts, loadSettings, syncNotifications } from './facts.ts'
import { DISPATCH_CONCURRENCY, isEmployeeActive, runInBatches, sameSecret } from './guards.ts'
import { ApiError, applyChange, db, found, must, sha256Hex } from './lib.ts'
import {
  buildVerificationSmsMessage,
  ensureTodayVerificationSchedule,
  type ExistingScheduleRow,
  planClockInVerificationSchedule,
  reconcileTodayVerificationSchedule,
  type ScheduleRow,
} from './scheduleHelper.ts'
import { closePastDays } from './trackingDays.ts'
import { listsFor } from './trackingFacts.ts'

export const jobRoutes = new Hono()

jobRoutes.use('*', async (c, next) => {
  const secret = Deno.env.get('JOBS_SECRET')
  if (!secret) throw new ApiError(503, 'Scheduled jobs are not configured.')
  if (!(await sameSecret(c.req.header('x-job-secret') ?? '', secret))) throw new ApiError(403, 'Forbidden.')
  await next()
})

/**
 * Generate verification schedule rows for `now`'s Accra date (full shift before
 * shift start, or remaining shift mid-day) for eligible field employees who do
 * not already have schedule rows today.
 */
export async function scheduleVerificationForToday(
  options: { now?: Date; staffIds?: string[] } = {},
): Promise<{ skipped?: string; scheduled: number }> {
  return await ensureTodayVerificationSchedule(
    {
      smsConfigured,
      loadFacts,
      listsFor,
      existingScheduledEmployees: async (date: string, staffIds?: string[]) => {
        let query = db.from('verification_schedule').select('employee_id').eq('date', date)
        if (staffIds?.length) query = query.in('employee_id', staffIds)
        const rows = await found(query)
        return [...new Set(rows.map((r) => r.employee_id as string))]
      },
      upsertScheduleRows: async (rows: ScheduleRow[]) => {
        await must(
          db.from('verification_schedule').upsert(rows, {
            onConflict: 'employee_id,date,verification_number',
            ignoreDuplicates: true,
          }),
        )
      },
    },
    options,
  )
}

/**
 * Ensures clocked-in field staff receive their full `checksPerDay` quota across
 * their remaining shift even when earlier pre-clock-in schedule rows were cancelled
 * before they arrived or mid-day registration created fewer rows.
 */
export async function rescheduleClockedInVerificationForToday(
  options: { now?: Date; staffIds?: string[]; requireClockedIn?: boolean } = {},
): Promise<{ skipped?: string; scheduled: number }> {
  await getActiveSmsGatewayOverride()
  if (!smsConfigured()) return { skipped: 'SMS not configured', scheduled: 0 }
  const now = options.now ?? new Date()
  const date = accraDateKey(now)
  const { settings, ctx, roster } = await loadFacts({
    from: date,
    to: date,
    staffIds: options.staffIds,
    now,
  })
  if (!settings.monitoring?.smsEnabled) {
    return { skipped: 'SMS checks are turned off', scheduled: 0 }
  }

  let existingQuery = db
    .from('verification_schedule')
    .select('id, employee_id, company_id, date, verification_number, scheduled_at, dispatched_at, result')
    .eq('date', date)
  if (options.staffIds?.length) existingQuery = existingQuery.in('employee_id', options.staffIds)
  const existingRows = (await found(existingQuery)) as unknown as ExistingScheduleRow[]

  const plan = planClockInVerificationSchedule({
    now,
    roster,
    settings,
    ctx,
    existingRows,
    requireClockedIn: options.requireClockedIn ?? true,
  })

  if (plan.staffIdsToClean.length) {
    // Remove undispatched or pre-clock-in cancelled rows for these staff before upserting fresh remaining-shift times
    await must(
      db
        .from('verification_schedule')
        .delete()
        .eq('date', date)
        .in('employee_id', plan.staffIdsToClean)
        .or('dispatched_at.is.null,result.eq.cancelled'),
    )
  }
  if (plan.rowsToUpsert.length) {
    await must(
      db.from('verification_schedule').upsert(plan.rowsToUpsert, {
        onConflict: 'employee_id,date,verification_number',
      }),
    )
  }
  return { scheduled: plan.rowsToUpsert.length }
}

/**
 * Reconcile today's `verification_schedule` rows after HR changes `checksPerDay`
 * (`1..10`) or `smsEnabled` in Monitoring settings: cancels excess undispatched
 * rows above `checksPerDay` and schedules additional future checks when increased.
 */
export async function reconcileVerificationForToday(
  options: { now?: Date; staffIds?: string[] } = {},
): Promise<{ skipped?: string; scheduled: number; cancelled: number }> {
  return await reconcileTodayVerificationSchedule(
    {
      smsConfigured,
      loadFacts,
      loadExistingScheduleRows: async (date: string, staffIds?: string[]) => {
        let query = db
          .from('verification_schedule')
          .select('id, employee_id, company_id, date, verification_number, scheduled_at, dispatched_at, result')
          .eq('date', date)
        if (staffIds?.length) query = query.in('employee_id', staffIds)
        const rows = await found(query)
        return rows as unknown as ExistingScheduleRow[]
      },
      cancelExcessRows: async ({ date, aboveNumber, nowIso, staffIds }) => {
        let query = db
          .from('verification_schedule')
          .update({ dispatched_at: nowIso, result: 'cancelled' })
          .eq('date', date)
          .is('dispatched_at', null)
          .gt('verification_number', aboveNumber)
        if (staffIds?.length) query = query.in('employee_id', staffIds)
        const cancelled = await must(query.select('id'))
        return cancelled?.length ?? 0
      },
      upsertReconciledRows: async (rows: ScheduleRow[]) => {
        await must(
          db.from('verification_schedule').upsert(rows, {
            onConflict: 'employee_id,date,verification_number',
          }),
        )
      },
    },
    options,
  )
}

function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const BATCH = 200

/** Dispatch any due `verification_schedule` rows up to `now`. */
export async function dispatchDueVerificationChecks(
  now = new Date(),
): Promise<{ skipped?: string; sent: number; failed?: number; cancelled?: number }> {
  await getActiveSmsGatewayOverride()
  if (!smsConfigured()) return { skipped: 'SMS not configured', sent: 0 }
  const settings = await loadSettings()
  if (!settings.monitoring.smsEnabled) return { skipped: 'SMS checks are turned off', sent: 0 }
  const appUrl = Deno.env.get('APP_URL')?.replace(/\/$/, '')
  if (!appUrl) throw new ApiError(503, 'APP_URL is not configured.')

  const nowIso = now.toISOString()
  const today = accraDateKey(now)
  const due = await found(
    db
      .from('verification_schedule')
      .select('*')
      .is('dispatched_at', null)
      .lte('scheduled_at', nowIso)
      .order('scheduled_at')
      .limit(BATCH),
  )
  if (!due.length) return { sent: 0, failed: 0, cancelled: 0 }

  const empIds = [...new Set(due.map((row) => row.employee_id))]
  const dates = [...new Set(due.map((row) => row.date))]
  const [employees, lists, eventRows, corrRows] = await Promise.all([
    found(db.from('employees').select('staff_id, phone, assigned_shop_id, status').in('staff_id', empIds)),
    listsFor(empIds),
    found(db.from('attendance_events').select('employee_id, date, type').in('employee_id', empIds).in('date', dates)),
    found(
      db
        .from('attendance_corrections')
        .select('employee_id, date, clock_in, clock_out')
        .in('employee_id', empIds)
        .in('date', dates),
    ),
  ])
  const byId = new Map(employees.map((row) => [row.staff_id, row]))
  const eventsByKey = new Map<string, string[]>()
  eventRows.forEach((e) => {
    const k = `${e.employee_id}|${e.date}`
    eventsByKey.set(k, [...(eventsByKey.get(k) ?? []), e.type])
  })
  const corrByKey = new Map(corrRows.map((r) => [`${r.employee_id}|${r.date}`, r]))
  const expiresAt = new Date(now.getTime() + settings.monitoring.responseWindowMinutes * 60000).toISOString()

  const outcomes = await runInBatches(due, DISPATCH_CONCURRENCY, async (row) => {
    const employee = byId.get(row.employee_id)
    const k = `${row.employee_id}|${row.date}`
    const types = eventsByKey.get(k) ?? []
    const corr = corrByKey.get(k)
    const clockedIn = types.includes('check-in') || Boolean(corr?.clock_in)
    const clockedOut = types.includes('check-out') || types.includes('face-lockout') || Boolean(corr?.clock_out)
    // Never dispatch for an inactive employee, before clock-in, after clock-out, or on a past day.
    if (!isEmployeeActive(employee) || row.date < today || !clockedIn || clockedOut) {
      await must(
        db
          .from('verification_schedule')
          .update({ dispatched_at: nowIso, result: 'cancelled' })
          .eq('id', row.id)
          .is('dispatched_at', null),
      )
      return 'cancelled' as const
    }

    // Claim the schedule row atomically only while `dispatched_at` is still null so
    // concurrent clock-outs, deactivations, or overlapping runs cannot send duplicate SMS.
    const claimed = await must(
      db
        .from('verification_schedule')
        .update({ dispatched_at: nowIso })
        .eq('id', row.id)
        .is('dispatched_at', null)
        .select('id'),
    )
    if (!claimed?.length) return 'cancelled' as const

    const primaryShopId = lists.get(row.employee_id)?.[0] ?? employee?.assigned_shop_id ?? null
    const eventId = `${row.employee_id}-${row.date}-v${row.verification_number}`
    const token = newToken()
    try {
      await applyChange([
        {
          table: 'verification_events',
          op: 'insert',
          row: {
            event_id: eventId,
            employee_id: row.employee_id,
            company_id: row.company_id,
            shop_id: primaryShopId,
            date: row.date,
            verification_number: row.verification_number,
            dispatched_at: nowIso,
            delivery_status: 'sending',
          },
        },
        {
          table: 'verification_tokens',
          op: 'insert',
          row: { token_hash: await sha256Hex(token), event_id: eventId, expires_at: expiresAt },
        },
      ])
    } catch (error) {
      console.error('could not claim check', eventId, error)
      return 'skipped' as const
    }

    const message = buildVerificationSmsMessage(appUrl, token, settings.monitoring.responseWindowMinutes)
    const delivery = await sendSmsDetailed(employee?.phone ?? '', message).catch((error) => {
      console.error('sms failed', eventId, error)
      return { ok: false, provider: 'unknown', reason: 'SMS exception' }
    })
    await applyChange([
      {
        table: 'verification_events',
        op: 'update',
        match: { event_id: eventId },
        row: delivery.ok
          ? { delivery_status: 'delivered' }
          : { delivery_status: 'failed', result: 'sms-failed', gps_verification_status: 'unavailable' },
      },
    ])
    return delivery.ok ? ('sent' as const) : ('failed' as const)
  })

  let sent = 0
  let failed = 0
  let cancelled = 0
  for (const outcome of outcomes) {
    if (outcome === 'sent') sent += 1
    else if (outcome === 'failed') failed += 1
    else if (outcome === 'cancelled') cancelled += 1
  }
  return { sent, failed, cancelled }
}

jobRoutes.post('/generate-schedule', async (c) => {
  const result = await scheduleVerificationForToday()
  const healed = await rescheduleClockedInVerificationForToday({ requireClockedIn: true })
  return c.json(
    result.skipped
      ? { skipped: result.skipped }
      : { scheduled: (result.scheduled ?? 0) + (healed.scheduled ?? 0) },
  )
})

jobRoutes.post('/dispatch', async (c) => {
  const result = await dispatchDueVerificationChecks()
  return c.json(result.skipped ? { skipped: result.skipped } : { sent: result.sent, failed: result.failed ?? 0, cancelled: result.cancelled ?? 0 })
})

/** Checks nobody answered in time. A missed check is never an absence. */
jobRoutes.post('/close-missed', async (c) => {
  const expired = await found(
    db
      .from('verification_tokens')
      .select('event_id, verification_events!inner(result, delivery_status)')
      .is('used_at', null)
      .lt('expires_at', new Date().toISOString())
      .is('verification_events.result', null)
      .limit(BATCH),
  )
  if (expired.length) {
    await applyChange(
      expired.map((row) => {
        const event = row.verification_events as unknown as { delivery_status: string }
        return {
          table: 'verification_events',
          op: 'update',
          match: { event_id: row.event_id },
          row: event.delivery_status === 'delivered' ? { result: 'missed' } : { result: 'sms-failed', delivery_status: 'failed' },
        }
      }),
    )
  }
  return c.json({ closed: expired.length })
})

/** Summarise each past day's location trail, then delete it. */
jobRoutes.post('/tracking-close-day', async (c) => c.json({ days: await closePastDays() }))

jobRoutes.post('/sync-notifications', async (c) => {
  const result = await syncNotifications()
  const dayAgo = new Date(Date.now() - 86400000).toISOString()
  await must(db.from('rate_limits').delete().lt('window_start', dayAgo))
  return c.json(result)
})
