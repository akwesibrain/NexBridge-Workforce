import { readFileSync } from 'node:fs'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const apiMock = vi.fn()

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

const localStore = createMemoryStorage()
const sessionStore = createMemoryStorage()

function setupWindow({ pathname = '/attendance', search = '', standalone = false } = {}) {
  const listeners = new Map()
  const nav = {
    onLine: true,
    standalone,
    userAgent: 'Mozilla/5.0 (Linux; Android 14)',
    platform: 'Linux armv81',
    maxTouchPoints: 5,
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
      pushState: vi.fn(),
      replaceState: vi.fn(),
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

beforeEach(() => {
  localStore.clear()
  sessionStore.clear()
  apiMock.mockReset()
  setupWindow()
})

describe('1. JobPosition quick roles & privileged-access copy polish', () => {
  it('renders all 6 QUICK_ROLES including Supervisor and shows the updated management access note', async () => {
    const { default: JobPosition } = await import('../src/components/registration/JobPosition.jsx')

    const expectedQuickRoles = [
      'Sales Representative',
      'Merchandiser',
      'Supervisor',
      'Warehouse Worker',
      'Driver',
      'Office Staff',
    ]

    const html = renderToStaticMarkup(
      createElement(JobPosition, {
        data: {
          companyId: 'retail',
          position: 'Supervisor',
          assignedShopIds: [],
          newShops: [],
        },
        onChange: vi.fn(),
        showErrors: false,
        onSubmit: vi.fn(),
      }),
    )

    for (const role of expectedQuickRoles) {
      expect(html).toContain(`>${role}</button>`)
    }
    // Supervisor is an active monitored field role with shop selection enabled
    expect(html).toMatch(/aria-pressed="true"[^>]*>Supervisor<\/button>/)
    expect(html).toContain('Shops you work at')

    // Updated bottom note never claims supervisor access cannot be self-assigned
    expect(html).toContain('Administrator, HR and management access cannot be self-assigned.')
    expect(html.toLowerCase()).not.toContain('supervisor access cannot be self-assigned')

    // Source comments also stay aligned with Supervisor self-registration
    const jobPositionSrc = readFileSync(
      new URL('../src/components/registration/JobPosition.jsx', import.meta.url),
      'utf8',
    )
    expect(jobPositionSrc).toContain('Privileged roles (administrator, HR, management, etc.)')
    expect(jobPositionSrc.toLowerCase()).not.toContain('administrator, hr, supervisor')
  })
})

describe('2. RegistrationReview role-switch branch display guard', () => {
  const baseRegistration = {
    companyId: 'retail',
    additionalCompanyIds: [],
    firstName: 'Ama',
    middleName: '',
    lastName: 'Mensah',
    phone: '0244123456',
    email: 'ama@example.com',
    address: 'Spintex Road, Accra',
    emergencyContactName: 'Kofi Mensah',
    emergencyContactPhone: '0208111222',
    paymentMethod: 'mobile-money',
    faceImage: 'data:image/jpeg;base64,abc123',
    position: 'Merchandiser',
    assignedShopId: 'rtl-melcom-spintex',
    assignedShopIds: ['rtl-melcom-spintex', 'rtl-accra-mall'],
    newShops: [{ shopName: 'China Mall Junction', area: 'Nungua', town: 'Accra', address: '' }],
    confirmed: true,
  }

  const editSteps = { company: 0, personal: 1, face: 2, position: 3 }

  beforeEach(async () => {
    const { loadPublicShops } = await import('../src/services/shopsService.js')
    apiMock.mockResolvedValueOnce({
      shops: [
        {
          shopId: 'rtl-melcom-spintex',
          companyId: 'retail',
          shopName: 'Melcom Spintex',
          town: 'Accra',
          area: 'Spintex',
          address: '',
        },
        {
          shopId: 'rtl-accra-mall',
          companyId: 'retail',
          shopName: 'Accra Mall Shoprite',
          town: 'Accra',
          area: 'Tetteh Quarshie',
          address: '',
        },
      ],
    })
    await loadPublicShops('retail')
  })

  it('displays selected branches for field roles (Sales Representative, Merchandiser, Supervisor)', async () => {
    const { default: RegistrationReview } = await import(
      '../src/components/registration/RegistrationReview.jsx'
    )

    for (const fieldRole of ['Sales Representative', 'Merchandiser', 'Supervisor']) {
      const html = renderToStaticMarkup(
        createElement(RegistrationReview, {
          data: { ...baseRegistration, position: fieldRole },
          editSteps,
          onEdit: vi.fn(),
          onToggleConfirm: vi.fn(),
          submitError: '',
        }),
      )
      expect(html).toContain(fieldRole)
      expect(html).toContain('Shops (3)')
      expect(html).toContain('Melcom Spintex')
      expect(html).toContain('Accra Mall Shoprite')
      expect(html).toContain('China Mall Junction, Nungua, Accra (new)')
    }
  })

  it('hides leftover assignedShopIds and newShops when position is switched to a non-field role (Warehouse Worker, Driver, Office Staff)', async () => {
    const { default: RegistrationReview } = await import(
      '../src/components/registration/RegistrationReview.jsx'
    )

    for (const nonFieldRole of ['Warehouse Worker', 'Driver', 'Office Staff']) {
      const html = renderToStaticMarkup(
        createElement(RegistrationReview, {
          data: { ...baseRegistration, position: nonFieldRole },
          editSteps,
          onEdit: vi.fn(),
          onToggleConfirm: vi.fn(),
          submitError: '',
        }),
      )
      expect(html).toContain(nonFieldRole)
      expect(html).not.toContain('Melcom Spintex')
      expect(html).not.toContain('Accra Mall Shoprite')
      expect(html).not.toContain('China Mall Junction')
      expect(html).not.toContain('Shops (')
      expect(html).not.toContain('>Shop<')
    }
  })
})

describe('3. AttendanceCheckIn STEP.success & verifiedBranchSummary fallback alignment', () => {
  it('supports branchShopName & branchDistanceM from POST /attendance/events as well as shopName & distanceM', async () => {
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')

    const baseEmployee = {
      staffId: 'RTL-0042',
      fullName: 'Kwame Asante',
      companyName: 'Retail',
    }
    const baseEvent = {
      id: 'evt-101',
      type: 'check-in',
      status: 'on-time',
      position: 'Supervisor',
      time: '2026-11-16T08:30:00.000Z',
    }

    // 1. Direct fallback from POST /attendance/events response (`branchShopName` + `branchDistanceM`)
    const eventsShapeHtml = renderToStaticMarkup(
      createElement(AttendanceCheckIn, {
        initialStep: 2,
        initialEmployee: baseEmployee,
        initialResult: {
          ...baseEvent,
          branchShopId: 'rtl-melcom-spintex',
          branchShopName: 'Melcom Spintex',
          branchDistanceM: 27.6,
        },
      }),
    )
    expect(eventsShapeHtml).toContain('Checked In')
    expect(eventsShapeHtml).toContain('Kwame Asante')
    expect(eventsShapeHtml).toContain('Supervisor')
    expect(eventsShapeHtml).toContain('Verified branch: Melcom Spintex (28m)')

    // 2. Preserves 0m distance (exact pin match)
    const zeroDistanceHtml = renderToStaticMarkup(
      createElement(AttendanceCheckIn, {
        initialStep: 2,
        initialEmployee: baseEmployee,
        initialResult: {
          ...baseEvent,
          branchShopId: 'rtl-accra-mall',
          branchShopName: 'Accra Mall',
          branchDistanceM: 0,
        },
      }),
    )
    expect(zeroDistanceHtml).toContain('Verified branch: Accra Mall (0m)')

    // 3. Supports legacy `shopName` / `distanceM` shape seamlessly
    const legacyShapeHtml = renderToStaticMarkup(
      createElement(AttendanceCheckIn, {
        initialStep: 2,
        initialEmployee: baseEmployee,
        initialResult: {
          ...baseEvent,
          shopName: 'Kumasi City Mall',
          distanceM: 58,
        },
      }),
    )
    expect(legacyShapeHtml).toContain('Verified branch: Kumasi City Mall (58m)')

    // 4. When branchVerification is verified but missing distance/name, falls back to result.branchShopName / result.branchDistanceM
    const mergedVerificationHtml = renderToStaticMarkup(
      createElement(AttendanceCheckIn, {
        initialStep: 2,
        initialEmployee: baseEmployee,
        initialBranchVerification: { status: 'verified', shopName: '', distanceM: undefined },
        initialResult: {
          ...baseEvent,
          branchShopName: 'Palace Mall Spintex',
          branchDistanceM: 21,
        },
      }),
    )
    expect(mergedVerificationHtml).toContain('Verified branch: Palace Mall Spintex (21m)')

    // 5. Does not render verified branch banner when no branch was verified (e.g. non-field worker or workplace QR check-in)
    const nonBranchHtml = renderToStaticMarkup(
      createElement(AttendanceCheckIn, {
        initialStep: 2,
        initialEmployee: baseEmployee,
        initialResult: baseEvent,
      }),
    )
    expect(nonBranchHtml).toContain('Checked In')
    expect(nonBranchHtml).not.toContain('Verified branch:')
  })
})
