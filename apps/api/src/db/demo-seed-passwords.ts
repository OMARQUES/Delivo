import { hashPassword } from '../lib/password'
import type { PasswordHashConfig } from '../security/password-config'

type DemoCredential = Readonly<{ key: string; password: string }>

/** Precomputa hashes sequencialmente antes da transação longa do seed. */
export async function hashDemoAccountPasswords(
  accounts: readonly DemoCredential[],
  config: PasswordHashConfig,
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>()
  for (const account of accounts) {
    if (hashes.has(account.key)) throw new Error('DEMO_ACCOUNT_KEY_DUPLICATE')
    hashes.set(account.key, await hashPassword(account.password, config))
  }
  return hashes
}
