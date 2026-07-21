import { describe, expect, it } from 'vitest'
import {
  DEFAULT_OPERATIONAL_POLL_INTERVAL_MS,
  operationalPollingEnabled,
  operationalPollingIntervalMs,
} from './polling'

describe('operationalPollingEnabled', () => {
  it('keeps polling enabled by default and in explicit false configurations', () => {
    expect(operationalPollingEnabled(undefined)).toBe(true)
    expect(operationalPollingEnabled('false')).toBe(true)
  })

  it('disables polling only for an explicit true value', () => {
    expect(operationalPollingEnabled('true')).toBe(false)
    expect(operationalPollingEnabled(' TRUE ')).toBe(false)
  })
})

describe('operationalPollingIntervalMs', () => {
  it('uses the ten-second default for absent or blank configuration', () => {
    expect(DEFAULT_OPERATIONAL_POLL_INTERVAL_MS).toBe(10_000)
    expect(operationalPollingIntervalMs(undefined)).toBe(10_000)
    expect(operationalPollingIntervalMs('   ')).toBe(10_000)
  })

  it('accepts bounded integer milliseconds', () => {
    expect(operationalPollingIntervalMs('1000')).toBe(1_000)
    expect(operationalPollingIntervalMs(' 10000 ')).toBe(10_000)
    expect(operationalPollingIntervalMs('300000')).toBe(300_000)
  })

  it.each(['0', '-1', '999', '10000.5', '300001', 'abc', '9007199254740992'])(
    'rejects invalid configuration %s',
    (value) => {
      expect(() => operationalPollingIntervalMs(value)).toThrow(
        /invalid operational polling interval/i,
      )
    },
  )
})
