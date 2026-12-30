import { useEffect, useRef, useState } from 'react'
import { fetchTrail, trailPollPlan } from '../../services/trailService'

const LIVE_REFETCH_MS = 30000

/**
 * Loads one person's trail for one day, and keeps a live day growing by
 * re-fetching every 30 s while the tab is visible. `target` is
 * { staffId, date } or null.
 * @returns {{ state: 'idle'|'loading'|'ready'|'error', data: object|null, stale?: boolean }}
 */
export function useTrail(companyId, target, hidden) {
  const [result, setResult] = useState({ state: 'idle', data: null, stale: false })
  const lastGoodRef = useRef(null)
  const keyRef = useRef('')
  const staffId = target?.staffId ?? ''
  const date = target?.date ?? ''

  useEffect(() => {
    if (!staffId || !date) return undefined
    const targetKey = `${companyId}|${staffId}|${date}`
    if (keyRef.current !== targetKey) {
      keyRef.current = targetKey
      lastGoodRef.current = null
    }
    let cancelled = false
    let timer = 0
    const load = async (first) => {
      if (first && !lastGoodRef.current) setResult({ state: 'loading', data: null, stale: false })
      let failed = false
      try {
        const data = await fetchTrail(companyId, staffId, date)
        if (cancelled) return
        lastGoodRef.current = data
        const plan = trailPollPlan({ lastGood: data, failed: false })
        setResult({ state: 'ready', data, stale: plan.stale })
      } catch {
        if (cancelled) return
        failed = true
        const plan = trailPollPlan({ lastGood: lastGoodRef.current, failed: true })
        if (lastGoodRef.current) {
          setResult({ state: 'ready', data: lastGoodRef.current, stale: plan.stale })
        } else {
          setResult({ state: 'error', data: null, stale: false })
        }
      }
      const plan = trailPollPlan({ lastGood: lastGoodRef.current, failed })
      if (!cancelled && plan.poll && !hidden) timer = setTimeout(() => load(false), LIVE_REFETCH_MS)
    }
    void load(true)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [companyId, staffId, date, hidden])

  // With no target there is no trail, whatever an earlier fetch left behind.
  return staffId && date ? result : { state: 'idle', data: null, stale: false }
}
