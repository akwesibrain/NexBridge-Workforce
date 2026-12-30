import { useEffect, useRef, useState } from 'react'
import { fetchFleetTrails } from '../../services/trailService'

const EMPTY_TRAILS = {}

/**
 * Fetches and refreshes live movement trails & kinematics for all Supervisors,
 * Sales Reps, and Merchandisers in `companyId` on `date`.
 */
export function useFleetTrails(companyId, date, refreshKey, hidden = false) {
  const [state, setState] = useState({ status: 'idle', trails: EMPTY_TRAILS, asOf: null })
  const lastKeyRef = useRef('')

  useEffect(() => {
    if (!companyId || !date || hidden) return undefined
    let cancelled = false
    const reqKey = `${companyId}|${date}`
    const isNewScope = lastKeyRef.current !== reqKey
    lastKeyRef.current = reqKey

    if (isNewScope) {
      setState((prev) => ({ ...prev, status: 'loading' }))
    }

    fetchFleetTrails(companyId, date)
      .then((res) => {
        if (cancelled) return
        setState({
          status: 'ready',
          trails: res?.trails && typeof res.trails === 'object' ? res.trails : EMPTY_TRAILS,
          asOf: res?.asOf ?? null,
        })
      })
      .catch(() => {
        if (cancelled) return
        setState((prev) => ({
          status: prev.status === 'ready' ? 'ready' : 'error',
          trails: prev.trails,
          asOf: prev.asOf,
        }))
      })

    return () => {
      cancelled = true
    }
  }, [companyId, date, refreshKey, hidden])

  return state
}
