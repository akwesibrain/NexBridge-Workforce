import { useEffect, useRef, useState } from 'react'
import { SUGGESTIONS, askAssistant } from '../../services/assistantService'
import { ACTION_EXAMPLES, runProposal } from '../../services/assistantActions'
import { formatAccraTime } from '../../utils/accraTime'
import '../../styles/assistant.css'

let nextId = 1
const HOLD_MS = 1000

function ChatIcon({ size = 20 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 5h16v11H9l-5 4z" />
      <path d="M8 9.5h8M8 12.5h5" />
    </svg>
  )
}

/**
 * Confirm for a proposed change. Ordinary changes confirm on click; changes
 * that remove something (proposal.danger) must be held for one second, with
 * the mouse, a finger, or Space/Enter. Letting go early resets it.
 */
function ConfirmButton({ proposal, onConfirm }) {
  const [progress, setProgress] = useState(0)
  const timer = useRef(null)
  const started = useRef(0)
  const fired = useRef(false)
  const stop = () => { cancelAnimationFrame(timer.current); timer.current = null; if (!fired.current) setProgress(0) }
  const tick = () => {
    const p = Math.min(1, (performance.now() - started.current) / HOLD_MS)
    setProgress(p)
    if (p >= 1) { fired.current = true; timer.current = null; onConfirm(); return }
    timer.current = requestAnimationFrame(tick)
  }
  const start = () => { if (timer.current || fired.current) return; started.current = performance.now(); timer.current = requestAnimationFrame(tick) }
  useEffect(() => () => cancelAnimationFrame(timer.current), [])

  if (!proposal.danger) {
    return <button type="button" className="as-go" onClick={onConfirm}>{proposal.confirmLabel}</button>
  }
  const verb = `${proposal.confirmLabel.charAt(0).toLowerCase()}${proposal.confirmLabel.slice(1)}`
  return (
    <button
      type="button"
      className="as-go is-hold"
      style={{ '--hold': progress }}
      aria-label={`${proposal.confirmLabel}. Hold for one second to confirm.`}
      onPointerDown={start}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      onKeyDown={(e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); start() } }}
      onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') stop() }}
      onClick={(e) => e.preventDefault()}
    >
      <span className="as-go-fill" aria-hidden="true" />
      <span className="as-go-label">{progress > 0 && progress < 1 ? 'Keep holding…' : `Hold to ${verb}`}</span>
    </button>
  )
}

/** A proposed change, shown as a counter slip: record, Now → After, then Confirm or Cancel. */
export function ChangeSlip({ msg, onConfirm, onCancel, user }) {
  const { proposal: p, state, outcome, at } = msg
  return (
    <div className={`as-slip${p.danger ? ' is-danger' : ''}${state ? ` is-${state}` : ''}`} role="group" aria-label={`Proposed change: ${p.title}`}>
      <div className="as-slip-kind">{p.title}</div>
      <div className="as-slip-target">{p.target}</div>
      {p.changes.map((c) => (
        <div key={c.label} className="as-slip-change">
          <span className="as-slip-label">{c.label}</span>
          <div className="as-slip-cols">
            <div className="as-slip-from"><small>Now</small><b>{c.from}</b></div>
            <span className="as-slip-arrow" aria-hidden="true">→</span>
            <div className="as-slip-to"><small>After</small><b>{c.to}</b></div>
          </div>
        </div>
      ))}
      {p.note && <p className="as-slip-note">{p.note}</p>}

      {!state && (
        <>
          <div className="as-slip-acts">
            <ConfirmButton proposal={p} onConfirm={onConfirm} />
            <button type="button" className="as-ghost" onClick={onCancel}>Cancel</button>
          </div>
          <p className="as-slip-fine">Nothing changes until you confirm. Changes are logged in the audit trail.</p>
        </>
      )}
      {state === 'running' && <p className="as-slip-status" role="status">Making the change…</p>}
      {state === 'cancelled' && <p className="as-slip-status" role="status">Cancelled. Nothing was changed.</p>}
      {state === 'failed' && <p className="as-slip-status is-failed" role="alert">{outcome} Nothing was changed.</p>}
      {state === 'done' && (
        <>
          <span className="as-stamp" aria-hidden="true">Done · {at}</span>
          <p className="as-slip-status is-done" role="status">{outcome}</p>
          <p className="as-slip-fine">Logged · {at} · {user.name}</p>
        </>
      )}
    </div>
  )
}

/**
 * HR Assistant: answers from the system's own records, within the signed-in
 * user's permissions and companies, and makes a change only when instructed and
 * confirmed (src/services/assistantActions.js). Rule-based, not an AI model.
 */
export default function HrAssistant({ user, companyId, companyLabel, onNavigate, defaultOpen = false, initialMessages = null }) {
  const [open, setOpen] = useState(defaultOpen)
  const [input, setInput] = useState('')
  const [thinking, setThinking] = useState(false)
  const [messages, setMessages] = useState(() => initialMessages ?? [{
    id: nextId++,
    from: 'bot',
    text: 'Ask about attendance, lateness, exceptions, verifications or shops. To change something, tell me what to change: I show it first, and nothing happens until you confirm.',
    items: [],
    links: [],
    suggestions: [...SUGGESTIONS.slice(0, 3), ACTION_EXAMPLES[1]],
  }])
  const listRef = useRef(null)
  const inputRef = useRef(null)
  const launcherRef = useRef(null)

  const close = () => { setOpen(false); setTimeout(() => launcherRef.current?.focus(), 0) }

  useEffect(() => {
    if (!open) return undefined
    inputRef.current?.focus()
    const onKey = (e) => { if (e.key === 'Escape') close() }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open])

  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, thinking])

  const settle = (id, patch) => setMessages((m) => m.map((x) => (x.id === id ? { ...x, ...patch } : x)))
  const confirm = async (msg) => {
    settle(msg.id, { state: 'running' })
    const result = await runProposal(msg.proposal)
    settle(msg.id, { state: result.ok ? 'done' : 'failed', outcome: result.message, at: formatAccraTime(new Date().toISOString()) })
  }

  const ask = (text) => {
    const question = text.trim()
    if (!question || thinking) return
    // A new message cancels any change still waiting for Confirm.
    setMessages((m) => [...m.map((x) => (x.proposal && !x.state ? { ...x, state: 'cancelled' } : x)), { id: nextId++, from: 'user', text: question }])
    setInput('')
    setThinking(true)
    setTimeout(() => {
      let answer
      try {
        answer = askAssistant(question, { user, companyId })
      } catch {
        answer = { text: 'Something went wrong while reading the records. Please try again.', items: [], links: [], suggestions: [] }
      }
      setMessages((m) => [...m, { id: nextId++, from: 'bot', ...answer }])
      setThinking(false)
    }, 200)
  }

  const pending = messages.some((m) => m.proposal && !m.state)

  return (
    <>
      {!open && (
        <button ref={launcherRef} type="button" className="as-launcher" onClick={() => setOpen(true)} aria-label="Open HR Assistant" aria-haspopup="dialog">
          <ChatIcon />
          <span className="as-launcher-text">HR Assistant</span>
        </button>
      )}

      {open && (
        <section className="as-panel" role="dialog" aria-modal="false" aria-labelledby="as-title">
          <header className="as-head">
            <div className="as-head-text">
              <h2 id="as-title">HR Assistant</h2>
              <p>{companyLabel}</p>
            </div>
            <span className="as-rule">Changes only when you confirm</span>
            <button type="button" className="as-close" onClick={close} aria-label="Close HR Assistant">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
            </button>
          </header>

          <ol className="as-log" ref={listRef} aria-live="polite" aria-label="Conversation">
            {messages.map((m) => (
              <li key={m.id} className={`as-msg as-msg-${m.from}`}>
                <span className="sr-only">{m.from === 'bot' ? 'HR Assistant:' : 'You:'}</span>
                {m.from === 'user' ? (
                  <p className="as-said">{m.text}</p>
                ) : (
                  <div className="as-answer">
                    <p>{m.text}</p>
                    {m.items?.length > 0 && (
                      <ul className="as-rows">
                        {m.items.map((it, i) => (
                          <li key={`${it.primary}-${i}`}><span>{it.primary}</span>{it.secondary && <span className="as-rows-2">{it.secondary}</span>}</li>
                        ))}
                      </ul>
                    )}
                    {m.proposal && (
                      <ChangeSlip msg={m} user={user} onConfirm={() => confirm(m)} onCancel={() => settle(m.id, { state: 'cancelled' })} />
                    )}
                    {m.links?.length > 0 && (
                      <div className="as-links">
                        {m.links.map((l) => (
                          <button key={l.label} type="button" className="as-link" onClick={() => onNavigate(l.nav, l.focus)}>{l.label} →</button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                {m.suggestions?.length > 0 && (
                  <div className="as-chips" aria-label="Suggestions">
                    {m.suggestions.map((sug) => (
                      <button key={sug} type="button" className="as-chip" onClick={() => ask(sug)} disabled={thinking}>{sug}</button>
                    ))}
                  </div>
                )}
              </li>
            ))}
            {thinking && <li className="as-msg as-msg-bot"><p className="as-reading">Reading the records…</p></li>}
          </ol>

          <form className="as-form" onSubmit={(e) => { e.preventDefault(); ask(input) }}>
            <label htmlFor="as-input" className="sr-only">Ask a question, or tell the HR Assistant what to change</label>
            <input
              id="as-input"
              ref={inputRef}
              className="as-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Ask, or tell me what to change…"
              maxLength={300}
              autoComplete="off"
            />
            <button type="submit" className="as-send" disabled={!input.trim() || thinking}>Send</button>
          </form>
          <p className="as-foot">
            {pending ? 'Sending a new message cancels the change waiting above. ' : ''}
            Built-in rules over this system’s records, not an AI model.
          </p>
        </section>
      )}
    </>
  )
}
