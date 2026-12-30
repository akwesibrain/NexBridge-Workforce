import { useEffect, useId, useRef, useState } from 'react'
import {
  TUTORIAL_CAPTIONS_SRC,
  TUTORIAL_CHAPTERS,
  TUTORIAL_POSTER_SRC,
  TUTORIAL_VIDEO_SRC,
  chapterFromTime,
  detectTutorialDevice,
} from './locationTutorialData'
import './location-sharing.css'

/**
 * Reusable mobile-first 1-minute video guide showing workers how to turn on
 * phone Location Services (Android & iPhone) and tap Allow in their browser.
 *
 * Uses `preload="none"` so zero video bytes are downloaded until Play or a
 * chapter chip is tapped, `playsInline` for iOS Safari inline playback, and
 * default English WebVTT captions for noisy shops/warehouses.
 */
export function LocationTutorialVideo({
  autoExpand = true,
  compact = false,
  userAgent,
}) {
  const videoRef = useRef(null)
  const detectedDevice = detectTutorialDevice(userAgent)
  const [expanded, setExpanded] = useState(Boolean(autoExpand))
  const [activeChapter, setActiveChapter] = useState(null)

  const jumpToChapter = (chapter) => {
    setActiveChapter(chapter.id)
    const video = videoRef.current
    if (!video) return

    if (typeof video.readyState === 'number' && video.readyState === 0 && chapter.seconds > 0) {
      video.addEventListener?.(
        'loadedmetadata',
        () => {
          try {
            video.currentTime = chapter.seconds
          } catch {
            // Ignore seek failure before stream readiness
          }
        },
        { once: true },
      )
    }

    try {
      video.currentTime = chapter.seconds
    } catch {
      // Metadata will apply chapter.seconds via loadedmetadata listener
    }

    const playPromise = video.play?.()
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {})
    }
  }

  if (!expanded) {
    return (
      <div className={`loc-tutorial${compact ? ' is-compact' : ''}`}>
        <button
          type="button"
          className="loc-gate-video-toggle"
          aria-expanded="false"
          onClick={() => setExpanded(true)}
        >
          <span className="loc-gate-video-toggle-icon" aria-hidden="true">▶</span>
          <span className="loc-gate-video-toggle-text">Watch 1-min Video: How to Turn On Location</span>
          <span className="loc-gate-video-toggle-pill">0:59</span>
        </button>
      </div>
    )
  }

  return (
    <div className={`loc-tutorial${compact ? ' is-compact' : ''}`} data-tutorial-device={detectedDevice || 'other'}>
      <div className="loc-tutorial-player-wrap">
        <video
          ref={videoRef}
          className="loc-tutorial-video"
          controls
          playsInline
          preload="none"
          poster={TUTORIAL_POSTER_SRC}
          onTimeUpdate={(e) => {
            const next = chapterFromTime(e.currentTarget.currentTime || 0)
            setActiveChapter((prev) => (prev === next ? prev : next))
          }}
        >
          <source src={TUTORIAL_VIDEO_SRC} type="video/mp4" />
          <track
            kind="captions"
            src={TUTORIAL_CAPTIONS_SRC}
            srcLang="en"
            label="English"
            default
          />
          Your browser does not support embedded video. Open /location-guide in Chrome or Safari.
        </video>
      </div>

      <div className="loc-tutorial-chapters-wrap">
        <p className="loc-tutorial-chapters-label">Jump to section (tap to play):</p>
        <div className="loc-tutorial-chapters" role="group" aria-label="Video chapters">
          {TUTORIAL_CHAPTERS.map((chapter) => {
            const isUserDevice = Boolean(chapter.device && chapter.device === detectedDevice)
            const isActive = activeChapter === chapter.id
            return (
              <button
                key={chapter.id}
                type="button"
                className={`loc-tutorial-chip${isActive ? ' is-active' : ''}${isUserDevice ? ' is-device' : ''}`}
                aria-pressed={isActive}
                onClick={() => jumpToChapter(chapter)}
              >
                <span className="loc-tutorial-chip-top">
                  <span className="loc-tutorial-chip-title">{chapter.label}</span>
                  <span className="loc-tutorial-chip-time">{chapter.timeLabel}</span>
                </span>
                {isUserDevice && (
                  <span className="loc-tutorial-device-badge">Your device</span>
                )}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/**
 * Lightweight dismissible modal wrapper around `<LocationTutorialVideo />` for
 * personal-phone check-in and field check/visit screens.
 */
export function LocationTutorialModal({
  open,
  onClose,
  title = 'How to Turn On Phone Location',
}) {
  const titleId = useId()
  const closeBtnRef = useRef(null)

  useEffect(() => {
    if (!open) return undefined
    closeBtnRef.current?.focus?.()
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose?.()
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown)
      return () => window.removeEventListener('keydown', onKeyDown)
    }
    return undefined
  }, [open, onClose])

  if (!open) return null

  return (
    <div
      className="loc-tutorial-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.()
      }}
    >
      <div className="loc-tutorial-modal-card">
        <div className="loc-tutorial-modal-head">
          <div>
            <p className="loc-tutorial-modal-eyebrow">1-Minute Setup Guide</p>
            <h2 className="loc-tutorial-modal-title" id={titleId}>{title}</h2>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="loc-tutorial-modal-close"
            aria-label="Close video guide"
            onClick={() => onClose?.()}
          >
            ✕
          </button>
        </div>

        <p className="loc-tutorial-modal-desc">
          Watch the steps for Android or iPhone, then tap <strong>Allow</strong> when your browser asks for your location.
        </p>

        <LocationTutorialVideo autoExpand compact />

        <div className="loc-tutorial-modal-foot">
          <a className="btn btn-secondary loc-tutorial-modal-link" href="/location-guide">
            Open full guide page
          </a>
          <button type="button" className="btn btn-primary loc-tutorial-modal-done" onClick={() => onClose?.()}>
            Done
          </button>
        </div>
      </div>
    </div>
  )
}

export default LocationTutorialVideo
