/**
 * ============================================================================
 * HR ASSISTANT — CHANGES ONLY WHEN INSTRUCTED
 * ============================================================================
 * The rule (company decision, 16 November 2026). The assistant may change
 * something in the dashboard only when the signed-in user tells it to, and
 * only like this:
 *
 *   1. Instruction only. It acts on a direct instruction that names the change
 *      ("Remove shop China Mall Kasoa", "Set the geofence of Melcom Spintex to
 *      200 m"). Questions, greetings, suggestions and its own ideas never
 *      change anything. "How do I…" is answered, not done.
 *   2. Preview, then confirm. It first shows exactly what will change: the
 *      record, and each value before → after. Nothing happens until the user
 *      presses Confirm. Enter, a timeout or a new message never confirms; a
 *      new message cancels the open proposal.
 *   3. Same permissions as the pages. It checks the user's role and company
 *      access before proposing, and the server checks them again.
 *   4. One change per instruction, on one named record. No bulk changes, no
 *      "all", no guessing which record when several match: it asks.
 *   5. Same route as the page. Every change goes through the same service and
 *      server route as the button on the page, so validation, refusals and the
 *      audit log are identical. It never writes to storage directly.
 *   6. Says what happened. After confirming it reports success or the
 *      server's exact refusal; a failure changes nothing.
 *
 * To support another instruction, add an entry to ACTIONS: a `match` that
 * recognises the instruction, a `plan` that resolves the record and returns
 * the preview, and a `run` that calls the page's own service.
 * ============================================================================
 */

import { can } from './permissionsService'
import { assignEmployeesToShop, listAllShops, removeShop, setShopLocation } from './shopsService'
import { listAttendanceRoster } from './attendanceRecordsService'
import { getVisitList } from './visitListService'

const shopListOf = (e) => { const list = getVisitList(e.employeeId); return list.length ? list : e.assignedShopId ? [e.assignedShopId] : [] }

const norm = (t) => (t ?? '').toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim()

/** Polite wrappers are still instructions: "please…", "can you…", "could you…". */
function stripPoliteness(q) {
  return q.replace(/^(please |kindly |can you |could you |would you |i want you to |i'd like you to |go ahead and )+/g, '').replace(/[.!]+$/g, '').replace(/ please$/, '').trim()
}

const QUESTION = /^(how|what|why|when|where|who|which|is|are|does|do|should|may i|can i)\b|\?$/

/** True only for a direct instruction to change something. */
export function isInstruction(text) {
  const raw = norm(text)
  if (!raw || QUESTION.test(raw)) return false
  const q = stripPoliteness(raw)
  return /^(remove|delete|deactivate|set|change|update|assign|add|move)\b/.test(q)
}

/** Active shops in the user's companies whose name the instruction names. */
function findShops(fragment, companyIds) {
  const f = norm(fragment).replace(/^(the |shop |store |branch )+/g, '').trim()
  if (f.length < 3) return []
  const shops = listAllShops().filter((s) => s.status === 'active' && companyIds.includes(s.companyId))
  const exact = shops.filter((s) => norm(s.shopName) === f || norm(s.shopId) === f)
  if (exact.length) return exact
  return shops.filter((s) => norm(s.shopName).includes(f) || f.includes(norm(s.shopName)))
}

function findEmployee(fragment, companyIds) {
  const f = norm(fragment)
  const roster = listAttendanceRoster(null).filter((e) => companyIds.includes(e.companyId))
  const byId = roster.filter((e) => norm(e.employeeId) === f)
  if (byId.length) return byId
  return roster.filter((e) => norm(e.fullName) === f || norm(e.fullName).includes(f))
}

const shopLabel = (s) => `${s.shopName}${s.addressLine ? ` — ${s.addressLine}` : ''}`

/** When an instruction names more than one record, ask instead of guessing. */
function pick(kind, list, verb, toText) {
  if (list.length === 0) return { refuse: `I couldn’t find that ${kind} in your companies. Check the spelling, or use the exact name.` }
  if (list.length > 1) {
    return {
      refuse: `More than one ${kind} matches. Which one do you mean?`,
      suggestions: list.slice(0, 4).map((x) => `${verb} ${toText(x)}`),
    }
  }
  return { one: list[0] }
}

export const ACTIONS = [
  {
    id: 'remove-shop',
    module: 'shops',
    level: 'edit',
    match: (q) => q.match(/^(?:remove|delete|deactivate) (?:the )?(?:shop|store|branch) (.+)$/),
    plan(m, { companyIds }) {
      const r = pick('shop', findShops(m[1], companyIds), 'Remove shop', (s) => s.shopName)
      if (!r.one) return r
      const shop = r.one
      const onList = listAttendanceRoster(null).filter((e) => companyIds.includes(e.companyId) && shopListOf(e).includes(shop.shopId))
      if (onList.length) {
        return { refuse: `${shop.shopName} is on ${onList.length} employee${onList.length === 1 ? "'s" : "s'"} shop list (${onList.slice(0, 3).map((e) => e.fullName).join(', ')}). Move them to another shop first, then ask me again.` }
      }
      return {
        proposal: {
          title: 'Remove shop',
          target: shopLabel(shop),
          changes: [{ label: 'Status', from: 'Active', to: 'Removed' }],
          note: 'It leaves the directory, registration and check-in. Past attendance, visits and verifications at this shop are kept.',
          danger: true,
          confirmLabel: 'Remove shop',
          run: () => removeShop(shop.shopId),
          done: `${shop.shopName} was removed from the shop directory.`,
          nav: 'sales-monitoring',
        },
      }
    },
  },
  {
    id: 'set-geofence',
    module: 'shops',
    level: 'edit',
    match: (q) => q.match(/^(?:set|change|update) (?:the )?(?:geofence|radius|geofence radius) (?:of|for) (?:the )?(?:shop )?(.+?) to (\d{1,4}) ?(?:m|metres|meters)?$/),
    plan(m, { companyIds }) {
      const radius = Number(m[2])
      if (radius < 25 || radius > 2000) return { refuse: 'The geofence radius must be between 25 and 2000 metres.' }
      const r = pick('shop', findShops(m[1], companyIds), 'Set the geofence of', (s) => `${s.shopName} to ${radius} m`)
      if (!r.one) return r
      const shop = r.one
      const from = shop.geofenceRadius ?? 150
      if (from === radius) return { refuse: `${shop.shopName} already has a ${radius} m geofence. Nothing to change.` }
      return {
        proposal: {
          title: 'Change geofence radius',
          target: shopLabel(shop),
          changes: [{ label: 'Geofence radius', from: `${from} m`, to: `${radius} m` }],
          note: 'Check-ins and visits at this shop pass only inside the new ring.',
          confirmLabel: 'Change radius',
          run: () => setShopLocation(shop.shopId, { geofenceRadius: radius }),
          done: `The geofence of ${shop.shopName} is now ${radius} m.`,
          nav: 'sales-monitoring',
        },
      }
    },
  },
  {
    id: 'assign-shop',
    module: 'employees',
    level: 'edit',
    match: (q) => q.match(/^(?:assign|add|move) (.+?) to (?:the )?(?:shop )?(.+)$/),
    plan(m, { companyIds }) {
      const e = pick('employee', findEmployee(m[1], companyIds), 'Assign', (x) => `${x.employeeId} to ${m[2]}`)
      if (!e.one) return e
      const emp = e.one
      const s = pick('shop', findShops(m[2], companyIds.filter((id) => id === emp.companyId)), `Assign ${emp.employeeId} to`, (x) => x.shopName)
      if (!s.one) return s
      const shop = s.one
      const current = shopListOf(emp)
      if (current.includes(shop.shopId)) return { refuse: `${emp.fullName} already has ${shop.shopName} on their shop list.` }
      if (current.length >= 7) return { refuse: `${emp.fullName} already has the maximum of 7 shops. Remove one first.` }
      return {
        proposal: {
          title: 'Add a shop to an employee’s list',
          target: `${emp.fullName} (${emp.employeeId})`,
          changes: [{ label: 'Shop list', from: `${current.length} shop${current.length === 1 ? '' : 's'}`, to: `${current.length + 1} — adds ${shop.shopName}` }],
          note: 'Their other shops stay on the list.',
          confirmLabel: 'Add shop',
          run: () => assignEmployeesToShop(shop.shopId, { staffIds: [emp.employeeId], mode: 'append' }),
          done: `${shop.shopName} was added to ${emp.fullName}’s shop list.`,
          nav: 'sales-monitoring',
        },
      }
    },
  },
]

/** Instructions the assistant can carry out, as examples for the user. */
export const ACTION_EXAMPLES = [
  'Remove shop China Mall Kasoa',
  'Set the geofence of Melcom Spintex to 200 m',
  'Assign RTL-0042 to China Mall Spintex',
]

/**
 * Turn an instruction into a proposal (never a change).
 * @returns {null | { text: string, proposal?: object, suggestions?: string[] }}
 *   null when the text is not an instruction (answer it as a question instead).
 */
export function planInstruction(text, { user, companyIds }) {
  if (!isInstruction(text)) return null
  const q = stripPoliteness(norm(text))
  for (const action of ACTIONS) {
    const m = action.match(q)
    if (!m) continue
    if (!can(user, action.module, action.level)) {
      return { text: 'Your role doesn’t allow this change, so I won’t make it. Ask an administrator if you need it.' }
    }
    const r = action.plan(m, { companyIds })
    if (r.proposal) {
      return {
        text: 'Here is the change. Nothing happens until you confirm.',
        proposal: { ...r.proposal, actionId: action.id },
      }
    }
    return { text: r.refuse, suggestions: r.suggestions ?? [] }
  }
  return {
    text: 'I can’t make that change from here yet. These are the changes I can make when you ask:',
    suggestions: ACTION_EXAMPLES,
  }
}

/** Run a confirmed proposal through the page's own service. */
export async function runProposal(proposal) {
  try {
    const result = await proposal.run()
    if (result?.errors || result?.error) {
      return { ok: false, message: result.errors?.form || result.error || Object.values(result.errors ?? {})[0] || 'The change was refused.' }
    }
    return { ok: true, message: proposal.done }
  } catch {
    return { ok: false, message: 'The server could not be reached. Nothing was changed.' }
  }
}
