import { existsSync, readFileSync, statSync } from 'node:fs'
import { Writable } from 'node:stream'
import vm from 'node:vm'
import { createElement } from 'react'
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function createStorage() {
  const map = new Map()
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    clear: () => map.clear(),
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

const localStore = createStorage()
const sessionStore = createStorage()

function setupWindow({
  pathname = '/',
  search = '',
  standalone = false,
  userAgent = 'Mozilla/5.0 (Linux; Android 14)',
  platform = 'Linux armv81',
  maxTouchPoints = 5,
} = {}) {
  const win = {
    location: {
      origin: 'https://workrecords.online',
      pathname,
      search,
      href: `https://workrecords.online${pathname}${search}`,
      reload: vi.fn(),
    },
    navigator: {
      standalone,
      userAgent,
      platform,
      maxTouchPoints,
      clipboard: { writeText: vi.fn(async () => {}) },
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

beforeEach(() => {
  localStore.clear()
  sessionStore.clear()
  setupWindow()
})

describe('1. Media Assets, WebVTT Captions, Service Worker Bypass', () => {
  it('ships valid mp4, jpg poster, and WebVTT captions in public/media/ without gitignoring them', () => {
    const mp4Url = new URL('../public/media/location-activation-tutorial.mp4', import.meta.url)
    const jpgUrl = new URL('../public/media/location-activation-tutorial.jpg', import.meta.url)
    const vttUrl = new URL('../public/media/location-activation-tutorial.vtt', import.meta.url)
    const gitignore = readFileSync(new URL('../.gitignore', import.meta.url), 'utf8')

    expect(existsSync(mp4Url)).toBe(true)
    expect(existsSync(jpgUrl)).toBe(true)
    expect(existsSync(vttUrl)).toBe(true)

    expect(statSync(mp4Url).size).toBe(8_723_591)
    expect(statSync(jpgUrl).size).toBe(197_710)

    const vtt = readFileSync(vttUrl, 'utf8')
    expect(/^WEBVTT\r?\n/.test(vtt)).toBe(true)

    const timingLines = vtt.split(/\r?\n/).filter((line) => line.includes('-->'))
    expect(timingLines.length).toBeGreaterThanOrEqual(20)
    for (const line of timingLines) {
      expect(line).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}\s+-->\s+\d{2}:\d{2}:\d{2}\.\d{3}$/)
      expect(line).not.toContain(',')
    }
    expect(vtt).toContain('For Android users,')
    expect(vtt).toContain('For iPhone users, open Settings,')
    expect(vtt).toContain('If your browser asks for location permission, select Allow.')

    expect(gitignore).not.toMatch(/public\/media/)
    expect(gitignore).not.toMatch(/\*\.mp4/)
  })


  it('does NOT precache .mp4 in sw.js and immediately bypasses Range requests and /media/* paths', async () => {
    const swCode = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
    const handlers = {}
    const precached = []

    const caches = {
      async open() {
        return {
          async addAll(urls) {
            precached.push(...urls)
          },
          async put() {},
          async match() {
            return undefined
          },
        }
      },
      async keys() { return [] },
      async delete() { return true },
      async match() { return undefined },
    }

    const self = {
      location: { origin: 'https://workrecords.online' },
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn() },
      addEventListener(type, fn) {
        handlers[type] = fn
      },
    }

    vm.runInNewContext(swCode, {
      self,
      caches,
      fetch: vi.fn(),
      URL,
      Headers,
      Response: { error: () => ({ ok: false, status: 0 }) },
    })

    let installPromise
    handlers.install({ waitUntil: (p) => { installPromise = p } })
    await installPromise
    expect(precached.some((u) => u.endsWith('.mp4') || u.startsWith('/media/'))).toBe(false)

    // 1. /media/* request bypasses SW respondWith completely
    const respondMedia = vi.fn()
    handlers.fetch({
      request: {
        method: 'GET',
        mode: 'no-cors',
        url: 'https://workrecords.online/media/location-activation-tutorial.mp4',
        headers: new Headers(),
      },
      respondWith: respondMedia,
      waitUntil: () => {},
    })
    expect(respondMedia).not.toHaveBeenCalled()

    // 2. Any HTTP Range request bypasses SW respondWith completely
    const respondRange = vi.fn()
    handlers.fetch({
      request: {
        method: 'GET',
        mode: 'cors',
        url: 'https://workrecords.online/assets/chunk.mp4',
        headers: new Headers({ Range: 'bytes=0-65535' }),
      },
      respondWith: respondRange,
      waitUntil: () => {},
    })
    expect(respondRange).not.toHaveBeenCalled()
  })
})

describe('2. <LocationTutorialVideo /> & <LocationTutorialModal />', () => {
  it('renders preload="none", playsInline, poster, captions <track>, and 4 chapter chips with Android/iPhone device badge', async () => {
    const src = readFileSync(new URL('../src/components/tracking/LocationTutorialVideo.jsx', import.meta.url), 'utf8')
    const dataSrc = readFileSync(new URL('../src/components/tracking/locationTutorialData.js', import.meta.url), 'utf8')
    expect(src).not.toContain('supabase')
    expect(dataSrc).not.toContain('supabase')

    const { LocationTutorialVideo, LocationTutorialModal } = await import('../src/components/tracking/LocationTutorialVideo.jsx')
    const { TUTORIAL_CHAPTERS } = await import('../src/components/tracking/locationTutorialData.js')
    expect(TUTORIAL_CHAPTERS.map((c) => [c.label, c.seconds])).toEqual([
      ['Overview', 0],
      ['Android', 6],
      ['iPhone', 24],
      ['Browser Allow', 42],
    ])

    // Android UA highlights Android chip
    const androidHtml = renderToStaticMarkup(
      createElement(LocationTutorialVideo, {
        userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36',
      }),
    )
    expect(androidHtml).toContain('preload="none"')
    expect(androidHtml).toContain('playsInline=""')
    expect(androidHtml).toContain('poster="/media/location-activation-tutorial.jpg"')
    expect(androidHtml).toContain('src="/media/location-activation-tutorial.mp4"')
    expect(androidHtml).toContain('src="/media/location-activation-tutorial.vtt"')
    expect(androidHtml).toContain('kind="captions"')
    expect(androidHtml).toContain('data-tutorial-device="android"')
    expect(androidHtml).toContain('Overview')
    expect(androidHtml).toContain('0:00')
    expect(androidHtml).toContain('Android')
    expect(androidHtml).toContain('0:06')
    expect(androidHtml).toContain('iPhone')
    expect(androidHtml).toContain('0:24')
    expect(androidHtml).toContain('Browser Allow')
    expect(androidHtml).toContain('0:42')
    expect(androidHtml).toContain('Your device')

    // iPhone UA highlights iPhone chip
    const iosHtml = renderToStaticMarkup(
      createElement(LocationTutorialVideo, {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15',
      }),
    )
    expect(iosHtml).toContain('data-tutorial-device="ios"')
    expect(iosHtml).toContain('Your device')

    // Desktop UA renders chips without false device badge
    const desktopHtml = renderToStaticMarkup(
      createElement(LocationTutorialVideo, {
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      }),
    )
    expect(desktopHtml).toContain('data-tutorial-device="other"')
    expect(desktopHtml).not.toContain('Your device')

    // Modal returns empty when closed so no hidden <video> pollutes DOM camera queries
    expect(renderToStaticMarkup(createElement(LocationTutorialModal, { open: false }))).toBe('')
    const openModalHtml = renderToStaticMarkup(createElement(LocationTutorialModal, { open: true }))
    expect(openModalHtml).toContain('role="dialog"')
    expect(openModalHtml).toContain('href="/location-guide"')
    expect(openModalHtml).toContain('preload="none"')
  })
})

describe('3. Worker Touchpoints Across Gate, /location-guide, Home, Check-In & Field Screens', () => {
  it('renders inline video toggle inside LocationGateModal and reveals <LocationTutorialVideo /> when expanded', async () => {
    const { default: LocationGateModal } = await import('../src/components/tracking/LocationGateModal.jsx')

    const collapsedHtml = renderToStaticMarkup(
      createElement(LocationGateModal, {
        open: true,
        mode: 'check-in',
        status: 'denied',
        staffId: 'RTL-0007',
      }),
    )
    expect(collapsedHtml).toContain('Watch 1-min Video: How to Turn On Location')
    expect(collapsedHtml).toContain('aria-expanded="false"')
    expect(collapsedHtml).not.toContain('<video')

    const expandedHtml = renderToStaticMarkup(
      createElement(LocationGateModal, {
        open: true,
        mode: 'mid-shift',
        status: 'unavailable',
        staffId: 'RTL-0007',
        defaultShowVideo: true,
      }),
    )
    expect(expandedHtml).toContain('Watch 1-min Video: How to Turn On Location')
    expect(expandedHtml).toContain('aria-expanded="true"')
    expect(expandedHtml).toContain('src="/media/location-activation-tutorial.mp4"')
    expect(expandedHtml).toContain('src="/media/location-activation-tutorial.vtt"')
  })

  it('routes /location-guide in both normal browser mode and installed standalone PWA mode', async () => {
    const { default: App } = await import('../src/App.jsx')

    setupWindow({ pathname: '/location-guide', standalone: false })
    const browserGuideHtml = await renderAsync(createElement(App))
    expect(browserGuideHtml).toContain('How to Turn On Phone Location')
    expect(browserGuideHtml).toContain('src="/media/location-activation-tutorial.mp4"')
    expect(browserGuideHtml).toContain('Android (Chrome) Checklist')
    expect(browserGuideHtml).toContain('iPhone (Safari / Chrome) Checklist')
    expect(browserGuideHtml).toContain('Copy guide link')
    expect(browserGuideHtml).toContain('Go to Attendance Check-In')

    // Installed standalone PWA must also render /location-guide (not redirect to kiosk Staff ID screen)
    setupWindow({ pathname: '/location-guide', standalone: true })
    const pwaGuideHtml = await renderAsync(createElement(App))
    expect(pwaGuideHtml).toContain('How to Turn On Phone Location')
    expect(pwaGuideHtml).toContain('Copy guide link')
    expect(pwaGuideHtml).not.toContain('Enter your Staff ID')
  })

  it('surfaces location setup help on Home.jsx without importing Supabase or registrationService', async () => {
    const homeSrc = readFileSync(new URL('../src/pages/Home.jsx', import.meta.url), 'utf8')
    const imports = homeSrc.split(/\r?\n/).filter((line) => line.trim().startsWith('import '))
    expect(imports.some((line) => line.includes('supabase') || line.includes('registrationService'))).toBe(false)

    const { default: Home } = await import('../src/pages/Home.jsx')
    const html = renderToStaticMarkup(createElement(Home, {}))
    expect(html).toContain('href="/location-guide"')
    expect(html).toContain('Need help turning on phone location?')
    expect(html).toContain('Watch the 1-minute setup video')
  })

  it('shows 1-min video trigger on personal-phone AttendanceCheckIn (!site?.pass) and hides it on stationary Workplace Display QR passes (site?.pass)', async () => {
    const { default: AttendanceCheckIn } = await import('../src/pages/AttendanceCheckIn.jsx')
    const { saveTrackingSession, clearTrackingSession } = await import('../src/services/visitService.js')
    const future = new Date(Date.now() + 3_600_000).toISOString()

    // 1. Personal phone Staff ID screen (!site?.pass)
    clearTrackingSession()
    const personalStaffIdHtml = renderToStaticMarkup(createElement(AttendanceCheckIn, {}))
    expect(personalStaffIdHtml).toContain('Enter your Staff ID')
    expect(personalStaffIdHtml).toContain('How to enable location (1-min video)')

    // 2. Personal phone Active Field Shift screen (!site?.pass)
    saveTrackingSession({
      type: 'check-in',
      staffId: 'RTL-0007',
      fullName: 'Kofi Boateng',
      trackingToken: 'tok-personal',
      trackingClosesAt: future,
      canRecordVisits: true,
    })
    const activeShiftHtml = renderToStaticMarkup(createElement(AttendanceCheckIn, {}))
    expect(activeShiftHtml).toContain('Active Field Shift')
    expect(activeShiftHtml).toContain('How to enable location (1-min video)')

    // 3. Stationary Workplace Display QR pass (site?.pass) -> NO phone tutorial clutter
    sessionStore.setItem('workforce:site-pass', JSON.stringify({
      pass: 'site-pass-xyz',
      siteName: 'Spintex Warehouse Display',
      companyId: 'retail',
      companyName: 'Retail',
      expiresAt: future,
    }))
    const stationaryHtml = renderToStaticMarkup(createElement(AttendanceCheckIn, {}))
    expect(stationaryHtml).toContain('Spintex Warehouse Display')
    expect(stationaryHtml).not.toContain('How to enable location (1-min video)')
  })

  it('includes 1-min location setup video trigger on VerifyCheck, RecordVisit, and SetShopLocation', () => {
    const verifySrc = readFileSync(new URL('../src/pages/VerifyCheck.jsx', import.meta.url), 'utf8')
    const visitSrc = readFileSync(new URL('../src/pages/RecordVisit.jsx', import.meta.url), 'utf8')
    const shopLocSrc = readFileSync(new URL('../src/pages/SetShopLocation.jsx', import.meta.url), 'utf8')

    for (const src of [verifySrc, visitSrc, shopLocSrc]) {
      expect(src).toContain('Watch 1-min location setup video')
      expect(src).toContain('LocationTutorialModal')
    }
  })
})
