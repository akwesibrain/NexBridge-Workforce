import InstallAppCard from '../components/common/InstallAppCard'
// The landing page brings its own styles (the pages that also import
// registration.css are lazy-loaded and arrive only when opened).
import '../styles/registration.css'
import '../styles/landing.css'

/**
 * Entry screen — choose between attendance check-in, branch verification,
 * employee self-registration, and HR dashboard.
 *
 * Self-registration stays permanently active on every device because all
 * attendance, face scans, branch GPS checks, and field shifts are monitored.
 */
const POLICY_LINKS = [
  ['/privacy', 'Privacy Policy'],
  ['/tracking-policy', 'Tracking Policy'],
  ['/terms', 'Terms and Conditions'],
  ['/cookies', 'Cookie Policy'],
]

export default function Home({ onRegister, onAttendance, onVerifyBranch, onHr, onLocationGuide, onPolicy }) {
  return (
    <main className="registration-page landing-page">
      <div className="registration-shell">
        <header className="registration-brand">
          <span className="registration-brand-mark" aria-hidden="true">
            WA
          </span>
          NexBridge Workforce
        </header>

        <section className="card">
          <div className="welcome-hero">
            <div className="welcome-icon" aria-hidden="true">
              <svg width="36" height="36" viewBox="0 0 24 24" fill="none">
                <circle
                  cx="12"
                  cy="12"
                  r="9"
                  stroke="currentColor"
                  strokeWidth="2"
                />
                <path
                  d="M12 7v5l3 2"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <h1 className="step-title">NexBridge Workforce</h1>
            <p className="step-description" style={{ marginBottom: 0 }}>
              Employee self-service and HR portal.
            </p>
          </div>

          <InstallAppCard />

          <div className="home-actions">
            <button
              type="button"
              className="home-option"
              onClick={onAttendance}
            >
              <span className="home-option-icon" aria-hidden="true">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M9 11l3 3L22 4"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span className="home-option-text">
                <span className="home-option-title">Attendance Check-In</span>
                <span className="home-option-desc">
                  Already registered? Use your Staff ID and face verification
                  to check in or out.
                </span>
              </span>
              <span className="home-option-arrow" aria-hidden="true">→</span>
            </button>

            <button
              type="button"
              className="home-option"
              onClick={() => {
                if (onVerifyBranch) {
                  onVerifyBranch()
                } else if (typeof window !== 'undefined') {
                  window.history?.pushState?.(null, '', '/verify-location')
                  window.dispatchEvent?.(new Event('popstate'))
                }
              }}
            >
              <span className="home-option-icon" aria-hidden="true">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M12 21s-7-5.8-7-11a7 7 0 1 1 14 0c0 5.2-7 11-7 11z"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle cx="12" cy="10" r="2.5" stroke="currentColor" strokeWidth="2" />
                </svg>
              </span>
              <span className="home-option-text">
                <span className="home-option-title">Verify Branch Location</span>
                <span className="home-option-desc">
                  Sales Reps, Merchandisers &amp; Supervisors: select a shop,
                  mall or supermarket and verify your GPS within its radius.
                </span>
              </span>
              <span className="home-option-arrow" aria-hidden="true">→</span>
            </button>

            <button
              type="button"
              className="home-option"
              onClick={onRegister}
            >
              <span className="home-option-icon" aria-hidden="true">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                  <path
                    d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <circle
                    cx="9"
                    cy="7"
                    r="4"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <path
                    d="M19 8v6M22 11h-6"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </span>
              <span className="home-option-text">
                <span className="home-option-title">New Employee Registration</span>
                <span className="home-option-desc">
                  First time here? Self-register your profile &amp; face to get your Staff ID immediately.
                </span>
              </span>
              <span className="home-option-arrow" aria-hidden="true">→</span>
            </button>

            <a
              href="/location-guide"
              className="home-location-help"
              onClick={(e) => {
                const navigate = onLocationGuide || (onPolicy ? () => onPolicy('/location-guide') : null)
                if (!navigate || e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return
                e.preventDefault()
                navigate()
              }}
            >
              <span className="home-location-help-icon" aria-hidden="true">▶</span>
              <span className="home-location-help-text">
                <strong>Need help turning on phone location?</strong>
                <span>Watch the 1-minute setup video for Android &amp; iPhone</span>
              </span>
              <span className="home-location-help-pill" aria-hidden="true">1 min</span>
            </a>

            <button
              type="button"
              className="home-option"
              onClick={onHr}
            >
              <span className="home-option-icon" aria-hidden="true">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                  <rect
                    x="3"
                    y="3"
                    width="7"
                    height="9"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <rect
                    x="14"
                    y="3"
                    width="7"
                    height="5"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <rect
                    x="14"
                    y="12"
                    width="7"
                    height="9"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                  <rect
                    x="3"
                    y="16"
                    width="7"
                    height="5"
                    rx="1.5"
                    stroke="currentColor"
                    strokeWidth="2"
                  />
                </svg>
              </span>
              <span className="home-option-text">
                <span className="home-option-title">HR Dashboard</span>
                <span className="home-option-desc">
                  View employees, attendance records and today&apos;s overview.
                </span>
              </span>
              <span className="home-option-arrow" aria-hidden="true">→</span>
            </button>
          </div>
        </section>

        <nav className="legal-links" aria-label="Policies">
          {POLICY_LINKS.map(([path, label]) => (
            <a
              key={path}
              href={path}
              onClick={(e) => {
                if (!onPolicy || e.metaKey || e.ctrlKey || e.shiftKey) return
                e.preventDefault()
                onPolicy(path)
              }}
            >
              {label}
            </a>
          ))}
        </nav>
      </div>
    </main>
  )
}
