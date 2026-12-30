/**
 * End of the tracking day and the daily report.
 *
 * closeDay summarises each person's trail for a date (time tracked, coverage,
 * distance, stays at their listed shops) and saves the summary without any
 * coordinates. It runs nightly (jobs), and as a backup whenever a past day is
 * asked for or a new day's first point arrives. The points themselves stay
 * for TRAIL_RETENTION_DAYS so HR can replay the route on the map; a
 * database-only sweep (app_private.sweep_tracking) deletes them after that.
 */

import { Hono } from 'npm:hono@4.6.14'
import { accraDateKey } from '../_shared/rules/accraTime.js'
import { categoryForPosition, TRACKED_CATEGORIES } from '../_shared/rules/categories.js'
import { buildRecords } from '../_shared/rules/records.js'
import { isDateKey } from '../_shared/rules/tenure.js'
import { LIVE_STALE_MINUTES, TRAIL_RETENTION_DAYS, outletLabel, shopStays, summariseMovementState, summariseTrail, thinTrailPoints, trackingResult, trailSessionFor, trailStatus, trailStops, visitFromRow } from '../_shared/rules/tracking.js'
import { assertCompany, type HrEnv } from './auth.ts'
import { loadFacts } from './facts.ts'
import { asPoint, listsFor, loadTrackingDays, shopsFor } from './trackingFacts.ts'
import { allRows, db, found, invalid, must, rpc } from './lib.ts'

export const hrTrackingRoutes = new Hono<HrEnv>()

// deno-lint-ignore no-explicit-any
type Row = Record<string, any>
/**
 * Summarise and delete a date's trails. Sessions still open before their
 * closing time (an overnight shift) are left alone.
 */
export async function closeDay(date: string, now = new Date()) {
  const nowIso = now.toISOString()
  const closedNow = await found(
    db.from('tracking_sessions')
      .update({ status: 'closed', closed_reason: 'day-end', closed_at: nowIso })
      .eq('date', date).eq('status', 'open').lte('closes_at', nowIso)
      .select('staff_id'),
  )
  if (closedNow.length) {
    await must(db.from('tracking_latest').update({ session_status: 'closed' }).eq('date', date).in('staff_id', closedNow.map((s: Row) => s.staff_id)))
  }

  // Sessions not yet summarised. Each is saved under a lock by
  // save_session_summary, so a second run at the same moment changes nothing.
  const sessions = await found(
    db.from('tracking_sessions').select('*').eq('date', date).eq('status', 'closed').is('summarised_at', null).eq('trail_expired', false),
  )
  const lists = await listsFor(sessions.map((s: Row) => s.staff_id))
  const shops = await shopsFor([...lists.values()].flat())

  let count = 0
  for (const session of sessions) {
    const points = await allRows('location_points', 'recorded_at', (q: Row) => q.eq('session_id', session.id))
    const flags = await found(db.from('tracking_flags').select('kind, points').eq('staff_id', session.staff_id).eq('date', date))
    const trail = points.map(asPoint)
    const end = session.clock_out_at ?? points[points.length - 1]?.recorded_at ?? session.clock_in_at
    const s = summariseTrail(trail, session.clock_in_at, end)
    const listShops = (lists.get(session.staff_id) ?? []).map((id) => shops.get(id)).filter(Boolean)
    const saved = await rpc<boolean>('save_session_summary', {
      p_session: session.id,
      p_points: points.length,
      p_summary: {
        tracked_minutes: s.trackedMinutes,
        points: s.points,
        first_at: s.firstAt,
        last_at: s.lastAt,
        covered_minutes: s.coveredMinutes,
        coverage: s.coverage,
        signal_lost: s.signalLost,
        longest_gap_minutes: s.longestGapMinutes,
        distance_m: s.distanceM,
        shop_stays: shopStays(trail, listShops),
        mock_points: flags.find((f: Row) => f.kind === 'mock')?.points ?? 0,
        speed_points: flags.find((f: Row) => f.kind === 'speed')?.points ?? 0,
      },
    })
    if (saved) count += 1
  }
  await must(db.from('tracking_latest').delete().lt('date', accraDateKey(now)))
  return { closed: closedNow.length, summarised: count }
}

/**
 * Close every past day that still needs it: an open session, or a closed one
 * with no summary yet. (Points no longer mean "needs closing" — retained
 * trails keep their points for up to 30 days after the summary is saved.)
 */
export async function closePastDays(today = accraDateKey()) {
  const sessions = await found(
    db.from('tracking_sessions')
      .select('date')
      .lt('date', today)
      .or('status.eq.open,and(status.eq.closed,summarised_at.is.null,trail_expired.is.false)')
      .limit(1000),
  )
  const dates = [...new Set(sessions.map((row: Row) => row.date))].sort()
  for (const date of dates) await closeDay(date)
  return dates.length
}

/* --------------------------------------------------------------------------
 * Live map snapshot
 * ------------------------------------------------------------------------ */

function dutyText(r: Row) {
  if (r.status === 'on-leave') return 'On leave'
  if (r.atWork) return 'On duty'
  if (r.clockOut) return 'Clocked out — tracking stopped'
  if (r.status === 'absent') return 'Marked absent'
  if (r.status === 'incomplete') return 'No clock-out'
  if (!r.workday) return 'Not scheduled'
  return 'Not clocked in'
}

hrTrackingRoutes.get('/tracking/live', async (c) => {
  const companyId = c.req.query('companyId') ?? ''
  if (!companyId) throw invalid({ companyId: 'Choose a company.' })
  assertCompany(c, companyId)

  const now = new Date()
  const today = accraDateKey(now)
  const { roster, ctx, shopsById } = await loadFacts({ from: today, to: today, now })
  const fieldRoster = roster
    .filter((e: Row) => e.companyId === companyId)
    .map((e: Row) => ({ ...e, category: categoryForPosition(e.position) }))
    .filter((e: Row) => TRACKED_CATEGORIES.includes(e.category))

  const staffIds = fieldRoster.map((e: Row) => e.employeeId)
  const [lists, latestRows, sessionRows, visitRows] = staffIds.length
    ? await Promise.all([
        listsFor(staffIds),
        found(db.from('tracking_latest').select('*').in('staff_id', staffIds).eq('date', today)),
        found(db.from('tracking_sessions').select('staff_id, status, clock_out_at, closes_at').in('staff_id', staffIds).eq('date', today)),
        allRows('outlet_visits', ['occurred_at', 'id'], (q: Row) => q.in('staff_id', staffIds).eq('date', today)),
      ])
    : [new Map<string, string[]>(), [], [], []]

  const latestById = new Map(latestRows.map((row: Row) => [row.staff_id, row]))
  const sessionById = new Map(sessionRows.map((row: Row) => [row.staff_id, row]))
  const visitsById = new Map<string, ReturnType<typeof visitFromRow>[]>()
  visitRows.forEach((row: Row) => {
    const list = visitsById.get(row.staff_id) ?? []
    list.push(visitFromRow(row))
    visitsById.set(row.staff_id, list)
  })

  const records = buildRecords(fieldRoster, [today], ctx)
  const people = records.map((r: Row) => {
    const category = categoryForPosition(r.position)
    const isMerch = category === 'merchandiser'
    const listIds = lists.get(r.employeeId) ?? (r.shop ? [r.shop.shopId] : [])
    const shops = listIds.map((id: string) => shopsById.get(id)).filter(Boolean)
    const visits = visitsById.get(r.employeeId) ?? []
    const latestVisit = visits[visits.length - 1] ?? null
    const session = sessionById.get(r.employeeId) ?? null
    const live = latestById.get(r.employeeId) ?? null

    // Fallback before first live ping: latest visited mapped outlet (Sales Rep / Supervisor)
    // or primary allocated shop (Merchandiser). Never invented.
    let fallback: Row | null = null
    if (!isMerch) {
      for (let i = visits.length - 1; i >= 0; i -= 1) {
        const v = visits[i]
        const sh = v.outlet?.shopId ? shopsById.get(v.outlet.shopId) : null
        if (sh && sh.latitude != null) {
          fallback = { latitude: sh.latitude, longitude: sh.longitude, accuracy: null, source: 'outlet', at: v.time, place: sh.shopName }
          break
        }
      }
    } else if (shops[0] && shops[0].latitude != null) {
      fallback = { latitude: shops[0].latitude, longitude: shops[0].longitude, accuracy: null, source: 'shop', at: null, place: shops[0].shopName }
    }

    const clockedOut = Boolean(r.clockOut) || session?.status === 'closed' || (session?.closes_at && Date.parse(session.closes_at) <= now.getTime())
    if (!r.clockIn || clockedOut) {
      return {
        employeeId: r.employeeId,
        fullName: r.fullName,
        category,
        duty: clockedOut && r.clockIn ? 'Clocked out — tracking stopped' : dutyText(r),
        onDuty: false,
        visitsToday: isMerch ? null : visits.length,
        lastEvent: latestVisit ? `Visit at ${outletLabel(latestVisit.outlet, shopsById)}` : null,
        lastEventAt: r.clockOut ?? latestVisit?.time ?? r.clockIn ?? null,
        shops,
        position: null,
      }
    }

    if (!live || live.session_status !== 'open') {
      return {
        employeeId: r.employeeId,
        fullName: r.fullName,
        category,
        duty: 'Clocked in — no live location yet',
        onDuty: true,
        visitsToday: isMerch ? null : visits.length,
        lastEvent: latestVisit
          ? `Visit at ${outletLabel(latestVisit.outlet, shopsById)}`
          : 'Phone has not sent a location (mobile data, Location or the page may be off)',
        lastEventAt: latestVisit?.time ?? r.clockIn ?? null,
        shops,
        position: fallback,
      }
    }

    const mins = Math.max(0, Math.round((now.getTime() - Date.parse(live.recorded_at)) / 60000))
    const lost = mins > LIVE_STALE_MINUTES
    return {
      employeeId: r.employeeId,
      fullName: r.fullName,
      category,
      duty: lost ? `Clocked in — signal lost ${mins} min ago` : 'Clocked in — live',
      onDuty: true,
      visitsToday: isMerch ? null : visits.length,
      lastEvent: lost
        ? 'No location for a while (mobile data or Location may be off, or the page closed)'
        : (latestVisit ? `Visit at ${outletLabel(latestVisit.outlet, shopsById)}` : 'Live location'),
      lastEventAt: live.recorded_at,
      shops,
      position: {
        latitude: live.latitude,
        longitude: live.longitude,
        accuracy: live.accuracy,
        source: 'live',
        at: live.recorded_at,
        place: null,
      },
    }
  }).sort((a: Row, b: Row) => a.fullName.localeCompare(b.fullName))

  const counts: Record<string, { total: number; placed: number; onDuty: number }> = {
    supervisor: { total: 0, placed: 0, onDuty: 0 },
    'sales-rep': { total: 0, placed: 0, onDuty: 0 },
    merchandiser: { total: 0, placed: 0, onDuty: 0 },
  }
  people.forEach((p: Row) => {
    const bucket = counts[p.category]
    if (!bucket) return
    bucket.total += 1
    if (p.position) bucket.placed += 1
    if (p.onDuty) bucket.onDuty += 1
  })

  return c.json({ asOf: now.toISOString(), people, counts })
})

/* --------------------------------------------------------------------------
 * Multi-employee live movement trails for Supervisors, Sales Reps & Merchandisers
 * ------------------------------------------------------------------------ */

hrTrackingRoutes.get('/tracking/fleet-trails', async (c) => {
  const companyId = c.req.query('companyId') ?? ''
  const now = new Date()
  const today = accraDateKey(now)
  const date = (c.req.query('date') ?? '').trim() || today
  if (!companyId) throw invalid({ companyId: 'Choose a company.' })
  assertCompany(c, companyId)
  if (!isDateKey(date) || date > today) throw invalid({ date: 'Choose a date up to today.' })

  const employees = await found(
    db.from('employees')
      .select('staff_id, full_name, position, company_id, status')
      .eq('company_id', companyId)
      .eq('status', 'ACTIVE'),
  )
  const fieldStaff = employees
    .map((e: Row) => ({
      staffId: e.staff_id as string,
      fullName: e.full_name as string,
      category: categoryForPosition(e.position),
    }))
    .filter((e) => TRACKED_CATEGORIES.includes(e.category))

  const staffIds = fieldStaff.map((e) => e.staffId)
  if (!staffIds.length) {
    return c.json({ date, asOf: now.toISOString(), trails: {} })
  }

  const [sessionRows, pointRows, visitRows, branchVerifyRows] = await Promise.all([
    found(db.from('tracking_sessions').select('*').eq('company_id', companyId).eq('date', date).in('staff_id', staffIds)),
    allRows('location_points', ['recorded_at', 'id'], (q: Row) => q.eq('date', date).in('staff_id', staffIds)),
    allRows('outlet_visits', ['occurred_at', 'id'], (q: Row) => q.eq('company_id', companyId).eq('date', date).in('staff_id', staffIds)),
    found(
      db.from('branch_location_verifications')
        .select('staff_id, shop_id, shop_name, latitude, longitude, gps_accuracy, occurred_at, verified')
        .eq('company_id', companyId)
        .eq('date', date)
        .eq('verified', true)
        .in('staff_id', staffIds)
        .order('occurred_at', { ascending: true }),
    ).catch(() => [] as Row[]),
  ])

  const visitShopIds = [...new Set(visitRows.map((v: Row) => v.shop_id).filter(Boolean))]
  const shopsMap = await shopsFor(visitShopIds)
  const sessionByStaff = new Map(sessionRows.map((s: Row) => [s.staff_id, s]))

  const rawPointsByStaff = new Map<string, Array<{ latitude: number; longitude: number; accuracy: number | null; at: string; source?: string; label?: string }>>()
  const pushPoint = (staffId: string, pt: { latitude: number; longitude: number; accuracy: number | null; at: string; source?: string; label?: string }) => {
    if (!Number.isFinite(pt.latitude) || !Number.isFinite(pt.longitude) || !pt.at) return
    const list = rawPointsByStaff.get(staffId) ?? []
    list.push(pt)
    rawPointsByStaff.set(staffId, list)
  }

  pointRows.forEach((p: Row) => {
    pushPoint(p.staff_id, {
      latitude: Number(p.latitude),
      longitude: Number(p.longitude),
      accuracy: p.accuracy ?? null,
      at: p.recorded_at,
      source: 'gps',
    })
  })

  // Include verified branch GPS fixes when no phone stream point already sits within 60s
  branchVerifyRows.forEach((bv: Row) => {
    if (bv.latitude == null || bv.longitude == null) return
    const existing = rawPointsByStaff.get(bv.staff_id) ?? []
    const t = Date.parse(bv.occurred_at)
    if (!existing.some((p) => Math.abs(Date.parse(p.at) - t) <= 60000)) {
      pushPoint(bv.staff_id, {
        latitude: Number(bv.latitude),
        longitude: Number(bv.longitude),
        accuracy: bv.gps_accuracy ?? null,
        at: bv.occurred_at,
        source: 'branch-verified',
        label: bv.shop_name ?? undefined,
      })
    }
  })

  // Include mapped outlet visit checkpoints when no GPS point sits within 120s
  visitRows.forEach((v: Row) => {
    const sh = v.shop_id ? shopsMap.get(v.shop_id) : null
    if (!sh || sh.latitude == null || sh.longitude == null) return
    const existing = rawPointsByStaff.get(v.staff_id) ?? []
    const t = Date.parse(v.occurred_at)
    if (!existing.some((p) => Math.abs(Date.parse(p.at) - t) <= 120000)) {
      pushPoint(v.staff_id, {
        latitude: Number(sh.latitude),
        longitude: Number(sh.longitude),
        accuracy: v.gps_accuracy ?? null,
        at: v.occurred_at,
        source: 'visit',
        label: sh.shopName,
      })
    }
  })

  const trails: Record<string, unknown> = {}
  const evalNowMs = date === today ? now.getTime() : Date.parse(`${date}T23:59:59Z`)

  fieldStaff.forEach((emp) => {
    const pts = (rawPointsByStaff.get(emp.staffId) ?? []).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    const session = sessionByStaff.get(emp.staffId) ?? null
    const status = session
      ? trailStatus({ session, pointCount: pts.length, date, today, retentionDays: TRAIL_RETENTION_DAYS })
      : pts.length > 0
        ? (date === today ? 'live' : 'ended')
        : 'none'
    const movement = summariseMovementState(pts, evalNowMs)
    if (status !== 'live' && movement.motionState === 'moving') {
      movement.motionState = 'idle'
      movement.moving = false
      movement.speedKmh = null
    }
    trails[emp.staffId] = {
      staffId: emp.staffId,
      fullName: emp.fullName,
      category: emp.category,
      status,
      ...movement,
      points: thinTrailPoints(pts, 120),
    }
  })

  return c.json({ date, asOf: now.toISOString(), trails })
})

/* --------------------------------------------------------------------------
 * One person's trail for one day (the map's replay)
 * ------------------------------------------------------------------------ */

hrTrackingRoutes.get('/tracking/trail', async (c) => {
  const companyId = c.req.query('companyId') ?? ''
  const staffId = (c.req.query('staffId') ?? '').trim().slice(0, 200)
  const date = c.req.query('date') ?? ''
  const now = new Date()
  const today = accraDateKey(now)
  if (!companyId) throw invalid({ companyId: 'Choose a company.' })
  assertCompany(c, companyId)
  if (!staffId) throw invalid({ staffId: 'Choose an employee.' })
  if (!isDateKey(date) || date > today) throw invalid({ date: 'Choose a date up to today.' })

  // A past day may still be waiting for its nightly close; settle it first so
  // the summary is authoritative.
  if (date < today) await closePastDays(today)

  // The session row carries the company: this is what stops one company's HR
  // replaying another company's staff by guessing IDs.
  const session = trailSessionFor(
    await must(db.from('tracking_sessions').select('*').eq('staff_id', staffId).eq('date', date).maybeSingle()),
    companyId,
  )

  const pointRows: Row[] = session
    ? await allRows('location_points', ['recorded_at', 'id'], (q: Row) => q.eq('session_id', session.id))
    : []
  const trail = pointRows.map(asPoint)
  const status = trailStatus({ session, pointCount: trail.length, date, today, retentionDays: TRAIL_RETENTION_DAYS })

  const lists = await listsFor([staffId])
  const shops = await shopsFor(lists.get(staffId) ?? [])
  const listShops = [...shops.values()]

  let summary = null
  if (session && status === 'live') {
    const endMs = session.clock_out_at ? Date.parse(session.clock_out_at) : Math.min(now.getTime(), Date.parse(session.closes_at))
    const end = new Date(Math.max(endMs, Date.parse(session.clock_in_at))).toISOString()
    const s = summariseTrail(trail, session.clock_in_at, end)
    summary = {
      trackedMinutes: s.trackedMinutes,
      points: s.points,
      coveredMinutes: s.coveredMinutes,
      coverage: s.coverage,
      signalLost: s.signalLost,
      longestGapMinutes: s.longestGapMinutes,
      distanceM: s.distanceM,
    }
  } else if (session) {
    const saved = await must(db.from('tracking_day_summaries').select('*').eq('staff_id', staffId).eq('date', date).maybeSingle())
    if (saved) {
      summary = {
        trackedMinutes: saved.tracked_minutes,
        points: saved.points,
        coveredMinutes: saved.covered_minutes,
        coverage: saved.coverage,
        signalLost: saved.signal_lost,
        longestGapMinutes: saved.longest_gap_minutes,
        distanceM: saved.distance_m,
      }
    }
  }

  const stayByShop = shopStays(trail, listShops)
  const stays = listShops
    .map((shop) => ({ shop, stay: stayByShop[shop.shopId] }))
    .filter(({ stay }) => stay && stay.minutes > 0)
    .map(({ shop, stay }) => ({
      shopId: shop.shopId,
      shopName: shop.shopName,
      latitude: shop.latitude,
      longitude: shop.longitude,
      minutes: stay.minutes,
      longestMinutes: stay.longestMinutes,
      closestM: stay.closestM,
    }))

  return c.json({
    staffId,
    date,
    status,
    retentionDays: TRAIL_RETENTION_DAYS,
    session: session
      ? { clockInAt: session.clock_in_at, clockOutAt: session.clock_out_at, closedReason: session.closed_reason }
      : null,
    points: pointRows.map((p: Row) => ({ latitude: p.latitude, longitude: p.longitude, accuracy: p.accuracy, at: p.recorded_at, flagged: p.flagged })),
    stays,
    stops: trailStops(trail),
    summary,
  })
})

/* --------------------------------------------------------------------------
 * Daily report
 * ------------------------------------------------------------------------ */

hrTrackingRoutes.get('/tracking/reports/daily', async (c) => {
  const companyId = c.req.query('companyId') ?? ''
  const date = c.req.query('date') ?? ''
  const role = c.req.query('role') ?? ''
  const now = new Date()
  const today = accraDateKey(now)
  if (!companyId) throw invalid({ companyId: 'Choose a company.' })
  assertCompany(c, companyId)
  if (!isDateKey(date) || date > today) throw invalid({ date: 'Choose a date up to today.' })
  if (role && !TRACKED_CATEGORIES.includes(role)) throw invalid({ role: 'Choose Supervisors, Sales Reps or Merchandisers.' })

  if (date < today) {
    await closePastDays(today)
    await closeDay(date, now)
  }

  const { roster, ctx } = await loadFacts({ from: date, to: date, now })
  const records = buildRecords(roster.filter((e: Row) => e.companyId === companyId), [date], ctx)
    .map((r: Row) => ({ ...r, category: categoryForPosition(r.position) }))
    .filter((r: Row) => TRACKED_CATEGORIES.includes(r.category) && (!role || r.category === role))
  const days = await loadTrackingDays(records, now)

  const rows = days.map(({ record: r, summary: s, unavailable, proof, visits }) => {
    const isMerch = r.category === 'merchandiser'
    const smsEvents = r.smsEvents ?? []
    return {
      employeeId: r.employeeId,
      fullName: r.fullName,
      category: r.category,
      clockIn: r.clockIn,
      clockOut: r.clockOut,
      stillClockedIn: Boolean(r.clockIn && !r.clockOut && r.isToday),
      visits: isMerch ? null : visits.length,
      visitRecords: isMerch ? [] : visits,
      trackedMinutes: s?.trackedMinutes ?? null,
      coverage: s?.coverage ?? null,
      signalLost: s ? s.signalLost : null,
      longestGapMinutes: s ? s.longestGapMinutes : null,
      distanceKm: s ? Math.round(s.distanceM / 100) / 10 : null,
      points: s?.points ?? null,
      shops: proof ? { listed: proof.counts.listed, proven: proof.counts.proven, flagged: proof.counts.flagged, missed: proof.counts.missed } : null,
      proof: proof ? {
        listed: proof.listed.map((l: Row) => ({
          shopId: l.shopId,
          shopName: l.shop?.shopName ?? l.shopId,
          hasMapLocation: l.shop?.latitude != null,
          status: l.status,
          scans: l.scans,
          first: l.first ? { id: l.first.id, time: l.first.time } : null,
          visitDistance: l.visitDistance ?? null,
          stayMinutes: l.stayMinutes ?? null,
          closestM: l.closestM ?? null,
        })),
        offList: proof.offList,
        counts: proof.counts,
      } : null,
      sms: {
        sent: smsEvents.length,
        verified: smsEvents.filter((e: Row) => e.result === 'verified').length,
        missed: smsEvents.filter((e: Row) => e.result === 'missed').length,
        failed: smsEvents.filter((e: Row) => ['failed-face', 'outside-shop', 'sms-failed'].includes(e.result)).length,
      },
      result: unavailable ? 'unavailable' : trackingResult({ clockIn: r.clockIn, summary: s }),
    }
  }).sort((a: Row, b: Row) => a.fullName.localeCompare(b.fullName))

  const tracked = rows.filter((r: Row) => r.coverage != null)
  return c.json({
    dateKey: date,
    rows,
    totals: {
      staff: rows.length,
      clockedIn: rows.filter((r: Row) => r.clockIn).length,
      tracked: tracked.length,
      averageCoverage: tracked.length ? tracked.reduce((n: number, r: Row) => n + r.coverage, 0) / tracked.length : null,
      distanceKm: Math.round(tracked.reduce((n: number, r: Row) => n + (r.distanceKm ?? 0), 0) * 10) / 10,
      noSignal: rows.filter((r: Row) => r.result === 'no-signal' || r.result === 'poor').length,
    },
  })
})
