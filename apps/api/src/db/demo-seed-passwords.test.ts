import { describe, expect, it } from 'vitest'
import type { PasswordHashConfig } from '../security/password-config'
import { verifyPassword } from '../lib/password'
import { hashDemoAccountPasswords } from './demo-seed-passwords'

const config: PasswordHashConfig = {
  pepperVersion: 'p1',
  pepper: new Uint8Array(32).fill(17),
  currentIterations: 1000,
  minimumAcceptedIterations: 1000,
  maximumAcceptedIterations: 2_000_000,
}

describe('hashDemoAccountPasswords', () => {
  it('precomputes one versioned hash per account for use before the seed transaction', async () => {
    const accounts = [
      { key: 'customer_a', password: 'customer-password' },
      { key: 'store_a', password: 'store-password-for-tests' },
    ]

    const hashes = await hashDemoAccountPasswords(accounts, config)

    expect([...hashes.keys()]).toEqual(['customer_a', 'store_a'])
    expect((await verifyPassword(accounts[0]!.password, hashes.get('customer_a')!, config)).valid).toBe(true)
    expect((await verifyPassword(accounts[1]!.password, hashes.get('store_a')!, config)).valid).toBe(true)
  })

  it('rejects duplicate account keys instead of silently reusing the wrong credential', async () => {
    await expect(hashDemoAccountPasswords([
      { key: 'customer_a', password: 'first-password' },
      { key: 'customer_a', password: 'second-password' },
    ], config)).rejects.toThrow('DEMO_ACCOUNT_KEY_DUPLICATE')
  })
})
