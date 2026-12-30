import { beforeEach, describe, expect, it, vi } from 'vitest'

const shops = [
  { shopId: 'SHP-1', companyId: 'retail', shopName: 'Melcom Spintex', addressLine: 'Spintex Road, Accra', geofenceRadius: 150, status: 'active' },
  { shopId: 'SHP-2', companyId: 'retail', shopName: 'China Mall Kasoa', addressLine: 'Kasoa', geofenceRadius: 250, status: 'active' },
  { shopId: 'SHP-3', companyId: 'retail', shopName: 'China Mall Spintex', addressLine: 'Accra', geofenceRadius: 250, status: 'active' },
  { shopId: 'SHP-9', companyId: 'operations', shopName: 'Operations Depot', addressLine: 'Tema', geofenceRadius: 150, status: 'active' },
]
const roster = [
  { employeeId: 'RTL-0042', companyId: 'retail', fullName: 'Ama Owusu', assignedShopId: 'SHP-1' },
  { employeeId: 'RTL-0043', companyId: 'retail', fullName: 'Kofi Adjei', assignedShopId: null },
]
const lists = { 'RTL-0042': ['SHP-1'] }
const removeShop = vi.fn(async () => ({ ok: true }))
const setShopLocation = vi.fn(async () => ({ ok: true }))
const assignEmployeesToShop = vi.fn(async () => ({ ok: true }))
let allowed = true

vi.mock('../src/services/permissionsService', () => ({ can: () => allowed }))
vi.mock('../src/services/shopsService', () => ({ listAllShops: () => shops, removeShop: (...a) => removeShop(...a), setShopLocation: (...a) => setShopLocation(...a), assignEmployeesToShop: (...a) => assignEmployeesToShop(...a) }))
vi.mock('../src/services/attendanceRecordsService', () => ({ listAttendanceRoster: () => roster }))
vi.mock('../src/services/visitListService', () => ({ getVisitList: (id) => lists[id] ?? [] }))

const { isInstruction, planInstruction, runProposal } = await import('../src/services/assistantActions')
const user = { name: 'Akua Mensah' }
const ctx = { user, companyIds: ['retail'] }

beforeEach(() => { allowed = true; vi.clearAllMocks() })

describe('the assistant changes things only when instructed', () => {
  it('treats questions as questions, never as instructions', () => {
    for (const q of ['How do I remove a shop?', 'Who is late today?', 'Can I remove shop Melcom Spintex?', 'What is the geofence of Melcom Spintex', 'remove shop melcom spintex?']) {
      expect(isInstruction(q)).toBe(false)
      expect(planInstruction(q, ctx)).toBeNull()
    }
  })

  it('accepts direct and polite instructions', () => {
    for (const q of ['Remove shop China Mall Kasoa', 'please set the geofence of Melcom Spintex to 200 m', 'Can you assign RTL-0043 to China Mall Kasoa', 'Could you delete the shop China Mall Kasoa.']) {
      expect(isInstruction(q)).toBe(true)
    }
  })

  it('proposes a change with before → after and never runs it by itself', () => {
    const r = planInstruction('Set the geofence of Melcom Spintex to 200 m', ctx)
    expect(r.text).toMatch(/Nothing happens until you confirm/)
    expect(r.proposal).toMatchObject({ title: 'Change geofence radius', target: 'Melcom Spintex — Spintex Road, Accra', changes: [{ label: 'Geofence radius', from: '150 m', to: '200 m' }] })
    expect(setShopLocation).not.toHaveBeenCalled()
  })

  it('runs only on confirm, through the page’s own service', async () => {
    const { proposal } = planInstruction('Set the geofence of Melcom Spintex to 200 m', ctx)
    expect(await runProposal(proposal)).toEqual({ ok: true, message: 'The geofence of Melcom Spintex is now 200 m.' })
    expect(setShopLocation).toHaveBeenCalledWith('SHP-1', { geofenceRadius: 200 })
  })

  it('asks which one when several records match, instead of guessing', () => {
    const r = planInstruction('Remove shop China Mall', ctx)
    expect(r.proposal).toBeUndefined()
    expect(r.text).toMatch(/More than one shop matches/)
    expect(r.suggestions).toEqual(['Remove shop China Mall Kasoa', 'Remove shop China Mall Spintex'])
  })

  it('refuses without the permission, outside the user’s companies, and for shops still on a list', () => {
    allowed = false
    expect(planInstruction('Remove shop China Mall Kasoa', ctx).text).toMatch(/role doesn’t allow/)
    allowed = true
    expect(planInstruction('Remove shop Operations Depot', ctx).text).toMatch(/couldn’t find that shop/)
    expect(planInstruction('Remove shop Melcom Spintex', ctx).text).toMatch(/Ama Owusu/)
    expect(removeShop).not.toHaveBeenCalled()
  })

  it('marks removing a shop as dangerous and keeps history', () => {
    const { proposal } = planInstruction('Remove shop China Mall Kasoa', ctx)
    expect(proposal.danger).toBe(true)
    expect(proposal.note).toMatch(/kept/)
  })

  it('adds a shop to an employee’s list without removing the others', async () => {
    const { proposal } = planInstruction('Assign Kofi Adjei to China Mall Kasoa', ctx)
    expect(proposal.changes[0]).toMatchObject({ from: '0 shops', to: '1 — adds China Mall Kasoa' })
    await runProposal(proposal)
    expect(assignEmployeesToShop).toHaveBeenCalledWith('SHP-2', { staffIds: ['RTL-0043'], mode: 'append' })
    expect(planInstruction('Assign RTL-0042 to Melcom Spintex', ctx).text).toMatch(/already has Melcom Spintex/)
  })

  it('reports the server’s refusal and checks limits before proposing', async () => {
    removeShop.mockResolvedValueOnce({ errors: { form: 'This shop is on 1 employee’s shop list.' } })
    const { proposal } = planInstruction('Remove shop China Mall Kasoa', ctx)
    expect(await runProposal(proposal)).toEqual({ ok: false, message: 'This shop is on 1 employee’s shop list.' })
    expect(planInstruction('Set the geofence of Melcom Spintex to 5 m', ctx).text).toMatch(/between 25 and 2000/)
    expect(planInstruction('Change the price of bread to 5', ctx).suggestions.length).toBe(3)
  })
})
