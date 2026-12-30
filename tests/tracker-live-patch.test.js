import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Record every table read and every realtime subscription the cache makes.
const state = vi.hoisted(() => ({ reads: [], channels: [] }))
vi.mock('../src/services/backend/client', () => {
  const query = (table) => {
    state.reads.push(table)
    const builder = {
      select: () => builder,
      gte: () => builder,
      order: () => builder,
      range: async () => ({ data: [], error: null }),
    }
    return builder
  }
  const channel = (name) => {
    const ch = { name, handlers: [] }
    state.channels.push(ch)
    const builder = {
      on: (type, filter, handler) => { ch.handlers.push({ type, filter, handler }); return builder },
      subscribe: () => builder,
    }
    ch.builder = builder
    return builder
  }
  return { supabase: { from: query, channel, removeChannel: vi.fn() }, api: vi.fn(), submit: vi.fn() }
})

const { cacheVersion, patchRow, rows, startLiveRefresh } = await import('../src/services/backend/cache.js')

beforeEach(() => {
  state.reads.length = 0
  state.channels.length = 0
  vi.stubGlobal('document', { hidden: false })
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('patchRow', () => {
  it('adds a new row and announces the change', () => {
    const before = cacheVersion()
    patchRow('tracking_latest', 'staff_id', { staff_id: 'OPS-0001', latitude: 5.6, longitude: -0.18 })
    expect(rows('tracking_latest').find((r) => r.staff_id === 'OPS-0001')?.latitude).toBe(5.6)
    expect(cacheVersion()).toBeGreaterThan(before)
  })

  it('replaces the row with the same key instead of duplicating it', () => {
    patchRow('tracking_latest', 'staff_id', { staff_id: 'OPS-0002', latitude: 5.0, longitude: -1.0 })
    patchRow('tracking_latest', 'staff_id', { staff_id: 'OPS-0002', latitude: 5.1, longitude: -1.1 })
    const matches = rows('tracking_latest').filter((r) => r.staff_id === 'OPS-0002')
    expect(matches).toHaveLength(1)
    expect(matches[0].latitude).toBe(5.1)
  })
})

describe('startLiveRefresh realtime handling', () => {
  it('patches tracking_latest from the event payload without re-reading whole tables', () => {
    const stop = startLiveRefresh()
    const ch = state.channels[0]
    expect(ch).toBeDefined()
    state.reads.length = 0
    ch.handlers[0].handler({ eventType: 'UPDATE', new: { staff_id: 'OPS-0003', latitude: 6.7, longitude: -1.6 } })
    expect(rows('tracking_latest').find((r) => r.staff_id === 'OPS-0003')?.longitude).toBe(-1.6)
    expect(state.reads).toEqual([])
    stop()
  })

  it('falls back to a full re-read when the payload has no row (a delete)', async () => {
    const stop = startLiveRefresh()
    const ch = state.channels[state.channels.length - 1]
    state.reads.length = 0
    ch.handlers[0].handler({ eventType: 'DELETE', old: { staff_id: 'OPS-0003' } })
    await Promise.resolve()
    expect(state.reads).toContain('tracking_latest')
    expect(state.reads).toContain('tracking_sessions')
    stop()
  })
})
