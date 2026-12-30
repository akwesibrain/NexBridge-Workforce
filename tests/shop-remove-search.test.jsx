import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const submitMock = vi.fn()
const refreshMock = vi.fn(async () => {})

vi.mock('../src/services/backend/client', () => ({
  api: vi.fn(),
  submit: (...args) => submitMock(...args),
  ApiFailure: class extends Error {},
  supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
}))
vi.mock('../src/services/backend/cache', () => ({
  rows: () => [],
  refresh: (...args) => refreshMock(...args),
  cacheVersion: () => 1,
  useCacheVersion: () => 1,
  uses24HourClock: () => false,
  photoUrl: (p) => p ?? null,
}))

const { removeShop, shopMatches } = await import('../src/services/shopsService')
const { default: ShopsPanel, RemoveShopModal } = await import('../src/components/sales-monitoring/ShopsPanel')

const shop = (id, name, town, area = '', address = '') => ({
  shopId: id, companyId: 'retail', shopName: name, town, area, address, addressLine: [area, town].filter(Boolean).join(', '),
  latitude: 5.6, longitude: -0.1, geofenceRadius: 150, status: 'active',
})
const SHOPS = [
  shop('SHP-1', 'China Mall', 'Ashaiman', 'Main Station'),
  shop('SHP-2', 'Melcom Spintex', 'Accra', 'Spintex Road', '35 Spintex Road'),
  shop('SHP-3', 'Shoprite Accra Mall', 'Accra', 'Tetteh Quarshie'),
]

beforeEach(() => { submitMock.mockReset(); refreshMock.mockClear() })

describe('shop search', () => {
  it('matches name, town, area, address and ID, case-insensitively, every word', () => {
    expect(SHOPS.filter((s) => shopMatches(s, 'accra')).map((s) => s.shopId)).toEqual(['SHP-2', 'SHP-3'])
    expect(SHOPS.filter((s) => shopMatches(s, 'MELCOM spintex')).map((s) => s.shopId)).toEqual(['SHP-2'])
    expect(SHOPS.filter((s) => shopMatches(s, '35 spintex')).map((s) => s.shopId)).toEqual(['SHP-2'])
    expect(SHOPS.filter((s) => shopMatches(s, 'shp-1')).map((s) => s.shopId)).toEqual(['SHP-1'])
    expect(SHOPS.filter((s) => shopMatches(s, '  ')).length).toBe(3)
    expect(SHOPS.filter((s) => shopMatches(s, 'kumasi')).length).toBe(0)
  })

  it('puts a search bar at the top of the assigned shops with a shop count', () => {
    const html = renderToStaticMarkup(createElement(ShopsPanel, { shops: SHOPS, reps: [], companyId: 'retail', onViewShop: () => {} }))
    expect(html.indexOf('aria-label="Search shops"')).toBeLessThan(html.indexOf('sm-shop-grid'))
    expect(html).toContain('3 shops')
    expect(html.match(/Remove shop/g)?.length).toBe(3)
  })

  it('hides Remove shop when HR may not change shops', () => {
    const html = renderToStaticMarkup(createElement(ShopsPanel, { shops: SHOPS, reps: [], companyId: 'retail', onViewShop: () => {}, canAssign: false }))
    expect(html).not.toContain('Remove shop')
    expect(html).toContain('aria-label="Search shops"')
  })
})

describe('removing a shop', () => {
  it('calls DELETE /hr/shops/:shopId and refreshes shops and the audit log', async () => {
    submitMock.mockResolvedValue({ ok: true })
    expect(await removeShop('SHP 1')).toEqual({ ok: true })
    expect(submitMock).toHaveBeenCalledWith('/hr/shops/SHP%201', { method: 'DELETE' })
    expect(refreshMock).toHaveBeenCalledWith('shops', 'audit_events')
  })

  it('passes the server refusal back and does not refresh', async () => {
    submitMock.mockResolvedValue({ errors: { form: 'This shop is on 1 employee\'s shop list' } })
    expect((await removeShop('SHP-1')).errors.form).toMatch(/shop list/)
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('explains that history is kept, and blocks removal while staff have the shop', () => {
    const free = renderToStaticMarkup(createElement(RemoveShopModal, { shop: SHOPS[0], assigned: [], onClose: () => {} }))
    expect(free).toContain('Past attendance, visits and verifications')
    expect(free).toContain('btn-danger')
    const blocked = renderToStaticMarkup(createElement(RemoveShopModal, { shop: SHOPS[0], assigned: [{ employeeId: 'RTL-1', fullName: 'Ama Owusu' }], onClose: () => {} }))
    expect(blocked).toContain('Ama Owusu')
    expect(blocked).not.toContain('btn-danger')
  })

  it('the server marks the shop inactive, refuses while it is on a shop list, and audits it', () => {
    const src = readFileSync('supabase/functions/api/hr.ts', 'utf8')
    const route = src.slice(src.indexOf("hrRoutes.delete('/shops/:shopId'"), src.indexOf("hrRoutes.post('/shops',"))
    expect(route).toContain("assertCompany(c, row.company_id")
    expect(route).toContain("from('employee_shops')")
    expect(route).toContain("row: { status: 'inactive' }")
    expect(route).toContain("action: 'Shop removed'")
    expect(route).not.toMatch(/op: 'delete'/)
  })
})
