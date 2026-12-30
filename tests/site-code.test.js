import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CODE_STEP_SECONDS,
  checkSiteCode,
  checkSitePass,
  makeSiteCode,
  makeSitePass,
  newDisplayId,
  parseSiteCode,
  passDisplayId,
  randomToken,
  SHARED_DISPLAY_COMPANIES_LABEL,
  SHARED_DISPLAY_COMPANY_IDS,
  siteCodeUrl,
} from '../supabase/functions/_shared/rules/siteCode.js'
import { attendanceGate, SCAN_WORKPLACE_CODE } from '../supabase/functions/_shared/rules/checkin.js'

const cacheRows = new Map()
const submitMock = vi.fn()
const apiMock = vi.fn()
const refreshMock = vi.fn()

vi.mock('../src/services/backend/client', () => ({
  api: (...args) => apiMock(...args),
  submit: (...args) => submitMock(...args),
  ApiFailure: class ApiFailure extends Error {},
  supabase: {},
}))

vi.mock('../src/services/backend/cache', () => ({
  rows: (table) => cacheRows.get(table) ?? [],
  refresh: (...args) => refreshMock(...args),
  cacheVersion: () => 1,
  useCacheVersion: () => 1,
  uses24HourClock: () => false,
}))

vi.mock('../src/services/settingsService', () => ({
  getSettings: () => ({
    workplaceCodeRequired: {
      'retail': true,
      'operations': false,
    },
  }),
}))

function makeStorage() {
  const store = new Map()
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  }
}

const localStore = makeStorage()
const sessionStore = makeStorage()

beforeEach(() => {
  cacheRows.clear()
  localStore.clear()
  sessionStore.clear()
  submitMock.mockReset()
  apiMock.mockReset()
  refreshMock.mockReset()
  vi.stubGlobal('window', {
    location: { origin: 'https://workrecords.online', pathname: '/display', search: '' },
    localStorage: localStore,
    sessionStorage: sessionStore,
    history: { replaceState: vi.fn() },
  })
  vi.stubGlobal('localStorage', localStore)
  vi.stubGlobal('sessionStorage', sessionStore)
})

const id = newDisplayId()
const secret = randomToken()
const NOW = Date.parse('2026-11-11T08:00:00Z')
const step = CODE_STEP_SECONDS * 1000

describe('workplace QR codes', () => {
  it('are accepted while fresh', async () => {
    const code = await makeSiteCode(id, secret, NOW)
    expect(parseSiteCode(code)?.displayId).toBe(id)
    expect(await checkSiteCode(code, secret, NOW)).toBe('valid')
    expect(await checkSiteCode(code, secret, NOW + 2 * step)).toBe('valid')
  })

  it('run out after about a minute', async () => {
    const code = await makeSiteCode(id, secret, NOW)
    expect(await checkSiteCode(code, secret, NOW + 3 * step)).toBe('expired')
    expect(await checkSiteCode(code, secret, NOW - 2 * step)).toBe('expired')
  })

  it('cannot be made without the display secret or altered', async () => {
    const forged = await makeSiteCode(id, randomToken(), NOW)
    expect(await checkSiteCode(forged, secret, NOW)).toBe('invalid')
    const code = await makeSiteCode(id, secret, NOW)
    const [d, s, sig] = code.split('.')
    expect(await checkSiteCode(`${d}.${Number(s) + 1}.${sig}`, secret, NOW)).toBe('invalid')
    expect(await checkSiteCode('dsp-1.2.3', secret, NOW)).toBe('invalid')
    expect(await checkSiteCode(undefined, secret, NOW)).toBe('invalid')
  })

  it('open the check-in page', async () => {
    const code = await makeSiteCode(id, secret, NOW)
    expect(siteCodeUrl('https://app.example', code)).toBe(`https://app.example/attendance?site=${encodeURIComponent(code)}`)
  })
})

describe('site passes', () => {
  it('last ten minutes', async () => {
    const { pass } = await makeSitePass(id, secret, NOW)
    expect(passDisplayId(pass)).toBe(id)
    expect(await checkSitePass(pass, secret, NOW + 9 * 60000)).toBe(true)
    expect(await checkSitePass(pass, secret, NOW + 11 * 60000)).toBe(false)
  })

  it('cannot be made from a QR code or another secret', async () => {
    const code = await makeSiteCode(id, secret, NOW)
    expect(await checkSitePass(code, secret, NOW)).toBe(false)
    const { pass } = await makeSitePass(id, randomToken(), NOW)
    expect(await checkSitePass(pass, secret, NOW)).toBe(false)
  })
})

describe('universal cross-company workplace QR check-in and check-out', () => {
  const morning = new Date('2026-11-10T08:30:00Z')
  const evening = new Date('2026-11-10T17:30:00Z')
  const bflSite = { displayId: id, companyId: 'retail', name: 'Tema warehouse' }
  const daaSite = { displayId: newDisplayId(), companyId: 'operations', name: 'Accra head office' }

  it('needs a scan only where the employee company requires it, and accepts any active display', () => {
    const gate = (extra) =>
      attendanceGate({ fullName: 'Ama Mensah', status: 'ACTIVE', eventTypes: [], now: morning, companyId: 'operations', ...extra })
    expect(gate({ siteRequired: true }).blockedReason).toBe(SCAN_WORKPLACE_CODE)
    expect(gate({ siteRequired: true, site: daaSite }).blockedReason).toBeNull()
    expect(gate({ siteRequired: true, site: bflSite }).blockedReason).toBeNull()
    expect(gate({ siteRequired: false }).blockedReason).toBeNull()
  })

  it('allows a Operations employee to check in and check out using a Retail display pass', () => {
    const checkIn = attendanceGate({
      fullName: 'Ama Mensah',
      status: 'ACTIVE',
      eventTypes: [],
      now: morning,
      companyId: 'operations',
      siteRequired: true,
      site: bflSite,
    })
    expect(checkIn).toEqual({ nextAction: 'check-in', windowStatus: 'on-time', blockedReason: null })

    const checkOut = attendanceGate({
      fullName: 'Ama Mensah',
      status: 'ACTIVE',
      eventTypes: ['check-in'],
      now: evening,
      companyId: 'operations',
      siteRequired: true,
      site: bflSite,
    })
    expect(checkOut).toEqual({ nextAction: 'check-out', windowStatus: 'on-time', blockedReason: null })
  })

  it('allows a Retail employee to check in and check out using a Operations display pass', () => {
    const checkIn = attendanceGate({
      fullName: 'Kofi Boateng',
      status: 'ACTIVE',
      eventTypes: [],
      now: morning,
      companyId: 'retail',
      siteRequired: true,
      site: daaSite,
    })
    expect(checkIn).toEqual({ nextAction: 'check-in', windowStatus: 'on-time', blockedReason: null })

    const checkOut = attendanceGate({
      fullName: 'Kofi Boateng',
      status: 'ACTIVE',
      eventTypes: ['check-in'],
      now: evening,
      companyId: 'retail',
      siteRequired: true,
      site: daaSite,
    })
    expect(checkOut).toEqual({ nextAction: 'check-out', windowStatus: 'on-time', blockedReason: null })
  })
})

describe('shared workplaceDisplayService, WorkplaceDisplay screen & HR Settings UI', () => {
  it('listDisplays() returns shared displays across both companies sorted active-first then by name', async () => {
    const { listDisplays } = await import('../src/services/workplaceDisplayService.js')
    cacheRows.set('workplace_displays', [
      { id: 'dsp-0000000000000001', company_id: 'retail', name: 'Zongo Depot', status: 'active', paired_at: '2026-11-12T08:00:00Z', created_at: '2026-11-12T07:00:00Z', created_by: 'HR' },
      { id: 'dsp-0000000000000002', company_id: 'operations', name: 'Old Gate', status: 'revoked', paired_at: null, created_at: '2026-11-11T07:00:00Z', created_by: 'HR' },
      { id: 'dsp-0000000000000003', company_id: 'operations', name: 'Accra Main Reception', status: 'active', paired_at: '2026-11-12T09:00:00Z', created_at: '2026-11-12T08:30:00Z', created_by: 'HR' },
    ])

    const all = listDisplays()
    expect(all.map((d) => d.name)).toEqual(['Accra Main Reception', 'Zongo Depot', 'Old Gate'])
    expect(all.map((d) => d.companyId)).toEqual(['operations', 'retail', 'operations'])

    // Optional legacy companyId argument is ignored so callers always see all shared displays.
    expect(listDisplays('retail').map((d) => d.id)).toEqual(all.map((d) => d.id))
    expect(listDisplays('operations').map((d) => d.id)).toEqual(all.map((d) => d.id))
  })

  it('WorkplaceDisplay.jsx renders "Retail · Operations" even for previously paired single-company localStorage displays', async () => {
    const { thisDisplay } = await import('../src/services/workplaceDisplayService.js')
    const { default: WorkplaceDisplay } = await import('../src/pages/WorkplaceDisplay.jsx')

    for (const legacyLabel of ['Retail', 'Operations']) {
      localStore.setItem(
        'workforce:display',
        JSON.stringify({
          displayId: id,
          name: 'Tema warehouse entrance',
          companyId: 'retail',
          companyName: legacyLabel,
          secret,
        }),
      )

      expect(thisDisplay()?.companyName).toBe('Retail · Operations')
      const html = renderToStaticMarkup(createElement(WorkplaceDisplay))
      expect(html).toContain('<span class="wd-company">Retail · Operations</span>')
      expect(html).toContain('Tema warehouse entrance')
    }
  })

  it('WorkplaceDisplaysSection.jsx renders per-company QR toggles and unified "Shared workplace displays" list', async () => {
    const { default: WorkplaceDisplaysSection } = await import('../src/components/settings/WorkplaceDisplaysSection.jsx')
    cacheRows.set('workplace_displays', [
      { id: 'dsp-0000000000000001', company_id: 'retail', name: 'Tema Warehouse Tablet', status: 'active', paired_at: '2026-11-12T08:00:00Z', created_at: '2026-11-12T07:00:00Z', created_by: 'HR' },
      { id: 'dsp-0000000000000002', company_id: 'operations', name: 'Spintex Office Tablet', status: 'active', paired_at: null, created_at: '2026-11-12T09:00:00Z', created_by: 'HR' },
    ])

    const dualHrUser = {
      id: 'hr-1',
      name: 'Grace Osei',
      status: 'active',
      companyIds: ['retail', 'operations'],
      grants: { settings: ['view', 'edit', 'manage'] },
    }
    const html = renderToStaticMarkup(createElement(WorkplaceDisplaysSection, { user: dualHrUser, defaultCompanyId: 'retail' }))
    expect(html).toContain('Shared workplace displays')
    expect(html).not.toContain('Displays for ')
    expect(html).toContain('Require the workplace QR code — Retail')
    expect(html).toContain('Require the workplace QR code — Operations')
    expect(html).toContain('Tema Warehouse Tablet')
    expect(html).toContain('Spintex Office Tablet')
  })
})

describe('backend routes & RLS migration invariants for universal workplace displays', () => {
  const hrSrc = readFileSync(resolve(process.cwd(), 'supabase/functions/api/hr.ts'), 'utf8')
  const sitesSrc = readFileSync(resolve(process.cwd(), 'supabase/functions/api/sites.ts'), 'utf8')
  const publicSrc = readFileSync(resolve(process.cwd(), 'supabase/functions/api/public.ts'), 'utf8')
  const migrationSql = readFileSync(
    resolve(process.cwd(), 'supabase/migrations/20261115173000_universal_workplace_displays.sql'),
    'utf8',
  )

  it('exports shared display constants and returns universal companyName on claim & activeDisplay', () => {
    expect(SHARED_DISPLAY_COMPANIES_LABEL).toBe('Retail · Operations')
    expect(SHARED_DISPLAY_COMPANY_IDS).toEqual(['retail', 'operations'])
    expect(sitesSrc).toContain('companyName: SHARED_DISPLAY_COMPANIES_LABEL')
    expect(publicSrc).toContain('companyName: ready?.companyName ?? SHARED_DISPLAY_COMPANIES_LABEL')
    expect(publicSrc).toContain('companyIds: [...SHARED_DISPLAY_COMPANY_IDS]')
  })

  it('allows shared display management and cross-company require_workplace_code in hr.ts', () => {
    const displaysBlock = hrSrc.slice(
      hrSrc.indexOf('Workplace QR displays'),
      hrSrc.indexOf("hrRoutes.put('/settings/company/:companyId'"),
    )
    expect(displaysBlock).toContain('assertAnyCompany(c)')
    expect(displaysBlock).not.toContain('assertCompany(c, display.company_id)')
    expect(displaysBlock).toContain("db.from('workplace_displays').select('name').eq('status', 'active')")
    expect(displaysBlock).toContain(
      "db.from('workplace_displays').select('id, display_secrets(display_id)').eq('status', 'active')",
    )
    expect(displaysBlock).not.toContain(".select('id, display_secrets(display_id)').eq('company_id', companyId)")
    expect(displaysBlock).toContain('companyIds: [...SHARED_DISPLAY_COMPANY_IDS]')
  })

  it('defines an idempotent hr_read RLS policy on public.workplace_displays for any authorised HR user', () => {
    expect(migrationSql).toContain('drop policy if exists hr_read on public.workplace_displays;')
    expect(migrationSql).toContain('create policy hr_read on public.workplace_displays for select to authenticated')
    expect(migrationSql).toContain('(select app_private.hr_has_all_companies())')
    expect(migrationSql).toContain('or cardinality((select app_private.hr_company_ids())) > 0')
  })
})
