import { useEffect, useState } from 'react'
import { formatAccraDateTime } from '../../utils/accraTime'
import { smsRecipient } from '../../../supabase/functions/_shared/rules/smsPhone.js'

const SMS_TEXT = {
  sent: () => 'SMS sent.',
  skipped: (reason) => `SMS not sent: ${reason}`,
  failed: (reason) => `SMS failed: ${reason}`,
}

/** A one-time setup link HR just made: whether it was texted, plus Copy and WhatsApp buttons. */
export default function LinkResult({ url, expiresAt, sms, smsReason, phone = '' }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return undefined
    const timer = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(timer)
  }, [copied])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  const waDigits = smsRecipient(String(phone ?? ''))
  const waText = encodeURIComponent(`Hello, complete your NexBridge Workforce setup here: ${url}`)
  const waHref = waDigits
    ? `https://wa.me/${waDigits}?text=${waText}`
    : `https://wa.me/?text=${waText}`

  return (
    <div className="link-result" role="status">
      {sms && <p className={`link-result-sms link-result-sms-${sms}`}>{(SMS_TEXT[sms] ?? SMS_TEXT.skipped)(smsReason)}</p>}
      <div className="link-result-row" style={{ flexWrap: 'wrap', gap: 8 }}>
        <input className="sh-form-input link-result-url" readOnly value={url} aria-label="Setup link" onFocus={(e) => e.target.select()} />
        <button type="button" className="btn btn-secondary" onClick={copy}>{copied ? 'Copied' : 'Copy link'}</button>
        <a
          className="btn btn-primary"
          href={waHref}
          target="_blank"
          rel="noopener noreferrer"
          style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center' }}
        >
          Send on WhatsApp
        </a>
      </div>
      <p className="ed-hint">Works once. Expires {formatAccraDateTime(expiresAt)}. {sms ? 'Send it by WhatsApp if the SMS did not go.' : 'Send it privately, for example by WhatsApp.'}</p>
    </div>
  )
}
