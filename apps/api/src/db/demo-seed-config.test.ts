import { describe, expect, it } from 'vitest'
import { DEMO_OPENING_HOURS, parseDemoAccounts } from './demo-seed-config'
import { assertDemoResetAllowed } from './demo-reset'
import { assertDemoSeedAllowed } from './demo-seed-guard'

describe('parseDemoAccounts', () => {
  it('parses the local credentials table and rejects duplicates', () => {
    const markdown = `
| key | role | email | password | name | phone |
| --- | --- | --- | --- | --- | --- |
| admin | ADMIN | admin@demo.local | AdminPass123! | Demo Admin | |
| customer_a | CUSTOMER | customer.a@demo.local | CustomerPass123! | Customer A | 44999990001 |
`

    expect(parseDemoAccounts(markdown)).toEqual([
      { key: 'admin', role: 'ADMIN', email: 'admin@demo.local', password: 'AdminPass123!', name: 'Demo Admin', phone: null },
      { key: 'customer_a', role: 'CUSTOMER', email: 'customer.a@demo.local', password: 'CustomerPass123!', name: 'Customer A', phone: '44999990001' },
    ])

    expect(() => parseDemoAccounts(markdown.replace('customer_a', 'admin'))).toThrow(/duplicate demo account key/i)
  })

  it('rejects malformed or unsupported account rows', () => {
    expect(() => parseDemoAccounts('| key | role | email | password | name | phone |\n|---|---|---|---|---|---|\n| x | HACKER | x@demo.local | pass | X | |')).toThrow(/unsupported demo role/i)
    expect(() => parseDemoAccounts('not a credentials table')).toThrow(/demo credentials table/i)
  })
})

describe('demo reset safety', () => {
  it('requires local environment and exact confirmation', () => {
    expect(() => assertDemoResetAllowed({ APP_ENV: 'staging', DEMO_RESET_CONFIRM: 'RESET_LOCAL_DEMO' })).toThrow('DEMO_RESET_LOCAL_ONLY')
    expect(() => assertDemoResetAllowed({ APP_ENV: 'local', DEMO_RESET_CONFIRM: '' })).toThrow('DEMO_RESET_CONFIRM_REQUIRED')
    expect(() => assertDemoResetAllowed({ APP_ENV: 'local', DEMO_RESET_CONFIRM: 'RESET_LOCAL_DEMO' })).not.toThrow()
  })
})

describe('demo seed safety', () => {
  it('allows disposable staging only with the exact confirmation', () => {
    expect(() => assertDemoSeedAllowed({ APP_ENV: 'local' })).not.toThrow()
    expect(() => assertDemoSeedAllowed({ APP_ENV: 'staging' })).toThrow('DEMO_SEED_STAGING_CONFIRM_REQUIRED')
    expect(() => assertDemoSeedAllowed({
      APP_ENV: 'staging',
      DEMO_STAGING_CONFIRM: 'SEED_DISPOSABLE_STAGING',
    })).not.toThrow()
    expect(() => assertDemoSeedAllowed({
      APP_ENV: 'production',
      DEMO_STAGING_CONFIRM: 'SEED_DISPOSABLE_STAGING',
    })).toThrow('DEMO_SEED_ENV_FORBIDDEN')
  })
})

describe('demo store hours', () => {
  it('opens every day all day', () => {
    expect(DEMO_OPENING_HOURS).toEqual(Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })))
  })
})
