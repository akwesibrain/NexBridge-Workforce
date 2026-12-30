export const TUTORIAL_VIDEO_SRC = '/media/location-activation-tutorial.mp4'
export const TUTORIAL_POSTER_SRC = '/media/location-activation-tutorial.jpg'
export const TUTORIAL_CAPTIONS_SRC = '/media/location-activation-tutorial.vtt'

export const TUTORIAL_CHAPTERS = [
  { id: 'overview', label: 'Overview', timeLabel: '0:00', seconds: 0, device: null },
  { id: 'android', label: 'Android', timeLabel: '0:06', seconds: 6, device: 'android' },
  { id: 'iphone', label: 'iPhone', timeLabel: '0:24', seconds: 24, device: 'ios' },
  { id: 'browser', label: 'Browser Allow', timeLabel: '0:42', seconds: 42, device: null },
]

export function detectTutorialDevice(userAgent) {
  const ua = typeof userAgent === 'string'
    ? userAgent
    : (typeof navigator !== 'undefined' ? navigator.userAgent || '' : '')
  if (/android/i.test(ua)) return 'android'
  if (
    /iphone|ipad|ipod|ios/i.test(ua)
    || (typeof userAgent !== 'string'
      && typeof navigator !== 'undefined'
      && navigator.platform === 'MacIntel'
      && navigator.maxTouchPoints > 1)
  ) {
    return 'ios'
  }
  return null
}

export function chapterFromTime(currentTime) {
  for (let i = TUTORIAL_CHAPTERS.length - 1; i >= 0; i -= 1) {
    if (currentTime >= TUTORIAL_CHAPTERS[i].seconds) {
      return TUTORIAL_CHAPTERS[i].id
    }
  }
  return TUTORIAL_CHAPTERS[0].id
}
