import { addDaysToKey } from '../../../supabase/functions/_shared/rules/accraTime.js'
import { TRAIL_RETENTION_DAYS } from '../../../supabase/functions/_shared/rules/tracking.js'
import { TRACKER_GROUPS } from '../../services/liveTrackerService'
import { formatAccraTime } from '../../utils/accraTime'

const SPEEDS = [30, 60]

function minutesText(m) {
  if (m == null) return '—'
  if (m < 60) return `${m} min`
  return `${Math.floor(m / 60)} h ${m % 60} min`
}

/**
 * The trail controls over the map: whose day is shown, a date picker over the
 * retention window, the day's numbers, and playback (slider + play at ×30 or
 * ×60). The route itself is drawn by TrailLayer.
 */
export default function TrailPanel({ target, trail, today, playback, onPlayback, onDateChange, onClose }) {
  const data = trail.data
  const points = data?.points ?? []
  const firstMs = points.length ? Date.parse(points[0].at) : 0
  const lastMs = points.length ? Date.parse(points[points.length - 1].at) : 0
  const canPlay = points.length > 1 && lastMs > firstMs
  const ms = playback?.ms ?? firstMs
  const playing = Boolean(playback?.playing)
  const speed = playback?.speed ?? SPEEDS[0]
  const group = TRACKER_GROUPS[target.category]

  const empty = {
    expired: `This day's trail has already been deleted — trails are kept for ${TRAIL_RETENTION_DAYS} days.`,
    none: 'No locations were recorded for this person on this day.',
  }

  return (
    <div className="lt-hud lt-trail-panel" role="region" aria-label="Trail replay">
      <div className="lt-trail-head">
        <div>
          <h3>{target.name}</h3>
          <span className="lt-panel-cat">{group ? `${group.single} · ` : ''}route for the day</span>
        </div>
        <button type="button" className="lt-close" onClick={onClose} aria-label="Close the trail">×</button>
      </div>
      <div className="lt-trail-controls">
        <label className="sr-only" htmlFor="lt-trail-date">Day</label>
        <input
          id="lt-trail-date"
          type="date"
          className="lt-input"
          value={target.date}
          min={addDaysToKey(today, -(TRAIL_RETENTION_DAYS - 1))}
          max={today}
          onChange={(e) => e.target.value && onDateChange(e.target.value)}
        />
        {data?.status === 'live' && (
          <span className="lt-trail-live">
            {trail.stale ? 'Live — reconnecting…' : 'Live — still growing'}
          </span>
        )}
      </div>

      {trail.state === 'loading' && <p className="lt-note">Loading the day's route…</p>}
      {trail.state === 'error' && <p className="lt-note">The trail could not be loaded. Check the connection and try again.</p>}
      {trail.state === 'ready' && !points.length && (
        <p className="lt-note">{empty[data.status] ?? empty.none}</p>
      )}

      {trail.state === 'ready' && points.length > 0 && (
        <>
          <p className="lt-trail-stats">
            {points.length} points · {formatAccraTime(points[0].at)} – {formatAccraTime(points[points.length - 1].at)}
            {data.summary && <> · {minutesText(data.summary.trackedMinutes)} tracked · {Math.round((data.summary.distanceM ?? 0) / 100) / 10} km</>}
          </p>
          {(data.stays ?? []).length > 0 && (
            <p className="lt-trail-stays">
              Shop stays: {data.stays.map((s) => `${s.shopName} (${s.minutes} min)`).join(' · ')}
            </p>
          )}
          {canPlay && (
            <div className="lt-trail-play">
              <button
                type="button"
                className="lt-btn"
                aria-pressed={playing}
                onClick={() => onPlayback(playing
                  ? { ms, speed, playing: false }
                  : { ms: ms >= lastMs ? firstMs : ms, speed, playing: true })}
              >
                {playing ? 'Pause' : 'Play'}
              </button>
              {SPEEDS.map((s) => (
                <button key={s} type="button" className={`lt-btn${speed === s ? ' is-on' : ''}`} aria-pressed={speed === s} onClick={() => onPlayback({ ms, playing, speed: s })}>
                  ×{s}
                </button>
              ))}
              <input
                type="range"
                className="lt-trail-slider"
                min={firstMs}
                max={lastMs}
                step={30000}
                value={ms}
                aria-label="Moment of the day"
                onChange={(e) => onPlayback({ ms: Number(e.target.value), speed, playing: false })}
              />
              <span className="lt-trail-time">{formatAccraTime(new Date(ms).toISOString())}</span>
            </div>
          )}
        </>
      )}
    </div>
  )
}
