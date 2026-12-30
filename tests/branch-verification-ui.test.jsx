import { readFileSync } from 'node:fs'
import { Writable } from 'node:stream'
import { createElement } from 'react'
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiMock = vi.fn()
const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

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
    submit: vi.fn(),
    ApiFailure,
    supabase: {
      auth: {
        getSession: async () => ({ data: { session: null } }),
      },
    },
  }
})

function createMemoryStorage() {
  const store = new Map()
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  }
}

function renderAsync(element) {
  return new Promise((resolve, reject) => {
    let html = ''
    const writable = new Writable({
      write(chunk, _encoding, cb) {
        html += chunk.toString()
        cb()
      },
    })
    const { pipe } = renderToPipeableStream(element, {
      onAllReady() {
        pipe(writable)
      },
      onError(err) {
        reject(err)
      },
    })
    writable.on('finish', () => resolve(html))
    writable.on('error', reject)
  })
}

const localStore = createMemoryStorage()
const sessionStore = createMemoryStorage()

function setupWindow({ pathname = '/', search = '', standalone = false, geolocation = undefined } = {}) {
  const listeners = new Map()
  const nav = {
    onLine: true,
    standalone,
    userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    platform: 'Linux armv81',
    maxTouchPoints: 5,
    ...(geolocation !== undefined ? { geolocation } : {}),
  }
  const win = {
    location: {
      origin: 'https://workrecords.online',
      pathname,
      search,
      href: `https://workrecords.online${pathname}${search}`,
      reload: vi.fn(),
    },
    navigator: nav,
    localStorage: localStore,
    sessionStorage: sessionStore,
    matchMedia: (query) => ({
      matches: query === '(display-mode: standalone)' ? standalone : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    history: {
      length: 2,
      pushState(_s, _t, url) {
        const parsed = new URL(url, 'https://workrecords.online')
        win.location.pathname = parsed.pathname
        win.location.search = parsed.search
        win.location.href = parsed.href
      },
      replaceState(_s, _t, url) {
        const parsed = new URL(url, 'https://workrecords.online')
        win.location.pathname = parsed.pathname
        win.location.search = parsed.search
        win.location.href = parsed.href
      },
      back: vi.fn(),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent(event) {
      const set = listeners.get(event.type)
      if (!set) return true
      for (const fn of [...set]) fn(event)
      return !event.defaultPrevented
    },
    scrollTo: vi.fn(),
  }
  vi.stubGlobal('window', win)
  vi.stubGlobal('localStorage', localStore)
  vi.stubGlobal('sessionStorage', sessionStore)
  vi.stubGlobal('navigator', nav)
  return win
}

const futureIso = () => new Date(Date.now() + 4 * 3_600_000).toISOString()

beforeEach(async () => {
  localStore.clear()
  sessionStore.clear()
  apiMock.mockReset()
  fetchMock.mockReset()
  setupWindow()
  const { clearBranchCache } = await import('../src/services/branchVerificationService.js')
  clearBranchCache()
})

describe('1. branchVerificationService & updated client service contracts', () => {
  it('fetches branch context, caches 854 company branches per companyId, and normalizes hasLocation !== false', async () => {
    const {
      fetchBranchContext,
      fetchCompanyBranches,
      filterBranches,
      peekCachedCompanyBranches,
    } = await import('../src/services/branchVerificationService.js')

    apiMock.mockResolvedValueOnce({
      staffId: 'RTL-0007',
      fullName: 'Kofi Boateng',
      companyId: 'retail',
      companyName: 'Retail',
      position: 'Sales Representative',
      category: 'sales_rep',
      requiresBranchVerification: true,
      defaultGeofenceRadius: 150,
      assignedShops: [
        { shopId: 'rtl-1', shopName: 'Accra Mall', town: 'Accra', area: 'Tetteh Quarshie', hasLocation: true, geofenceRadius: 150 },
      ],
    })
    const ctx = await fetchBranchContext(' rtl-0007 ', 'pass-abc')
    expect(apiMock).toHaveBeenCalledWith('/attendance/branch-context/rtl-0007?pass=pass-abc')
    expect(ctx.requiresBranchVerification).toBe(true)

    const mock854 = Array.from({ length: 854 }, (_, idx) => ({
      shopId: `rtl-shop-${idx + 1}`,
      companyId: 'retail',
      shopName: idx === 412 ? 'Melcom Plus Kaneshie Supermarket' : `Branch Outlet ${idx + 1}`,
      town: idx === 412 ? 'Accra' : 'Tema',
      area: idx === 412 ? 'Kaneshie' : `Community ${(idx % 12) + 1}`,
      address: '',
      ...(idx === 0 ? { hasLocation: false } : {}), // omit hasLocation on others to test fallback !== false
      geofenceRadius: idx === 412 ? 200 : 150,
    }))
    apiMock.mockResolvedValueOnce({ shops: mock854 })

    const firstCall = await fetchCompanyBranches('retail')
    const secondCall = await fetchCompanyBranches('retail')
    expect(firstCall.shops).toHaveLength(854)
    expect(secondCall.shops).toHaveLength(854)
    // Cached in-memory: `/public/shops?companyId=retail` called only once
    expect(apiMock.mock.calls.filter(([path]) => path.startsWith('/public/shops'))).toHaveLength(1)
    expect(peekCachedCompanyBranches('retail')).toHaveLength(854)
    expect(firstCall.shops[0].hasLocation).toBe(false)
    expect(firstCall.shops[1].hasLocation).toBe(true)

    const searchKaneshie = filterBranches(firstCall.shops, 'kaneshie', 25)
    expect(searchKaneshie.totalMatches).toBe(1)
    expect(searchKaneshie.items[0].shopName).toBe('Melcom Plus Kaneshie Supermarket')
    expect(searchKaneshie.items[0].geofenceRadius).toBe(200)

    const capped = filterBranches(firstCall.shops, 'branch', 25)
    expect(capped.totalMatches).toBe(853)
    expect(capped.items).toHaveLength(25)
  })

  it('calls verifyAttendanceBranch, verifyTrackingBranch, capturePhoneGps, recordAttendance, and pingVerificationLocation with exact payloads', async () => {
    const { ApiFailure } = await import('../src/services/backend/client.js')
    const {
      capturePhoneGps,
      toVerificationRejection,
      verifyAttendanceBranch,
      verifyTrackingBranch,
    } = await import('../src/services/branchVerificationService.js')
    const { recordAttendance } = await import('../src/services/attendanceService.js')
    const { pingVerificationLocation } = await import('../src/services/verificationService.js')
    const { saveTrackingSession, trackingSession } = await import('../src/services/visitService.js')

    // 1. capturePhoneGps high-accuracy fresh reading + error statuses
    const getCurrentPosition = vi.fn()
    setupWindow({ geolocation: { getCurrentPosition } })

    getCurrentPosition.mockImplementationOnce((ok, _err, opts) => {
      expect(opts).toEqual({ enableHighAccuracy: true, maximumAge: 0, timeout: 12000 })
      ok({ coords: { latitude: 5.6221, longitude: -0.1734, accuracy: 9, isMock: false } })
    })
    const gpsOk = await capturePhoneGps()
    expect(gpsOk).toEqual({
      ok: true,
      fix: { latitude: 5.6221, longitude: -0.1734, accuracy: 9, isMock: false },
    })

    getCurrentPosition.mockImplementationOnce((_ok, err) => err({ code: 1 }))
    expect(await capturePhoneGps()).toEqual({ ok: false, status: 'denied' })

    getCurrentPosition.mockImplementationOnce((_ok, err) => err({ code: 2 }))
    expect(await capturePhoneGps()).toEqual({ ok: false, status: 'unavailable' })

    setupWindow({ geolocation: undefined })
    expect(await capturePhoneGps()).toEqual({ ok: false, status: 'unsupported' })

    // 2. verifyAttendanceBranch success & 403 outside-branch-radius rejection
    apiMock.mockResolvedValueOnce({
      verified: true,
      code: 'verified',
      branchPass: 'bp-hmac-123',
      expiresAt: futureIso(),
      shopId: 'rtl-1',
      shopName: 'Accra Mall',
      distanceM: 38,
      permittedRadiusM: 150,
    })
    const verified = await verifyAttendanceBranch({
      staffId: 'RTL-0007',
      shopId: 'rtl-1',
      latitude: 5.6221,
      longitude: -0.1734,
      accuracy: 9,
      isMock: false,
      context: 'check-in',
    })
    expect(apiMock).toHaveBeenLastCalledWith('/attendance/verify-branch', {
      method: 'POST',
      body: {
        staffId: 'RTL-0007',
        shopId: 'rtl-1',
        latitude: 5.6221,
        longitude: -0.1734,
        accuracy: 9,
        isMock: false,
        context: 'check-in',
      },
    })
    expect(verified.branchPass).toBe('bp-hmac-123')

    const rejectionErr = new ApiFailure(
      'You are 640 m from Accra Mall (permitted radius: 150 m).',
      403,
      {
        verified: false,
        code: 'outside-branch-radius',
        shopId: 'rtl-1',
        shopName: 'Accra Mall',
        distanceM: 640,
        permittedRadiusM: 150,
      },
    )
    expect(toVerificationRejection(rejectionErr)).toEqual({
      status: 'rejected',
      code: 'outside-branch-radius',
      shopId: 'rtl-1',
      shopName: 'Accra Mall',
      distanceM: 640,
      permittedRadiusM: 150,
      message: 'You are 640 m from Accra Mall (permitted radius: 150 m).',
    })

    // 3. verifyTrackingBranch uses trackingSession().token -> POST /tracking/verify-location
    saveTrackingSession({
      type: 'check-in',
      staffId: 'RTL-0007',
      trackingToken: 'trk-live-tok',
      trackingClosesAt: futureIso(),
      canRecordVisits: true,
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        verified: true,
        shopId: 'rtl-1',
        shopName: 'Accra Mall',
        distanceM: 29,
        permittedRadiusM: 150,
      }),
    })
    const trkRes = await verifyTrackingBranch({
      shopId: 'rtl-1',
      location: { latitude: 5.6221, longitude: -0.1734, accuracy: 8 },
    })
    expect(trkRes.verified).toBe(true)
    const [trkUrl, trkInit] = fetchMock.mock.calls[0]
    expect(trkUrl).toMatch(/\/functions\/v1\/api\/tracking\/verify-location$/)
    expect(trkInit.headers.authorization).toBe('Bearer trk-live-tok')
    expect(JSON.parse(trkInit.body)).toEqual({
      shopId: 'rtl-1',
      location: { latitude: 5.6221, longitude: -0.1734, accuracy: 8 },
    })

    // 401 clears tracking session
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Session closed', code: 'session_closed' }),
    })
    await expect(
      verifyTrackingBranch({ shopId: 'rtl-1', location: { latitude: 5.6, longitude: -0.18, accuracy: 10 } }),
    ).rejects.toMatchObject({ status: 401 })
    expect(trackingSession()).toBeNull()

    // 4. recordAttendance & pingVerificationLocation forward branch fields cleanly
    apiMock.mockResolvedValueOnce({ id: 'evt-1', type: 'check-in' })
    await recordAttendance({
      staffId: 'RTL-0007',
      faceImage: 'data:image/jpeg;base64,abc',
      faceDescriptor: [0.1, 0.2],
      sitePass: null,
      shopId: 'rtl-1',
      branchPass: 'bp-hmac-123',
      latitude: 5.6221,
      longitude: -0.1734,
      accuracy: 9,
      isMock: false,
      requireBranchVerification: true,
    })
    expect(apiMock).toHaveBeenLastCalledWith('/attendance/events', {
      method: 'POST',
      body: {
        staffId: 'RTL-0007',
        faceImage: 'data:image/jpeg;base64,abc',
        faceDescriptor: [0.1, 0.2],
        sitePass: null,
        shopId: 'rtl-1',
        branchPass: 'bp-hmac-123',
        latitude: 5.6221,
        longitude: -0.1734,
        accuracy: 9,
        isMock: false,
        requireBranchVerification: true,
      },
    })

    apiMock.mockResolvedValueOnce({ ok: true, verified: true, shopId: 'rtl-1', distanceM: 35, permittedRadiusM: 150 })
    await pingVerificationLocation('sms-tok-1', {
      shopId: 'rtl-1',
      latitude: 5.6221,
      longitude: -0.1734,
      accuracy: 10,
      isMock: false,
    })
    expect(apiMock).toHaveBeenLastCalledWith('/verify/sms-tok-1/ping', {
      method: 'POST',
      body: {
        shopId: 'rtl-1',
        latitude: 5.6221,
        longitude: -0.1734,
        accuracy: 10,
        isMock: false,
      },
    })
  })
})

describe('2. <BranchLocationVerifier /> UI states & branch-switch reset', () => {
  const sampleBranches = [
    { shopId: 'shop-accra', shopName: 'Accra Mall Shoprite', town: 'Accra', area: 'Tetteh Quarshie', hasLocation: true, geofenceRadius: 150 },
    { shopId: 'shop-spintex', shopName: 'Melcom Spintex Hyper', town: 'Accra', area: 'Spintex', hasLocation: true, geofenceRadius: 200 },
    { shopId: 'shop-kumasi', shopName: 'Kumasi City Mall', town: 'Kumasi', area: 'Asokwa', hasLocation: true, geofenceRadius: 150 },
  ]

  it('renders assigned quick-pick chips, search results, disabled Verify Location when unselected, and enabled when selected', async () => {
    const { default: BranchLocationVerifier } = await import('../src/components/tracking/BranchLocationVerifier.jsx')

    // Unselected: Verify Location button is disabled
    const unselectedHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        assignedShops: [sampleBranches[0]],
        branches: sampleBranches,
        selectedShopId: '',
      }),
    )
    expect(unselectedHtml).toContain('Assigned branches (1-tap select)')
    expect(unselectedHtml).toContain('Accra Mall Shoprite')
    expect(unselectedHtml).toContain('Melcom Spintex Hyper')
    expect(unselectedHtml).toContain('Radius: 200m')
    expect(unselectedHtml).toMatch(/<button[^>]*disabled=""[^>]*>Verify Location<\/button>/)

    // Search filters to Kumasi
    const filteredHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        assignedShops: [sampleBranches[0]],
        branches: sampleBranches,
        initialSearch: 'Kumasi',
        selectedShopId: 'shop-kumasi',
      }),
    )
    expect(filteredHtml).toContain('Kumasi City Mall')
    expect(filteredHtml).not.toContain('Melcom Spintex Hyper')
    expect(filteredHtml).toContain('✓ Selected')
    expect(filteredHtml).toMatch(/<button[^>]*class="btn btn-primary bv-verify-btn"[^>]*>Verify Location<\/button>/)
    expect(filteredHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>Verify Location<\/button>/)
  })

  it('assignedOnly shows only the employee’s assigned shops: no directory, search or manual entry', async () => {
    const { default: BranchLocationVerifier } = await import('../src/components/tracking/BranchLocationVerifier.jsx')
    const html = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        assignedShops: [sampleBranches[0], sampleBranches[1]],
        branches: sampleBranches,
        selectedShopId: 'shop-accra',
        assignedOnly: true,
        verification: { status: 'rejected', shopId: 'shop-accra', distanceM: 4200, permittedRadiusM: 150, nearbyBranches: [{ shopId: 'shop-kumasi', shopName: 'Kumasi City Mall', distanceM: 20 }] },
      }),
    )
    expect(html).toContain('Your assigned shops · 2')
    expect(html).toContain('Accra Mall Shoprite')
    expect(html).toContain('Melcom Spintex Hyper')
    expect(html).not.toContain('Kumasi City Mall')
    expect(html).not.toMatch(/manually/i)
    expect(html).not.toContain('type="search"')
    expect(html).not.toContain('branches</span>')

    const none = renderToStaticMarkup(
      createElement(BranchLocationVerifier, { companyId: 'retail', assignedShops: [], branches: sampleBranches, assignedOnly: true }),
    )
    expect(none).toContain('You have no assigned shops yet')
    expect(none).not.toContain('Kumasi City Mall')
  })

  it('renders Green Verification Successful card (role="status"), Red Location Rejected card (role="alert"), and resets verification when selected branch changes', async () => {
    const { default: BranchLocationVerifier } = await import('../src/components/tracking/BranchLocationVerifier.jsx')

    // 1. Within radius -> Green status card + Re-verify Location button
    const verifiedVerification = {
      status: 'verified',
      shopId: 'shop-accra',
      shopName: 'Accra Mall Shoprite',
      distanceM: 42,
      permittedRadiusM: 150,
    }
    const successHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        branches: sampleBranches,
        selectedShopId: 'shop-accra',
        verification: verifiedVerification,
      }),
    )
    expect(successHtml).toContain('role="status"')
    expect(successHtml).toContain(
      '✓ Verification Successful — At Accra Mall Shoprite (42 m from branch, within 150 m radius)',
    )
    expect(successHtml).toContain('Re-verify Location')

    // 2. Switching selectedShopId to 'shop-spintex' automatically invalidates stale verification for 'shop-accra'
    const switchedBranchHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        branches: sampleBranches,
        selectedShopId: 'shop-spintex',
        verification: verifiedVerification,
      }),
    )
    expect(switchedBranchHtml).not.toContain('Verification Successful')
    expect(switchedBranchHtml).toContain('>Verify Location<')

    // 3. Outside radius -> Red alert card with measured distance vs permitted radius + Verify Location button
    const rejectedHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        branches: sampleBranches,
        selectedShopId: 'shop-spintex',
        verification: {
          status: 'rejected',
          code: 'outside-branch-radius',
          shopId: 'shop-spintex',
          shopName: 'Melcom Spintex Hyper',
          distanceM: 640,
          permittedRadiusM: 200,
          message: 'You are outside the permitted branch radius for Melcom Spintex Hyper.',
        },
      }),
    )
    expect(rejectedHtml).toContain('role="alert"')
    expect(rejectedHtml).toContain(
      '✕ Location Rejected — You are outside the permitted branch radius for Melcom Spintex Hyper.',
    )
    expect(rejectedHtml).toContain('640 m away · permitted radius: 200 m')
    expect(rejectedHtml).toContain('>Verify Location<')
  })
})

describe('3. VerifyBranchPage, /verify-location routing & field navigation links', () => {
  it('routes /verify-location in App.jsx in BOTH normal browser mode and installed standalone PWA mode', async () => {
    const { default: App } = await import('../src/App.jsx')

    setupWindow({ pathname: '/verify-location', standalone: false })
    const browserHtml = await renderAsync(createElement(App))
    expect(browserHtml).toContain('Verify Branch Location')
    expect(browserHtml).toContain('Field GPS Verification')

    // Installed standalone PWA must also render VerifyBranchPage instead of redirecting to kiosk Staff ID screen
    setupWindow({ pathname: '/verify-location', standalone: true })
    const pwaHtml = await renderAsync(createElement(App))
    expect(pwaHtml).toContain('Verify Branch Location')
    expect(pwaHtml).toContain('Field GPS Verification')
    expect(pwaHtml).not.toContain('Enter your Staff ID')
  })

  it('pre-fills staffId from trackingSession() on VerifyBranchPage and surfaces Verify Branch Location on Home, Active Field Shift & LocationSharingBar (including Merchandisers)', async () => {
    const { saveTrackingSession } = await import('../src/services/visitService.js')
    const { default: VerifyBranchPage } = await import('../src/pages/VerifyBranchPage.jsx')
    const { default: Home } = await import('../src/pages/Home.jsx')
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')
    const { default: LocationSharingBar } = await import('../src/components/tracking/LocationSharingBar.jsx')

    // Home.jsx renders "Verify Branch Location" without importing supabase or registrationService
    const homeSrc = readFileSync(new URL('../src/pages/Home.jsx', import.meta.url), 'utf8')
    expect(homeSrc).not.toContain('supabase')
    expect(homeSrc).not.toContain('registrationService')
    const homeHtml = renderToStaticMarkup(createElement(Home, {}))
    expect(homeHtml).toContain('Verify Branch Location')

    // Merchandiser session (`canRecordVisits: false`): sees Verify Branch Location on Active Field Shift & LocationSharingBar, while Record visit stays hidden
    saveTrackingSession({
      type: 'check-in',
      staffId: 'RTL-0009',
      fullName: 'Ama Mensah',
      position: 'Merchandiser',
      trackingToken: 'tok-merch-99',
      trackingClosesAt: futureIso(),
      canRecordVisits: false,
    })

    setupWindow({ pathname: '/verify-location', standalone: true })
    const verifyPageHtml = renderToStaticMarkup(createElement(VerifyBranchPage, {}))
    expect(verifyPageHtml).toContain('value="RTL-0009"')

    const barHtml = renderToStaticMarkup(createElement(LocationSharingBar))
    expect(barHtml).toContain('href="/verify-location"')
    expect(barHtml).toContain('Verify Branch Location')
    expect(barHtml).not.toContain('Record visit')

    setupWindow({ pathname: '/attendance', standalone: true })
    const activeShiftHtml = renderToStaticMarkup(createElement(AttendanceCheckIn, {}))
    expect(activeShiftHtml).toContain('Active Field Shift')
    expect(activeShiftHtml).toContain('href="/verify-location"')
    expect(activeShiftHtml).toContain('Verify Branch Location')
    expect(activeShiftHtml).not.toContain('Record a Shop Visit')
  })

  it('wires BranchLocationVerifier into AttendanceCheckIn, RecordVisit, and VerifyCheck with mobile-compliant CSS rules', () => {
    const checkInSrc = readFileSync(new URL('../src/pages/AttendanceCheckIn.jsx', import.meta.url), 'utf8')
    const visitSrc = readFileSync(new URL('../src/pages/RecordVisit.jsx', import.meta.url), 'utf8')
    const verifyCheckSrc = readFileSync(new URL('../src/pages/VerifyCheck.jsx', import.meta.url), 'utf8')
    const cssSrc = readFileSync(new URL('../src/styles/checkin-entry.css', import.meta.url), 'utf8')

    expect(checkInSrc).toContain('BranchLocationVerifier')
    expect(checkInSrc).toContain('requiresBranchVerification')
    expect(checkInSrc).toContain('Verified branch:')

    expect(visitSrc).toContain('BranchLocationVerifier')
    expect(visitSrc).toContain('verifyTrackingBranch')
    expect(visitSrc).toContain('Other outlet')

    expect(verifyCheckSrc).toContain('BranchLocationVerifier')
    expect(verifyCheckSrc).toContain('requireWithinRadius')
    expect(verifyCheckSrc).toContain('pingVerificationLocation')

    // Mobile tap target & iOS non-zoom input font size checks
    expect(cssSrc).toMatch(/\.bv-search-input\s*\{[^}]*min-height:\s*46px;[^}]*font-size:\s*16px;/s)
    expect(cssSrc).toMatch(/\.bv-verify-btn\s*\{[^}]*min-height:\s*48px;/s)
    expect(cssSrc).toMatch(/\.bv-assigned-chip\s*\{[^}]*min-height:\s*44px;/s)
  })
})
