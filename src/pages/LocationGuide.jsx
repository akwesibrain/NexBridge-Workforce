import { useEffect, useState } from 'react'
import LocationTutorialVideo from '../components/tracking/LocationTutorialVideo'
import '../styles/registration.css'

const SHARE_URL_FALLBACK = 'https://workrecords.online/location-guide'

function resolveGuideUrl() {
  if (typeof window !== 'undefined' && window.location?.origin) {
    return `${window.location.origin}/location-guide`
  }
  return SHARE_URL_FALLBACK
}

/**
 * Dedicated shareable worker guide (`/location-guide`) showing how to turn on
 * phone Location Services on Android and iPhone and allow browser access.
 * HR can send `https://workrecords.online/location-guide` directly on WhatsApp.
 */
export default function LocationGuide({ onAttendance, onBack }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const previousTitle = document.title
    document.title = 'How to Turn On Location · NexBridge Workforce'
    window.scrollTo?.(0, 0)
    return () => {
      document.title = previousTitle || 'NexBridge Workforce'
    }
  }, [])

  const handleCopyLink = async () => {
    const shareUrl = resolveGuideUrl()
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareUrl)
        setCopied(true)
        setTimeout(() => setCopied(false), 3500)
      }
    } catch {
      // Ignore clipboard failures in restricted webviews
    }
  }

  return (
    <main className="registration-page location-guide-page">
      <div className="registration-shell">
        <header className="registration-brand">
          <span className="registration-brand-mark" aria-hidden="true">NB</span>
          NexBridge Workforce
        </header>

        <section className="card" aria-labelledby="loc-guide-title">
          <p className="step-eyebrow">1-Minute Phone Setup</p>
          <h1 className="step-title" id="loc-guide-title">How to Turn On Phone Location</h1>
          <p className="step-description">
            To clock in, clock out, or record shop visits on your phone, turn on Location
            Services (GPS) and tap <strong>Allow</strong> when your browser asks for access.
          </p>

          <LocationTutorialVideo autoExpand />

          <div className="loc-guide-share-bar" style={{ marginTop: 16 }}>
            <div className="loc-guide-share-text">
              <strong>Share this guide with a colleague</strong>
              <span>{copied ? '✓ Guide link copied — paste in WhatsApp or SMS.' : SHARE_URL_FALLBACK}</span>
            </div>
            <button
              type="button"
              className="btn btn-secondary loc-guide-copy-btn"
              onClick={handleCopyLink}
            >
              {copied ? '✓ Link copied' : 'Copy guide link'}
            </button>
          </div>

          <div className="loc-guide-checklists" style={{ marginTop: 18 }}>
            <div className="loc-gate-guide">
              <strong>Android (Chrome) Checklist</strong>
              <ol>
                <li>Swipe down from the top of your screen and switch <b>Location</b> ON (or open <b>Settings</b> → <b>Location</b> → enable <b>Use Location</b>).</li>
                <li>Open <b>workrecords.online</b> in Chrome and tap <b>Allow</b> when asked for location permission.</li>
                <li>If blocked earlier, tap the <b>tune / lock icon</b> next to the address bar → <b>Permissions</b> → <b>Location</b> → <b>Allow</b>.</li>
              </ol>
            </div>

            <div className="loc-gate-guide">
              <strong>iPhone (Safari / Chrome) Checklist</strong>
              <ol>
                <li>Open <b>Settings</b> → <b>Privacy &amp; Security</b> → <b>Location Services</b> and switch it <b>ON</b>.</li>
                <li>Scroll down to <b>Safari Websites</b> (or <b>Chrome</b>), select <b>While Using the App</b>, and turn <b>Precise Location</b> ON.</li>
                <li>Return to <b>workrecords.online</b> and tap <b>Allow</b> when prompted (or tap <b>aA</b> → <b>Website Settings</b> → <b>Location</b> → <b>Allow</b>).</li>
              </ol>
            </div>
          </div>

          <div className="step-actions" style={{ marginTop: 22 }}>
            {onBack ? (
              <button type="button" className="btn btn-secondary" onClick={onBack}>
                Back
              </button>
            ) : (
              <a className="btn btn-secondary" href="/">
                Back
              </a>
            )}
            <a
              className="btn btn-primary"
              href="/attendance"
              onClick={(e) => {
                if (!onAttendance || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return
                e.preventDefault()
                onAttendance()
              }}
            >
              Go to Attendance Check-In
            </a>
          </div>
        </section>
      </div>
    </main>
  )
}
