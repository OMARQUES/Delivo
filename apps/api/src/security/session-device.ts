import type { SessionBrowserFamily, SessionDeviceClass, SessionOsFamily } from '@delivery/shared'

export type SessionDevice = {
  browserFamily: SessionBrowserFamily
  osFamily: SessionOsFamily
  deviceClass: SessionDeviceClass
}

export const UNKNOWN_SESSION_DEVICE: SessionDevice = {
  browserFamily: 'UNKNOWN',
  osFamily: 'UNKNOWN',
  deviceClass: 'UNKNOWN',
}

// Categorical labels are already short; bound anyway so a future value can never leak length.
const LABEL_MAX = 32

function detectBrowser(ua: string): SessionBrowserFamily {
  if (/edg(a|ios|)\//.test(ua) || /\bedge\b/.test(ua)) return 'EDGE'
  if (/\bopr\//.test(ua) || /\bopera\b/.test(ua)) return 'OPERA'
  if (/firefox\//.test(ua) || /fxios\//.test(ua)) return 'FIREFOX'
  if (/chrome\//.test(ua) || /crios\//.test(ua) || /chromium\//.test(ua)) return 'CHROME'
  if (/safari\//.test(ua) || /\bversion\/\d/.test(ua)) return 'SAFARI'
  return 'OTHER'
}

function detectOs(ua: string): SessionOsFamily {
  if (/android/.test(ua)) return 'ANDROID'
  if (/iphone|ipad|ipod/.test(ua)) return 'IOS'
  if (/windows/.test(ua)) return 'WINDOWS'
  if (/mac os x|macintosh/.test(ua)) return 'MACOS'
  if (/linux|x11/.test(ua)) return 'LINUX'
  return 'OTHER'
}

function detectClass(ua: string, os: SessionOsFamily): SessionDeviceClass {
  if (/ipad/.test(ua)) return 'TABLET'
  if (/android/.test(ua)) return /mobile/.test(ua) ? 'MOBILE' : 'TABLET'
  if (/iphone|ipod/.test(ua)) return 'MOBILE'
  if (/mobile/.test(ua)) return 'MOBILE'
  if (os === 'WINDOWS' || os === 'MACOS' || os === 'LINUX') return 'DESKTOP'
  return 'UNKNOWN'
}

function bound<T extends string>(value: T): T {
  return value.slice(0, LABEL_MAX) as T
}

/**
 * SEC-SESSIONS-01: derive only allowlisted categorical device labels. The raw
 * User-Agent is never returned or stored; no fingerprinting dependency is used.
 */
export function normalizeSessionDevice(userAgent: string | null | undefined): SessionDevice {
  if (!userAgent || !userAgent.trim()) return { ...UNKNOWN_SESSION_DEVICE }
  const ua = userAgent.toLowerCase()
  const osFamily = detectOs(ua)
  return {
    browserFamily: bound(detectBrowser(ua)),
    osFamily: bound(osFamily),
    deviceClass: bound(detectClass(ua, osFamily)),
  }
}
