import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  makeSiteCode,
  newDisplayId,
  parseSiteCode,
  randomToken,
} from '../supabase/functions/_shared/rules/siteCode.js'

const cacheRows = new Map()
const submitMock = vi.fn()
const apiMock = vi.fn()
const refreshMock = vi.fn(async () => {})

vi.mock('../src/services/backend/client', () => {
  class ApiFailure extends Error {
    constructor(message, status, data = {}) {
      super(message)
      this.status = status
      this.data = data
    }
  }
  return {
    api: (...args) => apiMock(...args),
    submit: (...args) => submitMock(...args),
    ApiFailure,
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: null } }),
      },
    },
  }
})

vi.mock('../src/services/backend/cache', () => ({
  rows: (table) => cacheRows.get(table) ?? [],
  refresh: (...args) => refreshMock(...args),
  cacheVersion: () => 1,
  useCacheVersion: () => 1,
  uses24HourClock: () => false,
  photoUrl: (p) => p ?? null,
}))

function createMemoryStorage() {
  const store = new Map()
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  }
}

const localStore = createMemoryStorage()
const sessionStore = createMemoryStorage()

function setupBrowserGlobals({ pathname = '/', search = '' } = {}) {
  const win = {
    location: {
      origin: 'https://workrecords.online',
      pathname,
      search,
      href: `https://workrecords.online${pathname}${search}`,
      reload: vi.fn(),
    },
    navigator: {
      standalone: false,
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      platform: 'Linux armv81',
      maxTouchPoints: 5,
      clipboard: { writeText: vi.fn(async () => {}) },
    },
    localStorage: localStore,
    sessionStorage: sessionStore,
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    history: {
      length: 2,
      pushState: vi.fn(),
      replaceState: vi.fn(),
      back: vi.fn(),
    },
    open: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
    scrollTo: vi.fn(),
  }
  vi.stubGlobal('window', win)
  vi.stubGlobal('localStorage', localStore)
  vi.stubGlobal('sessionStorage', sessionStore)
  vi.stubGlobal('navigator', win.navigator)
  return win
}

const dualHrAdmin = {
  id: 'hr-admin-1',
  name: 'Grace Osei',
  status: 'active',
  companyIds: ['retail', 'operations'],
  grants: {
    settings: ['view', 'edit', 'manage'],
    shops: ['view', 'edit'],
    notifications: ['view', 'edit'],
    'sales-monitoring': ['view', 'edit'],
  },
}

beforeEach(() => {
  cacheRows.clear()
  localStore.clear()
  sessionStore.clear()
  apiMock.mockReset()
  submitMock.mockReset()
  refreshMock.mockClear()
  setupBrowserGlobals()
})

describe('1. workplaceDisplayService, settingsService & verificationService contracts', () => {
  it('maps expiresAt in listDisplays(), detects expired displays, and reads displayQrSettings() with safe defaults', async () => {
    const {
      displayQrSettings,
      isDisplayExpired,
      listDisplays,
    } = await import('../src/services/workplaceDisplayService.js')

    expect(displayQrSettings()).toEqual({ codeStepSeconds: 30, passMinutes: 10 })

    cacheRows.set('settings_general', [
      { key: 'display_qr', value: { codeStepSeconds: 120, passMinutes: 15 } },
    ])
    expect(displayQrSettings()).toEqual({ codeStepSeconds: 120, passMinutes: 15 })

    const nowMs = Date.parse('2026-11-15T12:00:00Z')
    cacheRows.set('workplace_displays', [
      {
        id: 'dsp-0000000000000001',
        company_id: 'retail',
        name: 'Tema Entrance',
        status: 'active',
        paired_at: '2026-11-10T08:00:00Z',
        expires_at: '2026-11-15T10:00:00Z',
        created_at: '2026-11-10T07:55:00Z',
        created_by: 'Grace Osei',
      },
      {
        id: 'dsp-0000000000000002',
        company_id: 'operations',
        name: 'Spintex Reception',
        status: 'active',
        paired_at: '2026-11-10T08:00:00Z',
        expires_at: '2026-11-20T18:00:00Z',
        created_at: '2026-11-10T07:55:00Z',
        created_by: 'Grace Osei',
      },
    ])

    const displays = listDisplays()
    const tema = displays.find((d) => d.id === 'dsp-0000000000000001')
    const spintex = displays.find((d) => d.id === 'dsp-0000000000000002')
    expect(tema.expiresAt).toBe('2026-11-15T10:00:00Z')
    expect(spintex.expiresAt).toBe('2026-11-20T18:00:00Z')
    expect(isDisplayExpired(tema, nowMs)).toBe(true)
    expect(isDisplayExpired(spintex, nowMs)).toBe(false)
    expect(isDisplayExpired({ expiresAt: null }, nowMs)).toBe(false)
  })

  it('calls HR display endpoints for addDisplay(expiresAt), updateDisplayExpiry, saveDisplayQrSettings, and activateDisplayHere', async () => {
    const {
      activateDisplayHere,
      addDisplay,
      saveDisplayQrSettings,
      thisDisplay,
      updateDisplayExpiry,
    } = await import('../src/services/workplaceDisplayService.js')

    submitMock.mockResolvedValueOnce({
      id: 'dsp-1111222233334444',
      setupToken: 'tok-setup',
      expiresAt: '2026-11-15T14:00:00Z',
      displayExpiresAt: '2026-11-22T23:59:59Z',
    })
    await addDisplay('retail', 'Accra Warehouse', '2026-11-22T23:59:59Z')
    expect(submitMock).toHaveBeenCalledWith('/hr/displays', {
      method: 'POST',
      body: {
        companyId: 'retail',
        name: 'Accra Warehouse',
        expiresAt: '2026-11-22T23:59:59Z',
      },
    })

    submitMock.mockResolvedValueOnce({
      ok: true,
      id: 'dsp-1111222233334444',
      expiresAt: '2026-11-30T23:59:59Z',
    })
    await updateDisplayExpiry('dsp-1111222233334444', '2026-11-30T23:59:59Z')
    expect(submitMock).toHaveBeenCalledWith('/hr/displays/dsp-1111222233334444', {
      method: 'PATCH',
      body: { expiresAt: '2026-11-30T23:59:59Z' },
    })

    submitMock.mockResolvedValueOnce({
      ok: true,
      displayQr: { codeStepSeconds: 300, passMinutes: 20 },
    })
    await saveDisplayQrSettings({ codeStepSeconds: 300, passMinutes: 20 })
    expect(submitMock).toHaveBeenCalledWith('/hr/displays/qr-settings', {
      method: 'PUT',
      body: { codeStepSeconds: 300, passMinutes: 20 },
    })
    expect(refreshMock).toHaveBeenCalledWith('settings_general', 'audit_events')

    submitMock.mockResolvedValueOnce({
      displayId: 'dsp-1111222233334444',
      name: 'Accra Warehouse',
      companyId: 'retail',
      companyName: 'Retail · Operations',
      secret: 'sec-live-123',
      expiresAt: '2026-11-30T23:59:59Z',
      codeStepSeconds: 300,
      passMinutes: 20,
    })
    const activated = await activateDisplayHere('dsp-1111222233334444')
    expect(submitMock).toHaveBeenCalledWith('/hr/displays/dsp-1111222233334444/claim-here', {
      method: 'POST',
      body: {},
    })
    expect(activated.secret).toBe('sec-live-123')
    expect(thisDisplay()).toMatchObject({
      displayId: 'dsp-1111222233334444',
      name: 'Accra Warehouse',
      companyName: 'Retail · Operations',
      secret: 'sec-live-123',
      codeStepSeconds: 300,
      passMinutes: 20,
    })
  })

  it('polls fetchDisplayState() and falls back to /public/time on 404, and extracts ?site= URLs in passFromCode()', async () => {
    const { ApiFailure } = await import('../src/services/backend/client.js')
    const {
      buildDynamicSiteCode,
      extractSiteCode,
      fetchDisplayState,
      passFromCode,
    } = await import('../src/services/workplaceDisplayService.js')

    apiMock.mockResolvedValueOnce({
      now: new Date().toISOString(),
      active: true,
      expired: false,
      expiresAt: '2026-12-01T00:00:00Z',
      codeStepSeconds: 120,
      passMinutes: 15,
      name: 'Tema Entrance',
    })
    const liveState = await fetchDisplayState('dsp-1111222233334444')
    expect(liveState.codeStepSeconds).toBe(120)
    expect(liveState.passMinutes).toBe(15)
    expect(liveState.expired).toBe(false)

    // 404 fallback before backend rollout
    apiMock.mockRejectedValueOnce(new ApiFailure('Not found', 404))
    apiMock.mockResolvedValueOnce({ now: new Date().toISOString() })
    const fallbackState = await fetchDisplayState('dsp-1111222233334444')
    expect(fallbackState.fallback).toBe(true)
    expect(fallbackState.codeStepSeconds).toBe(30)

    const id = newDisplayId()
    const secret = randomToken()
    const now = Date.parse('2026-11-15T09:00:10Z')
    const code30 = await buildDynamicSiteCode(id, secret, now, 30)
    expect(code30).toBe(await makeSiteCode(id, secret, now))

    const code120A = await buildDynamicSiteCode(id, secret, Date.parse('2026-11-15T09:00:05Z'), 120)
    const code120B = await buildDynamicSiteCode(id, secret, Date.parse('2026-11-15T09:01:45Z'), 120)
    const code120Next = await buildDynamicSiteCode(id, secret, Date.parse('2026-11-15T09:02:05Z'), 120)
    expect(code120A).toBe(code120B)
    expect(code120Next).not.toBe(code120A)
    expect(parseSiteCode(code120A)?.displayId).toBe(id)

    expect(extractSiteCode(`https://workrecords.online/attendance?site=${encodeURIComponent(code120A)}`)).toBe(code120A)
    expect(extractSiteCode(`/attendance?site=${encodeURIComponent(code120A)}`)).toBe(code120A)
    expect(extractSiteCode(code120A)).toBe(code120A)

    apiMock.mockResolvedValueOnce({
      pass: `${id}.1799999999.abcdefghijklmnop`,
      expiresAt: '2099-01-01T00:00:00Z',
      siteName: 'Tema Entrance',
      companyName: 'Retail · Operations',
    })
    await passFromCode(`https://workrecords.online/attendance?site=${encodeURIComponent(code120A)}`)
    expect(apiMock).toHaveBeenLastCalledWith('/attendance/site-pass', {
      method: 'POST',
      body: { code: code120A },
    })
  })

  it('sends live GPS ping via verificationService without spending token and reads configurable checksPerDay in monitoringSettings()', async () => {
    const { pingVerificationLocation, submitVerificationCheck } = await import('../src/services/verificationService.js')
    const { monitoringSettings } = await import('../src/services/settingsService.js')

    expect(monitoringSettings().checksPerDay).toBe(3)
    cacheRows.set('settings_general', [
      {
        key: 'monitoring',
        value: {
          checksPerDay: 5,
          defaultGeofenceRadius: 100,
          responseWindowMinutes: 15,
          repeatedExceptionThreshold: 3,
          faceRequired: true,
          gpsRequired: true,
          smsEnabled: true,
          locationProvider: 'nominatim',
        },
      },
    ])
    expect(monitoringSettings().checksPerDay).toBe(5)

    apiMock.mockResolvedValueOnce({ ok: true })
    await pingVerificationLocation('tok-verify-99', {
      latitude: 5.6037,
      longitude: -0.187,
      accuracy: 11,
      isMock: false,
    })
    expect(apiMock).toHaveBeenCalledWith('/verify/tok-verify-99/ping', {
      method: 'POST',
      body: { latitude: 5.6037, longitude: -0.187, accuracy: 11, isMock: false },
    })

    apiMock.mockResolvedValueOnce({ result: 'verified' })
    await submitVerificationCheck('tok-verify-99', {
      latitude: 5.6037,
      longitude: -0.187,
      accuracy: 9,
      isMock: false,
    })
    expect(apiMock).toHaveBeenCalledWith('/verify/tok-verify-99', {
      method: 'POST',
      body: { latitude: 5.6037, longitude: -0.187, accuracy: 9, isMock: false },
    })
  })
})

describe('2. WorkplaceDisplaysSection & WorkplaceDisplay UI', () => {
  it('renders QR code expiry rules, display expiration options, Expired/Working badges, and 1-click live QR + pairing actions', async () => {
    const { default: WorkplaceDisplaysSection } = await import('../src/components/settings/WorkplaceDisplaysSection.jsx')
    const sectionSrc = readFileSync(new URL('../src/components/settings/WorkplaceDisplaysSection.jsx', import.meta.url), 'utf8')

    cacheRows.set('workplace_displays', [
      {
        id: 'dsp-0000000000000001',
        company_id: 'retail',
        name: 'Tema Live Tablet',
        status: 'active',
        paired_at: '2026-11-10T08:00:00Z',
        expires_at: '2099-12-31T23:59:59Z',
        created_at: '2026-11-10T07:50:00Z',
        created_by: 'Grace Osei',
      },
      {
        id: 'dsp-0000000000000002',
        company_id: 'operations',
        name: 'Expired Event Kiosk',
        status: 'active',
        paired_at: '2026-11-01T08:00:00Z',
        expires_at: '2020-01-01T00:00:00Z',
        created_at: '2026-11-01T07:50:00Z',
        created_by: 'Grace Osei',
      },
    ])

    const html = renderToStaticMarkup(
      createElement(WorkplaceDisplaysSection, { user: dualHrAdmin, defaultCompanyId: 'retail' }),
    )

    expect(html).toContain('QR code expiry rules')
    expect(html).toContain('1 minute (60s)')
    expect(html).toContain('2 minutes (120s)')
    expect(html).toContain('5 minutes (300s)')
    expect(html).toContain('15 minutes (900s)')
    expect(html).toContain('30 minutes (1800s)')
    expect(html).toContain('1 hour (3600s)')
    expect(html).toContain('Phone pass validity after scan (minutes)')
    expect(html).toContain('Never expires (until switched off)')
    expect(html).toContain('End of today (23:59)')
    expect(html).toContain('Open live QR here')
    expect(html).toContain('Pair another tablet')
    expect(html).toContain('Set / change expiry')
    expect(html).toContain('>Working<')
    expect(html).toContain('>Expired<')
    expect(sectionSrc).toContain(
      '1-Time Tablet Pairing Link — Open on the workplace tablet only (do NOT scan this to check in)',
    )
  })

  it('renders "This QR display has expired" with "Check again" when display expiresAt has passed, and shows "Valid until" when active', async () => {
    const { default: WorkplaceDisplay } = await import('../src/pages/WorkplaceDisplay.jsx')

    localStore.setItem(
      'workforce:display',
      JSON.stringify({
        displayId: newDisplayId(),
        name: 'Tema Warehouse Gate',
        companyId: 'retail',
        secret: randomToken(),
        expiresAt: '2020-01-01T00:00:00Z',
        codeStepSeconds: 60,
      }),
    )
    const expiredHtml = renderToStaticMarkup(createElement(WorkplaceDisplay))
    expect(expiredHtml).toContain('This QR display has expired')
    expect(expiredHtml).toContain('Tema Warehouse Gate')
    expect(expiredHtml).toContain('Check again')

    localStore.setItem(
      'workforce:display',
      JSON.stringify({
        displayId: newDisplayId(),
        name: 'Spintex Entrance',
        companyId: 'operations',
        secret: randomToken(),
        expiresAt: '2099-11-30T18:00:00Z',
        codeStepSeconds: 120,
      }),
    )
    const activeHtml = renderToStaticMarkup(createElement(WorkplaceDisplay))
    expect(activeHtml).toContain('Scan to check in or out')
    expect(activeHtml).toContain('Spintex Entrance')
    expect(activeHtml).toContain('Valid until')
  })
})

describe('3. AttendanceCheckIn ?site= race fix, verified badge & in-app QR scanner modal', () => {
  it('holds personal-phone GPS gate while ?site= is verifying and renders "Verifying workplace QR code…"', async () => {
    setupBrowserGlobals({ pathname: '/attendance', search: '?site=dsp-0000000000000001.99999.abcdefghijklmnop' })
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')

    const html = renderToStaticMarkup(createElement(AttendanceCheckIn))
    expect(html).toContain('Verifying workplace QR code…')
    expect(html).not.toContain('Turn On Your Location to Clock In')
    expect(html).not.toContain('Scan Workplace QR Code')
  })

  it('renders green "Workplace verified: {siteName} (Retail · Operations)" badge when pass is active', async () => {
    sessionStore.setItem(
      'workforce:site-pass',
      JSON.stringify({
        pass: 'dsp-0000000000000001.4102444800.abcdefghijklmnop',
        expiresAt: '2099-01-01T00:00:00Z',
        siteName: 'Tema warehouse entrance',
        companyName: 'Retail · Operations',
      }),
    )
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')

    const html = renderToStaticMarkup(createElement(AttendanceCheckIn))
    expect(html).toContain('Workplace verified:')
    expect(html).toContain('Tema warehouse entrance')
    expect(html).toContain('(Retail · Operations)')
    expect(html).not.toContain('Scan Workplace QR Code')
  })

  it('renders "Scan Workplace QR Code" button when !site?.pass and renders rear-camera scanner + paste fallback modal', async () => {
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')
    const checkinSrc = readFileSync(new URL('../src/pages/AttendanceCheckIn.jsx', import.meta.url), 'utf8')

    const closedHtml = renderToStaticMarkup(createElement(AttendanceCheckIn))
    expect(closedHtml).toContain('Scan Workplace QR Code')

    const modalHtml = renderToStaticMarkup(createElement(AttendanceCheckIn, { defaultShowQrScanner: true }))
    expect(modalHtml).toContain('Or paste QR link / code')
    expect(modalHtml).toContain(
      'On iPhone/Android you can also point your regular Camera app at the workplace QR screen',
    )
    expect(checkinSrc).toContain("facingMode: 'environment'")
    expect(checkinSrc).toContain('BarcodeDetector')
  })
})

describe('4. Field Staff Monitoring Settings, VerifyCheck live GPS ping & SalesMonitoring map links', () => {
  it('renders "Field Staff Monitoring (Sales Reps, Supervisors & Merchandisers)" with editable 1..10 checksPerDay and dynamic threshold options', async () => {
    cacheRows.set('settings_general', [
      {
        key: 'monitoring',
        value: {
          checksPerDay: 5,
          defaultGeofenceRadius: 100,
          responseWindowMinutes: 15,
          repeatedExceptionThreshold: 3,
          faceRequired: true,
          gpsRequired: true,
          smsEnabled: true,
          locationProvider: 'nominatim',
        },
      },
    ])
    const { MonitoringSection } = await import('../src/components/settings/SettingsSections.jsx')

    const html = renderToStaticMarkup(createElement(MonitoringSection, { user: dualHrAdmin }))
    expect(html).toContain('Field Staff Monitoring (Sales Reps, Supervisors &amp; Merchandisers)')
    expect(html).toContain('Live Field Tracker')
    expect(html).toContain('Random SMS checks per working day')
    expect(html).toContain('id="m-checks"')
    expect(html).toContain('1 of 5 checks')
    expect(html).toContain('5 of 5 checks')
    expect(html).not.toContain('Locked</span></span><span class="st-locked-value">3 checks')
  })

  it('VerifyCheck.jsx immediately pings /verify/:token/ping with fresh GPS and gates submission with LocationGateModal when GPS is denied', () => {
    const verifySrc = readFileSync(new URL('../src/pages/VerifyCheck.jsx', import.meta.url), 'utf8')
    expect(verifySrc).toContain('pingVerificationLocation')
    expect(verifySrc).toContain('enableHighAccuracy: true')
    expect(verifySrc).toContain('maximumAge: 0')
    expect(verifySrc).toContain('timeout: 12000')
    expect(verifySrc).toContain('LocationGateModal')
    expect(verifySrc).toContain('context="checkin"')
    expect(verifySrc).toContain('submitVerificationCheck')
  })

  it('renders live coordinates and "Open on Map" link on SMS verification events in RepProfileModal and RepTable', async () => {
    const { default: RepProfileModal } = await import('../src/components/sales-monitoring/RepProfileModal.jsx')
    const { default: RepTable } = await import('../src/components/sales-monitoring/RepTable.jsx')

    const sampleEvent = {
      eventId: 'ver-101',
      verificationNumber: 1,
      dispatchedAt: '2026-11-15T10:15:00Z',
      respondedAt: '2026-11-15T10:16:12Z',
      deliveryStatus: 'sent',
      faceVerificationStatus: 'matched',
      livenessStatus: 'passed',
      gpsVerificationStatus: 'within-geofence',
      distanceFromShop: null,
      gpsAccuracy: 12,
      latitude: 5.6037,
      longitude: -0.187,
      result: 'verified',
    }

    const repDetail = {
      employeeId: 'RTL-0042',
      fullName: 'Ama Mensah',
      phoneNumber: '+233244000111',
      companyName: 'Retail',
      employmentStatus: 'ACTIVE',
      position: 'Sales Representative',
      profileImage: null,
      shop: null,
      shift: { startTime: '08:00', endTime: '17:00', workingDays: 'Mon–Fri' },
      day: {
        status: 'on-duty-verified',
        checkInTime: '2026-11-15T08:02:00Z',
        checkOutTime: null,
        completedCount: 1,
        missedCount: 0,
        failedCount: 0,
        checksPerDay: 4,
        progress: '1/4',
        lastVerification: sampleEvent,
        events: [sampleEvent],
      },
    }

    const modalHtml = renderToStaticMarkup(
      createElement(RepProfileModal, { detail: repDetail, onClose: () => {} }),
    )
    expect(modalHtml).toContain('1 of 4')
    expect(modalHtml).toContain('5.60370, -0.18700')
    expect(modalHtml).toContain('https://www.google.com/maps?q=5.6037,-0.187')
    expect(modalHtml).toContain('Open on Map')

    const tableHtml = renderToStaticMarkup(
      createElement(RepTable, {
        reps: [repDetail],
        onViewDetails: () => {},
        onViewHistory: () => {},
        onViewShop: () => {},
      }),
    )
    expect(tableHtml).toContain('1/4')
    expect(tableHtml).toContain('https://www.google.com/maps?q=5.6037,-0.187')
    expect(tableHtml).toContain('Open on Map')
  })
})
