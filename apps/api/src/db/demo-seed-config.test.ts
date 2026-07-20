import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEMO_OPENING_HOURS, parseDemoAccounts } from './demo-seed-config'
import { assertDemoResetAllowed, clearLocalDemoR2 } from './demo-reset'

const temporaryRoots: string[] = []

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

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

  it('removes only the local R2 state and preserves sibling Wrangler state', async () => {
    const apiRoot = await mkdtemp(join(tmpdir(), 'delivery-demo-reset-'))
    temporaryRoots.push(apiRoot)
    const r2File = join(apiRoot, '.wrangler', 'state', 'v3', 'r2', 'bucket.sqlite')
    const cacheFile = join(apiRoot, '.wrangler', 'state', 'v3', 'cache', 'cache.sqlite')
    await mkdir(join(r2File, '..'), { recursive: true })
    await mkdir(join(cacheFile, '..'), { recursive: true })
    await writeFile(r2File, 'r2')
    await writeFile(cacheFile, 'cache')

    await clearLocalDemoR2(apiRoot)

    await expect(access(r2File)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(cacheFile, 'utf8')).resolves.toBe('cache')
  })

  it('succeeds when local R2 state is already absent', async () => {
    const apiRoot = await mkdtemp(join(tmpdir(), 'delivery-demo-reset-'))
    temporaryRoots.push(apiRoot)

    await expect(clearLocalDemoR2(apiRoot)).resolves.toBeUndefined()
  })
})

describe('demo store hours', () => {
  it('opens every day all day', () => {
    expect(DEMO_OPENING_HOURS).toEqual(Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })))
  })
})
