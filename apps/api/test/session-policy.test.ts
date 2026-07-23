import { describe, expect, it } from 'vitest'
import { clientAllowsRole, sessionPolicy } from '../src/security/session-policy'
import { normalizeSessionDevice } from '../src/security/session-device'

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

describe('sessionPolicy', () => {
  it('resolves the frozen role/client policy matrix', () => {
    expect(sessionPolicy('CUSTOMER', 'WEB')).toEqual({ cap: 5, idleMs: 7 * DAY, absoluteMs: 30 * DAY })
    expect(sessionPolicy('DRIVER', 'DRIVER_WEB')).toEqual({ cap: 1, idleMs: 7 * DAY, absoluteMs: 30 * DAY })
    expect(sessionPolicy('STORE', 'WEB')).toEqual({ cap: 3, idleMs: 72 * HOUR, absoluteMs: 14 * DAY })
    expect(sessionPolicy('ADMIN', 'WEB')).toEqual({ cap: 2, idleMs: 12 * HOUR, absoluteMs: 12 * HOUR })
  })

  it('makes Admin idle equal its absolute expiry', () => {
    const policy = sessionPolicy('ADMIN', 'WEB')
    expect(policy.idleMs).toBe(policy.absoluteMs)
  })

  it('throws on impossible role/client pairs', () => {
    expect(() => sessionPolicy('DRIVER', 'WEB')).toThrow()
    expect(() => sessionPolicy('CUSTOMER', 'DRIVER_WEB')).toThrow()
    expect(() => sessionPolicy('STORE', 'DRIVER_WEB')).toThrow()
    expect(() => sessionPolicy('ADMIN', 'DRIVER_WEB')).toThrow()
  })
})

describe('clientAllowsRole', () => {
  it('binds WEB to browser roles and DRIVER_WEB to drivers only', () => {
    expect(clientAllowsRole('WEB', 'CUSTOMER')).toBe(true)
    expect(clientAllowsRole('WEB', 'STORE')).toBe(true)
    expect(clientAllowsRole('WEB', 'ADMIN')).toBe(true)
    expect(clientAllowsRole('WEB', 'DRIVER')).toBe(false)
    expect(clientAllowsRole('DRIVER_WEB', 'DRIVER')).toBe(true)
    expect(clientAllowsRole('DRIVER_WEB', 'CUSTOMER')).toBe(false)
    expect(clientAllowsRole('DRIVER_WEB', 'STORE')).toBe(false)
    expect(clientAllowsRole('DRIVER_WEB', 'ADMIN')).toBe(false)
  })
})

describe('normalizeSessionDevice', () => {
  it('returns UNKNOWN triple for missing or blank agents', () => {
    for (const ua of [undefined, null, '', '   ']) {
      expect(normalizeSessionDevice(ua)).toEqual({
        browserFamily: 'UNKNOWN',
        osFamily: 'UNKNOWN',
        deviceClass: 'UNKNOWN',
      })
    }
  })

  it('classifies representative desktop and mobile agents', () => {
    expect(normalizeSessionDevice(
      'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
    )).toEqual({ browserFamily: 'CHROME', osFamily: 'ANDROID', deviceClass: 'MOBILE' })

    expect(normalizeSessionDevice(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    )).toEqual({ browserFamily: 'SAFARI', osFamily: 'IOS', deviceClass: 'MOBILE' })

    expect(normalizeSessionDevice(
      'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    )).toEqual({ browserFamily: 'SAFARI', osFamily: 'IOS', deviceClass: 'TABLET' })

    expect(normalizeSessionDevice(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0',
    )).toEqual({ browserFamily: 'FIREFOX', osFamily: 'WINDOWS', deviceClass: 'DESKTOP' })

    expect(normalizeSessionDevice(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 Edg/120.0.0.0',
    )).toEqual({ browserFamily: 'EDGE', osFamily: 'WINDOWS', deviceClass: 'DESKTOP' })

    expect(normalizeSessionDevice(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 OPR/106.0.0.0',
    )).toEqual({ browserFamily: 'OPERA', osFamily: 'MACOS', deviceClass: 'DESKTOP' })

    expect(normalizeSessionDevice(
      'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    )).toEqual({ browserFamily: 'CHROME', osFamily: 'ANDROID', deviceClass: 'TABLET' })

    expect(normalizeSessionDevice(
      'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0',
    )).toEqual({ browserFamily: 'FIREFOX', osFamily: 'LINUX', deviceClass: 'DESKTOP' })
  })

  it('never echoes raw agent text for spoofed, oversized, or unknown agents', () => {
    const spoof = normalizeSessionDevice('<script>alert(1)</script> Chrome/120.0.0.0')
    expect(spoof.browserFamily).toBe('CHROME')
    expect(JSON.stringify(spoof)).not.toContain('<script>')

    const oversized = normalizeSessionDevice('A'.repeat(10_000))
    for (const value of Object.values(oversized)) {
      expect(value.length).toBeLessThanOrEqual(32)
    }

    const unknown = normalizeSessionDevice('totally-unrecognized-agent-string')
    expect(unknown.browserFamily).toBe('OTHER')
    expect(unknown.osFamily).toBe('OTHER')
    expect(unknown.deviceClass).toBe('UNKNOWN')
  })
})
