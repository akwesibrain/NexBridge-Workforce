import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/services/backend/client', () => ({ api: vi.fn(), submit: vi.fn(), ApiFailure: class extends Error {}, supabase: { auth: { getSession: async () => ({ data: { session: null } }) } } }))
vi.mock('../src/services/backend/cache', () => ({ rows: () => [], refresh: async () => {}, cacheVersion: () => 1, useCacheVersion: () => 1, uses24HourClock: () => false, photoUrl: (p) => p ?? null }))

const { default: HrAssistant } = await import('../src/components/assistant/HrAssistant')
const user = { name: 'Akua Mensah' }
const geo = { title: 'Change geofence radius', target: 'Melcom Spintex — Spintex Road, Accra', changes: [{ label: 'Geofence radius', from: '150 m', to: '200 m' }], confirmLabel: 'Change radius' }
const rem = { title: 'Remove shop', target: 'China Mall Kasoa', changes: [{ label: 'Status', from: 'Active', to: 'Removed' }], danger: true, confirmLabel: 'Remove shop' }
const render = (messages, open = true) => renderToStaticMarkup(createElement(HrAssistant, { user, companyId: 'retail', companyLabel: 'Retail', onNavigate: () => {}, defaultOpen: open, initialMessages: messages }))
const bot = (extra) => ({ id: 2, from: 'bot', text: 'Here is the change. Nothing happens until you confirm.', items: [], links: [], suggestions: [], ...extra })

describe('HR Assistant panel', () => {
  it('shows the rule in the header and a navy launcher when closed', () => {
    expect(render(null, false)).toContain('as-launcher')
    expect(render(null)).toContain('Changes only when you confirm')
  })

  it('shows a waiting change as a slip with Now → After, Confirm and Cancel', () => {
    const html = render([bot({ proposal: geo })])
    expect(html).toContain('as-slip')
    expect(html).toMatch(/Now<\/small><b>150 m/)
    expect(html).toMatch(/After<\/small><b>200 m/)
    expect(html).toContain('>Change radius<')
    expect(html).toContain('>Cancel<')
    expect(html).toContain('Nothing changes until you confirm')
    expect(html).toContain('Sending a new message cancels the change waiting above')
  })

  it('makes removals a one-second hold, never a single click', () => {
    const html = render([bot({ proposal: rem })])
    expect(html).toContain('is-hold')
    expect(html).toContain('Hold to remove shop')
    expect(html).toContain('Hold for one second to confirm')
  })

  it('stamps a done change and says it was logged; shows nothing to confirm after cancel', () => {
    const done = render([bot({ proposal: geo, state: 'done', outcome: 'The geofence of Melcom Spintex is now 200 m.', at: '10:42 AM' })])
    expect(done).toContain('Done · 10:42 AM')
    expect(done).toContain('Logged · 10:42 AM · Akua Mensah')
    expect(done).not.toContain('>Change radius<')
    const cancelled = render([bot({ proposal: geo, state: 'cancelled' })])
    expect(cancelled).toContain('Cancelled. Nothing was changed.')
    expect(cancelled).not.toContain('>Cancel<')
  })
})
