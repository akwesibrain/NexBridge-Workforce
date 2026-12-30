import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const cacheRows = new Map()
const apiMock = vi.fn()
const submitMock = vi.fn()
const refreshMock = vi.fn(async () => {})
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

function setupWindow({ pathname = '/', search = '', standalone = false } = {}) {
  const win = {
    location: {
      origin: 'https://workrecords.online',
      pathname,
      search,
      href: `https://workrecords.online${pathname}${search}`,
      reload: vi.fn(),
    },
    navigator: {
      onLine: true,
      standalone,
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      platform: 'Linux armv81',
      maxTouchPoints: 5,
    },
    localStorage: localStore,
    sessionStorage: sessionStore,
    matchMedia: (query) => ({
      matches: query === '(display-mode: standalone)' ? standalone : false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    history: {
      length: 2,
      pushState: vi.fn(),
      replaceState: vi.fn(),
      back: vi.fn(),
    },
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

const futureIso = () => new Date(Date.now() + 4 * 3_600_000).toISOString()

beforeEach(async () => {
  cacheRows.clear()
  localStore.clear()
  sessionStore.clear()
  apiMock.mockReset()
  submitMock.mockReset()
  refreshMock.mockClear()
  fetchMock.mockReset()
  setupWindow()
  const { clearBranchCache } = await import('../src/services/branchVerificationService.js')
  clearBranchCache()
})

describe('1. JobPosition & shopSelection manual shop entry validation & accessibility', () => {
  it('marks required fields clearly, preserves input IDs, and renders per-field inline errors when showErrors is true', async () => {
    const { default: JobPosition } = await import('../src/components/registration/JobPosition.jsx')
    const { loadPublicShops } = await import('../src/services/shopsService.js')
    const { backendShopFields, validateNewShopFields, validateShopCount } = await import(
      '../src/utils/shopSelection.js'
    )

    apiMock.mockResolvedValueOnce({
      shops: [
        {
          shopId: 'rtl-china-mall',
          companyId: 'retail',
          shopName: 'China Mall',
          town: 'Accra',
          area: 'Spintex Road',
          address: '',
        },
      ],
    })
    await loadPublicShops('retail')

    // Null-safe backendShopFields
    expect(backendShopFields(null, null)).toMatchObject({
      shopMode: 'existing',
      assignedShopId: null,
    })

    // Incomplete manual shop with showErrors=true highlights each missing required field
    const incompleteHtml = renderToStaticMarkup(
      createElement(JobPosition, {
        data: {
          companyId: 'retail',
          position: 'Sales Representative',
          assignedShopIds: [],
          newShops: [{ shopName: 'A', town: '', area: '', address: '' }],
          shopMode: 'new',
          newShop: { shopName: 'A', town: '', area: '', address: '' },
        },
        onChange: vi.fn(),
        showErrors: true,
        onSubmit: vi.fn(),
      }),
    )

    // Existing IDs remain 100% compatible
    expect(incompleteHtml).toContain('id="new-shop-name-0"')
    expect(incompleteHtml).toContain('id="new-shop-town-0"')
    expect(incompleteHtml).toContain('id="new-shop-area-0"')
    expect(incompleteHtml).toContain('id="new-shop-address-0"')

    // Required indicators & optional indicator
    expect(incompleteHtml).toMatch(/for="new-shop-name-0"[^>]*>Shop name <span class="required-tag">Required<\/span>/)
    expect(incompleteHtml).toMatch(/for="new-shop-town-0"[^>]*>City or town <span class="required-tag">Required<\/span>/)
    expect(incompleteHtml).toMatch(/for="new-shop-area-0"[^>]*>Area <span class="required-tag">Required<\/span>/)
    expect(incompleteHtml).toContain('(optional)')

    // Per-field error classes & inline alert messages
    expect(incompleteHtml).toContain('id="error-new-shop-name-0"')
    expect(incompleteHtml).toContain('Enter the shop name (e.g. China Mall).')
    expect(incompleteHtml).toContain('id="error-new-shop-town-0"')
    expect(incompleteHtml).toContain('Enter the city or town (e.g. Ashaiman).')
    expect(incompleteHtml).toContain('id="error-new-shop-area-0"')
    expect(incompleteHtml).toContain('Enter the area (e.g. Spintex Road).')

    // Mobile-compliant 16px font & >=44px tap targets on inputs
    expect(incompleteHtml).toContain('font-size:16px')
    expect(incompleteHtml).toContain('min-height:48px')

    // Duplicate detection against directory shop renders 1-tap Select button
    const duplicateHtml = renderToStaticMarkup(
      createElement(JobPosition, {
        data: {
          companyId: 'retail',
          position: 'Merchandiser',
          assignedShopIds: [],
          newShops: [{ shopName: 'China Mall', town: 'Accra', area: 'Spintex Road', address: '' }],
          shopMode: 'new',
          newShop: { shopName: 'China Mall', town: 'Accra', area: 'Spintex Road', address: '' },
        },
        onChange: vi.fn(),
        showErrors: true,
        onSubmit: vi.fn(),
      }),
    )
    expect(duplicateHtml).toContain(
      'China Mall — Spintex Road, Accra is already in the list — tick it there instead.',
    )
    expect(duplicateHtml).toContain('Select China Mall')

    // Duplicate detection across multiple manual entries in the same form
    const twoIdentical = [
      { shopName: 'Osu Mini Mart', town: 'Accra', area: 'Osu', address: '' },
      { shopName: ' osu mini mart ', town: 'accra', area: 'osu', address: '' },
    ]
    const secondErrors = validateNewShopFields(twoIdentical[1], {
      companyId: 'retail',
      allNewShops: twoIdentical,
      index: 1,
    })
    expect(secondErrors.duplicate).toContain('already added above')
    expect(
      validateShopCount({
        companyId: 'retail',
        position: 'Supervisor',
        assignedShopIds: [],
        newShops: twoIdentical,
      }),
    ).toContain('New shop 2:')
  })
})

describe('2. ShopLocationPicker manual coordinate auto-open & confirmation flow', () => {
  it('auto-opens manual Latitude/Longitude drawer on lookup error and formats manual coordinate draft clearly', async () => {
    cacheRows.set('settings_general', [
      {
        key: 'monitoring',
        value: { locationProvider: 'nominatim', defaultGeofenceRadius: 150 },
      },
    ])

    const { default: ShopLocationPicker } = await import(
      '../src/components/shops/ShopLocationPicker.jsx'
    )
    const { nextManualAfterLookup, parseManualCoordinates } = await import(
      '../src/services/shopsService.js'
    )

    // Pure state transition: error auto-opens manual coordinates; ok leaves closed state untouched
    expect(
      nextManualAfterLookup({ open: false, latitude: '', longitude: '' }, { status: 'error' }),
    ).toEqual({ open: true, latitude: '', longitude: '' })
    expect(
      nextManualAfterLookup({ open: false, latitude: '', longitude: '' }, { status: 'ok' }),
    ).toEqual({ open: false, latitude: '', longitude: '' })

    // Idle with configured lookup service starts with manual drawer collapsed
    const idleHtml = renderToStaticMarkup(
      createElement(ShopLocationPicker, {
        shop: { shopName: 'Melcom Spintex', town: 'Accra', area: 'Spintex', address: '' },
        value: null,
        onChange: vi.fn(),
      }),
    )
    expect(idleHtml).toContain('+ Enter coordinates manually')
    expect(idleHtml).not.toContain('Use these coordinates')

    // Lookup error state automatically opens manual Latitude / Longitude fields alongside map
    const errorHtml = renderToStaticMarkup(
      createElement(ShopLocationPicker, {
        shop: { shopName: 'Melcom Spintex', town: 'Accra', area: 'Spintex', address: '' },
        value: null,
        onChange: vi.fn(),
        initialState: {
          status: 'error',
          results: [],
          message: 'The location service could not be reached.',
        },
      }),
    )
    expect(errorHtml).toContain('The location service could not be reached.')
    expect(errorHtml).toContain('− Hide manual coordinates')
    expect(errorHtml).toContain('Latitude')
    expect(errorHtml).toContain('Longitude')
    expect(errorHtml).toContain('Use these coordinates')
    expect(errorHtml).toContain('min-height:44px;font-size:16px')

    // Manual coordinate validation & draft banner rendering
    expect(parseManualCoordinates({ latitude: '', longitude: '-0.18' }).error).toBe(
      'Enter both latitude and longitude.',
    )
    expect(parseManualCoordinates({ latitude: '95', longitude: '-0.18' }).error).toBe(
      'Latitude must be between -90 and 90.',
    )
    const validManual = parseManualCoordinates({ latitude: '5.6944', longitude: '-0.0329' })
    expect(validManual).toEqual({
      error: '',
      draft: {
        latitude: 5.6944,
        longitude: -0.0329,
        locationSource: 'manual',
        locationLabel: null,
      },
    })

    const draftHtml = renderToStaticMarkup(
      createElement(ShopLocationPicker, {
        shop: { shopName: 'Melcom Spintex', town: 'Accra', area: 'Spintex', address: '' },
        value: null,
        onChange: vi.fn(),
        initialDraft: validManual.draft,
      }),
    )
    expect(draftHtml).toContain('Manual coordinates ready — check the pin is on')
    expect(draftHtml).toContain('5.69440, -0.03290')
    expect(draftHtml).toContain('Confirm this location')
  })
})

describe('3. HR Shop Directory `+ Add shop manually` modal & createShop()', () => {
  it('calls POST /hr/shops via createShop(), refreshes cache on success, and renders AddShopModal in ShopsPanel', async () => {
    cacheRows.set('shops', [
      {
        shop_id: 'rtl-1',
        company_id: 'retail',
        shop_name: 'Accra Mall',
        town: 'Accra',
        area: 'Tetteh Quarshie',
        address: '',
        latitude: 5.6221,
        longitude: -0.1734,
        geofence_radius: 150,
        status: 'active',
      },
    ])

    const {
      buildCreateShopPayload,
      createShop,
      listShops,
      validateHrShopForm,
    } = await import('../src/services/shopsService.js')
    const { default: ShopsPanel } = await import(
      '../src/components/sales-monitoring/ShopsPanel.jsx'
    )

    // Validation catches missing required fields, out-of-range geofenceRadius, and duplicates
    expect(validateHrShopForm({ companyId: 'retail', shopName: 'A', town: '' })).toMatchObject({
      shopName: 'Enter the shop name (at least 2 characters).',
      town: 'Enter the city or town (at least 2 characters).',
    })
    expect(
      validateHrShopForm({
        companyId: 'retail',
        shopName: 'New Mart',
        town: 'Kumasi',
        geofenceRadius: '10',
      }).geofenceRadius,
    ).toContain('between 25 and 2000')
    expect(
      validateHrShopForm({
        companyId: 'retail',
        shopName: 'Accra Mall',
        town: 'Accra',
        area: 'Tetteh Quarshie',
      }).shopName,
    ).toContain('already exists')

    const payload = buildCreateShopPayload(
      'retail',
      {
        shopName: '  Palace Hypermarket ',
        town: ' Accra ',
        area: ' Labone ',
        address: ' Labone Junction ',
        geofenceRadius: '180',
      },
      {
        latitude: 5.5712,
        longitude: -0.1725,
        locationSource: 'manual',
        locationLabel: null,
      },
    )
    expect(payload).toEqual({
      companyId: 'retail',
      shopName: 'Palace Hypermarket',
      town: 'Accra',
      area: 'Labone',
      address: 'Labone Junction',
      geofenceRadius: 180,
      latitude: 5.5712,
      longitude: -0.1725,
      locationSource: 'manual',
      locationLabel: null,
    })

    // createShop success -> POST /hr/shops + refresh('shops', 'audit_events')
    submitMock.mockResolvedValueOnce({
      shop: { shopId: 'shop-palace-1', ...payload },
    })
    const created = await createShop(payload)
    expect(submitMock).toHaveBeenCalledWith('/hr/shops', {
      method: 'POST',
      body: payload,
    })
    expect(created.shop.shopId).toBe('shop-palace-1')
    expect(refreshMock).toHaveBeenCalledWith('shops', 'audit_events')

    // createShop refusal -> returns errors without refreshing cache
    refreshMock.mockClear()
    submitMock.mockResolvedValueOnce({
      error: 'Duplicate shop',
      errors: { shopName: 'Shop already exists.' },
    })
    const refused = await createShop(payload)
    expect(refused.errors.shopName).toBe('Shop already exists.')
    expect(refreshMock).not.toHaveBeenCalled()

    // ShopsPanel derives companyId from shops[0]?.companyId and renders `+ Add shop manually`
    const shops = listShops('retail')
    const toolbarHtml = renderToStaticMarkup(
      createElement(ShopsPanel, {
        shops,
        reps: [],
        canAssign: true,
        onChanged: vi.fn(),
        onViewShop: vi.fn(),
      }),
    )
    expect(toolbarHtml).toContain('+ Add shop manually')

    // Read-only viewer (`canAssign={false}`) does not see `+ Add shop manually`
    const readOnlyHtml = renderToStaticMarkup(
      createElement(ShopsPanel, {
        shops,
        reps: [],
        canAssign: false,
        onChanged: vi.fn(),
        onViewShop: vi.fn(),
      }),
    )
    expect(readOnlyHtml).not.toContain('+ Add shop manually')

    // Modal open renders accessible dialog with all fields & default 150m radius + ShopLocationPicker
    const modalHtml = renderToStaticMarkup(
      createElement(ShopsPanel, {
        shops: [],
        reps: [],
        companyId: 'retail',
        canAssign: true,
        defaultAdding: true,
        onChanged: vi.fn(),
        onViewShop: vi.fn(),
      }),
    )
    expect(modalHtml).toContain('role="dialog"')
    expect(modalHtml).toContain('Add shop manually')
    expect(modalHtml).toContain('id="hr-add-shop-name"')
    expect(modalHtml).toContain('id="hr-add-shop-town"')
    expect(modalHtml).toContain('id="hr-add-shop-area"')
    expect(modalHtml).toContain('id="hr-add-shop-address"')
    expect(modalHtml).toContain('id="hr-add-shop-radius"')
    expect(modalHtml).toContain('value="150"')
    expect(modalHtml).toContain('GPS location')
    expect(modalHtml).toContain('Save shop')
  })
})

describe('4. BranchLocationVerifier manual shop entry, unmapped shops & API contracts', () => {
  it('keeps unmapped shops (`hasLocation: false`) visible with "GPS set on verify" badge and enables Verify Location', async () => {
    const { default: BranchLocationVerifier } = await import(
      '../src/components/tracking/BranchLocationVerifier.jsx'
    )

    const unmappedShop = {
      shopId: 'shop-reg-unmapped',
      companyId: 'retail',
      shopName: 'Ashaiman Main Market Store',
      town: 'Ashaiman',
      area: 'Main Station',
      hasLocation: false,
      geofenceRadius: 150,
    }
    const mappedShop = {
      shopId: 'shop-mapped-1',
      companyId: 'retail',
      shopName: 'Accra Mall Shoprite',
      town: 'Accra',
      area: 'Tetteh Quarshie',
      hasLocation: true,
      geofenceRadius: 150,
    }

    const html = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        assignedShops: [unmappedShop],
        branches: [unmappedShop, mappedShop],
        selectedShopId: 'shop-reg-unmapped',
      }),
    )

    // Unmapped shop is visible in both Assigned quick-pick and directory list with "GPS set on verify"
    expect(html).toContain('Ashaiman Main Market Store')
    expect(html).toContain('GPS set on verify')
    expect(html).toContain('+ Shop not in the list? Enter shop manually')
    // Verify Location button is enabled so employee can verify and capture GPS for HR
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Verify Location<\/button>/)
  })

  it('renders inline manual shop form, validates shopName & town, dispatches manualShop to onVerify, and displays HR capture vs mapped verification cards', async () => {
    const { default: BranchLocationVerifier } = await import(
      '../src/components/tracking/BranchLocationVerifier.jsx'
    )
    const { submitManualBranchVerification } = await import(
      '../src/services/branchVerificationService.js'
    )

    // Manual mode form with validation errors shown when shopName/town are missing
    const invalidManualHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        branches: [],
        defaultManualMode: true,
        initialManualShop: { shopName: 'X', town: '', area: '' },
        defaultManualShowErrors: true,
      }),
    )
    expect(invalidManualHtml).toContain('Enter shop manually')
    expect(invalidManualHtml).toContain('Back to branch list')
    expect(invalidManualHtml).toContain('Shop / Outlet name')
    expect(invalidManualHtml).toContain('City or town')
    expect(invalidManualHtml).toContain('Area / Landmark')
    expect(invalidManualHtml).toContain('Enter the shop or outlet name (at least 2 characters).')
    expect(invalidManualHtml).toContain('Enter the city or town (at least 2 characters).')
    // Verify Location button is clickable in manual mode so clicking triggers validation
    expect(invalidManualHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>Verify Location<\/button>/)

    // submitManualBranchVerification blocks invalid input and dispatches clean manualShop when valid
    const onVerify = vi.fn()
    const failedAttempt = submitManualBranchVerification({ shopName: 'K', town: '' }, onVerify)
    expect(failedAttempt.ok).toBe(false)
    expect(onVerify).not.toHaveBeenCalled()

    const validAttempt = submitManualBranchVerification(
      { shopName: '  Kofi   Supermarket ', town: ' Kumasi ', area: ' Adum ' },
      onVerify,
    )
    expect(validAttempt).toEqual({
      ok: true,
      value: { shopName: 'Kofi Supermarket', town: 'Kumasi', area: 'Adum' },
    })
    expect(onVerify).toHaveBeenCalledWith(
      { manualShop: { shopName: 'Kofi Supermarket', town: 'Kumasi', area: 'Adum' } },
      {
        shopId: '',
        shopName: 'Kofi Supermarket',
        town: 'Kumasi',
        area: 'Adum',
        isManual: true,
      },
    )

    // Unmapped / manual shop verification success (`locationCapturedForHr: true`)
    const capturedSuccessHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        branches: [],
        selectedShopId: 'shop-rtl-manual-99',
        selectedBranchMeta: {
          shopId: 'shop-rtl-manual-99',
          shopName: 'Kofi Supermarket',
          town: 'Kumasi',
          area: 'Adum',
          hasLocation: false,
        },
        verification: {
          status: 'verified',
          code: 'verified-unmapped-captured',
          locationCapturedForHr: true,
          shopId: 'shop-rtl-manual-99',
          shopName: 'Kofi Supermarket',
          distanceM: 0,
          permittedRadiusM: 150,
        },
      }),
    )
    expect(capturedSuccessHtml).toContain('role="status"')
    expect(capturedSuccessHtml).toContain(
      '✓ Verification Successful — GPS captured at Kofi Supermarket &amp; sent to HR for confirmation',
    )

    // Anti-bypass rejection when manual entry matched an already-mapped shop and user is outside 150m
    const antiBypassRejectedHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        branches: [],
        defaultManualMode: true,
        initialManualShop: { shopName: 'Melcom Spintex', town: 'Accra', area: 'Spintex' },
        verification: {
          status: 'rejected',
          code: 'outside-branch-radius',
          shopId: 'rtl-melcom-spintex',
          shopName: 'Melcom Spintex',
          distanceM: 520,
          permittedRadiusM: 150,
          message: 'You are 520 m from Melcom Spintex (permitted radius: 150 m).',
        },
      }),
    )
    expect(antiBypassRejectedHtml).toContain('role="alert"')
    expect(antiBypassRejectedHtml).toContain('520 m away · permitted radius: 150 m')
  })

  it('sends manualShop to verifyAttendanceBranch, verifyTrackingBranch, and verifySmsBranchWithManualShop, adopts shopId into cache, and updates AttendanceCheckIn & RecordVisit', async () => {
    const {
      adoptVerifiedBranchResponse,
      peekCachedCompanyBranches,
      resolveVerifyTarget,
      verifyAttendanceBranch,
      verifySmsBranchWithManualShop,
      verifyTrackingBranch,
    } = await import('../src/services/branchVerificationService.js')
    const { saveTrackingSession } = await import('../src/services/visitService.js')
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')

    // 1. resolveVerifyTarget supports string shopId, { manualShop }, and raw manual object
    expect(resolveVerifyTarget('shop-1', { shopName: 'S1' })).toEqual({
      shopId: 'shop-1',
      manualShop: null,
      shopMeta: { shopName: 'S1' },
    })
    expect(
      resolveVerifyTarget({ manualShop: { shopName: 'Kofi Mart', town: 'Accra', area: 'Osu' } }),
    ).toMatchObject({
      shopId: '',
      manualShop: { shopName: 'Kofi Mart', town: 'Accra', area: 'Osu' },
    })

    // 2. verifyAttendanceBranch with manualShop
    const manualShop = { shopName: 'Kofi Mart', town: 'Accra', area: 'Osu' }
    apiMock.mockResolvedValueOnce({
      verified: true,
      code: 'verified-unmapped-captured',
      locationCapturedForHr: true,
      branchPass: 'bp-manual-1',
      expiresAt: futureIso(),
      shopId: 'shop-rtl-manual-1',
      shopName: 'Kofi Mart',
      town: 'Accra',
      area: 'Osu',
      distanceM: 0,
      permittedRadiusM: 150,
    })
    const verifyRes = await verifyAttendanceBranch({
      staffId: 'RTL-0007',
      manualShop,
      latitude: 5.5601,
      longitude: -0.1822,
      accuracy: 10,
      isMock: false,
      context: 'check-in',
    })
    expect(apiMock).toHaveBeenLastCalledWith('/attendance/verify-branch', {
      method: 'POST',
      body: {
        staffId: 'RTL-0007',
        manualShop,
        latitude: 5.5601,
        longitude: -0.1822,
        accuracy: 10,
        isMock: false,
        context: 'check-in',
      },
    })

    // 3. adoptVerifiedBranchResponse adopts real shopId, inserts into cache, and triggers refresh
    apiMock.mockResolvedValueOnce({
      shops: [
        {
          shopId: 'shop-rtl-manual-1',
          companyId: 'retail',
          shopName: 'Kofi Mart',
          town: 'Accra',
          area: 'Osu',
          hasLocation: false,
          geofenceRadius: 150,
        },
      ],
    })
    const adopted = adoptVerifiedBranchResponse({
      res: verifyRes,
      manualShop,
      companyId: 'retail',
      defaultRadius: 150,
      fix: { latitude: 5.5601, longitude: -0.1822, accuracy: 10 },
    })
    expect(adopted.shopId).toBe('shop-rtl-manual-1')
    expect(adopted.verification.locationCapturedForHr).toBe(true)
    expect(adopted.verification.branchPass).toBe('bp-manual-1')
    expect(peekCachedCompanyBranches('retail')?.[0]?.shopId).toBe('shop-rtl-manual-1')

    // 4. verifyTrackingBranch with manualShop
    saveTrackingSession({
      type: 'check-in',
      staffId: 'RTL-0007',
      trackingToken: 'trk-manual-tok',
      trackingClosesAt: futureIso(),
      canRecordVisits: true,
    })
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        verified: true,
        code: 'verified-unmapped-captured',
        locationCapturedForHr: true,
        shopId: 'shop-rtl-manual-2',
        shopName: 'Tema Harbour Mini Mart',
        distanceM: 0,
        permittedRadiusM: 150,
      }),
    })
    const trkManual = await verifyTrackingBranch({
      manualShop: { shopName: 'Tema Harbour Mini Mart', town: 'Tema', area: 'Community 1' },
      location: { latitude: 5.643, longitude: -0.008, accuracy: 9 },
    })
    expect(trkManual.shopId).toBe('shop-rtl-manual-2')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      manualShop: { shopName: 'Tema Harbour Mini Mart', town: 'Tema', area: 'Community 1' },
      location: { latitude: 5.643, longitude: -0.008, accuracy: 9 },
    })

    // 5. verifySmsBranchWithManualShop -> POST /verify/:token/ping with manualShop
    apiMock.mockResolvedValueOnce({
      ok: true,
      verified: true,
      code: 'verified-unmapped-captured',
      locationCapturedForHr: true,
      shopId: 'shop-rtl-manual-3',
      shopName: 'Madina Zongo Junction Store',
      distanceM: 0,
      permittedRadiusM: 150,
    })
    await verifySmsBranchWithManualShop('sms-tok-manual', {
      manualShop: { shopName: 'Madina Zongo Junction Store', town: 'Madina', area: 'Zongo Junction' },
      latitude: 5.68,
      longitude: -0.165,
      accuracy: 11,
      isMock: false,
    })
    expect(apiMock).toHaveBeenLastCalledWith('/verify/sms-tok-manual/ping', {
      method: 'POST',
      body: {
        manualShop: { shopName: 'Madina Zongo Junction Store', town: 'Madina', area: 'Zongo Junction' },
        latitude: 5.68,
        longitude: -0.165,
        accuracy: 11,
        isMock: false,
      },
    })

    // 6. AttendanceCheckIn STEP.success shows HR confirmation banner when locationCapturedForHr is true
    const checkInSuccessHtml = renderToStaticMarkup(
      createElement(AttendanceCheckIn, {
        initialStep: 2,
        initialEmployee: {
          staffId: 'RTL-0007',
          fullName: 'Kofi Boateng',
          companyName: 'Retail',
        },
        initialBranchVerification: adopted.verification,
        initialResult: {
          id: 'evt-999',
          type: 'check-in',
          status: 'on-time',
          position: 'Sales Representative',
          time: '2026-11-16T08:15:00.000Z',
          branchShopId: 'shop-rtl-manual-1',
          branchShopName: 'Kofi Mart',
          branchDistanceM: 0,
        },
      }),
    )
    expect(checkInSuccessHtml).toContain(
      'Verified branch: Kofi Mart (GPS sent to HR for confirmation)',
    )

    // 7. RecordVisit & VerifyCheck source wiring check for manual shop & Other outlet polish
    const recordVisitSrc = readFileSync(
      new URL('../src/pages/RecordVisit.jsx', import.meta.url),
      'utf8',
    )
    const verifyCheckSrc = readFileSync(
      new URL('../src/pages/VerifyCheck.jsx', import.meta.url),
      'utf8',
    )
    expect(recordVisitSrc).toContain('adoptVerifiedBranchResponse')
    expect(recordVisitSrc).toContain('GPS set on verify')
    expect(recordVisitSrc).toContain('Other outlet')
    expect(verifyCheckSrc).toContain('verifySmsBranchWithManualShop')
    expect(verifyCheckSrc).toContain('pingVerificationLocation')
  })
})

describe('7. Assigned shops + add-more workflows across Manual Location, AssignShopModal, EmployeeDirectory & BranchLocationVerifier', () => {
  it('supports adding more shops in AssignShopModal, AddShopModal staff checklist, EmployeeDirectory cards, and BranchLocationVerifier manual mode', async () => {
    cacheRows.set('shops', [
      {
        shop_id: 'rtl-1',
        company_id: 'retail',
        shop_name: 'Accra Mall',
        town: 'Accra',
        area: 'Tetteh Quarshie',
        address: '',
        latitude: 5.6221,
        longitude: -0.1734,
        geofence_radius: 150,
        status: 'active',
      },
      {
        shop_id: 'rtl-2',
        company_id: 'retail',
        shop_name: 'China Mall',
        town: 'Ashaiman',
        area: 'Main Station',
        address: '',
        latitude: 5.6848,
        longitude: -0.0241,
        geofence_radius: 150,
        status: 'active',
      },
      {
        shop_id: 'rtl-3',
        company_id: 'retail',
        shop_name: 'Melcom Spintex',
        town: 'Accra',
        area: 'Spintex',
        address: '',
        latitude: null,
        longitude: null,
        geofence_radius: 150,
        status: 'active',
      },
    ])
    cacheRows.set('employee_shops', [
      { staff_id: 'RTL-0007', shop_id: 'rtl-1', company_id: 'retail', position: 1 },
      { staff_id: 'RTL-0007', shop_id: 'rtl-2', company_id: 'retail', position: 2 },
    ])
    cacheRows.set('shop_assignments', [
      {
        employee_id: 'RTL-0007',
        shop_id: 'rtl-1',
        company_id: 'retail',
        active: true,
        effective_date: '2026-11-01T08:00:00Z',
        assigned_at: '2026-11-01T08:00:00Z',
      },
    ])

    const { assignEmployeesToShop, buildCreateShopPayload } = await import(
      '../src/services/shopsService.js'
    )
    const { mergeShopIntoAssignedList } = await import(
      '../src/services/branchVerificationService.js'
    )
    const { default: AssignShopModal } = await import(
      '../src/components/hr/AssignShopModal.jsx'
    )
    const { default: EmployeeDirectory } = await import(
      '../src/components/hr/EmployeeDirectory.jsx'
    )
    const { AddShopModal } = await import(
      '../src/components/sales-monitoring/ShopsPanel.jsx'
    )
    const { default: BranchLocationVerifier } = await import(
      '../src/components/tracking/BranchLocationVerifier.jsx'
    )

    // 1. buildCreateShopPayload includes assignStaffIds and assignEmployeesToShop posts to /hr/shops/:id/assign
    const createPayload = buildCreateShopPayload(
      'retail',
      { shopName: 'Palace Mall', town: 'Accra', area: 'Spintex', geofenceRadius: '150' },
      { latitude: 5.63, longitude: -0.15, locationSource: 'manual' },
      ['RTL-0007', 'RTL-0012'],
    )
    expect(createPayload.assignStaffIds).toEqual(['RTL-0007', 'RTL-0012'])

    submitMock.mockResolvedValueOnce({ ok: true, assignedStaffIds: ['RTL-0007'] })
    const assignRes = await assignEmployeesToShop('rtl-3', {
      staffIds: ['RTL-0007'],
      mode: 'append',
    })
    expect(assignRes.ok).toBe(true)
    expect(submitMock).toHaveBeenLastCalledWith('/hr/shops/rtl-3/assign', {
      method: 'POST',
      body: { staffIds: ['RTL-0007'], mode: 'append' },
    })

    // 2. mergeShopIntoAssignedList appends new manual shops up to 7 without duplicating
    const merged = mergeShopIntoAssignedList(
      [{ shopId: 'rtl-1', shopName: 'Accra Mall' }],
      { shopId: 'rtl-manual-9', shopName: 'Osu Kiosk' },
    )
    expect(merged).toHaveLength(2)
    expect(mergeShopIntoAssignedList(merged, { shopId: 'rtl-manual-9', shopName: 'Osu Kiosk' })).toHaveLength(2)

    // 3. AssignShopModal renders current assigned shops (2/7), Main shop badge, Make main, and + Add shop manually
    const assignModalHtml = renderToStaticMarkup(
      createElement(AssignShopModal, {
        employee: {
          staffId: 'RTL-0007',
          fullName: 'Kofi Boateng',
          companyId: 'retail',
          position: 'Sales Representative',
        },
        onClose: vi.fn(),
        onAssigned: vi.fn(),
      }),
    )
    expect(assignModalHtml).toContain('Assigned shops (2/7)')
    expect(assignModalHtml).toContain('Main shop')
    expect(assignModalHtml).toContain('Make main')
    expect(assignModalHtml).toContain('+ Add shop manually')
    expect(assignModalHtml).toContain('5 more allowed')
    expect(assignModalHtml).toContain('Melcom Spintex')

    // 4. AddShopModal renders StaffShopChecklist when canAssign=true and reps are provided
    const addShopWithRepsHtml = renderToStaticMarkup(
      createElement(AddShopModal, {
        companyId: 'retail',
        canAssign: true,
        reps: [
          {
            employeeId: 'RTL-0007',
            fullName: 'Kofi Boateng',
            position: 'Sales Representative',
            shopIds: ['rtl-1', 'rtl-2'],
          },
        ],
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    )
    expect(addShopWithRepsHtml).toContain('Assign shop to field staff (adds to their assigned shops)')
    expect(addShopWithRepsHtml).toContain('Kofi Boateng')
    expect(addShopWithRepsHtml).toContain('2/7 shops')

    // 5. EmployeeDirectory card shows (+1 more) and always renders "Assign / add shops (2/7)"
    const empDirHtml = renderToStaticMarkup(
      createElement(EmployeeDirectory, {
        companyId: 'retail',
        canAddEmployees: true,
        onAssignShop: vi.fn(),
        employees: [
          {
            staffId: 'RTL-0007',
            fullName: 'Kofi Boateng',
            position: 'Sales Representative',
            companyId: 'retail',
            status: 'ACTIVE',
            phone: '0241234567',
            email: '',
            address: 'Accra',
            paymentMethod: 'mobile-money',
            registeredAt: '2026-11-01T08:00:00Z',
          },
        ],
      }),
    )
    expect(empDirHtml).toContain('Accra Mall — Tetteh Quarshie, Accra (+1 more)')
    expect(empDirHtml).toContain('China Mall — Main Station, Ashaiman')
    expect(empDirHtml).toContain('Assign / add shops (2/7)')

    // 6. BranchLocationVerifier keeps Assigned branches visible even while in manual mode
    const verifierManualHtml = renderToStaticMarkup(
      createElement(BranchLocationVerifier, {
        companyId: 'retail',
        assignedShops: [{ shopId: 'rtl-1', shopName: 'Accra Mall', town: 'Accra' }],
        branches: [{ shopId: 'rtl-1', shopName: 'Accra Mall', town: 'Accra' }],
        defaultManualMode: true,
      }),
    )
    expect(verifierManualHtml).toContain('Assigned branches (1-tap select) · 1/7')
    expect(verifierManualHtml).toContain('Accra Mall (Accra)')
    expect(verifierManualHtml).toContain('Enter shop manually')
  })
})
