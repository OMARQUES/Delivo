import { rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEMO_RESET_CONFIRMATION = 'RESET_LOCAL_DEMO'

const DEFAULT_API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

export function assertDemoResetAllowed(env: Record<string, string | undefined>): void {
  if ((env.APP_ENV?.trim() || 'local') !== 'local') throw new Error('DEMO_RESET_LOCAL_ONLY')
  if (env.DEMO_RESET_CONFIRM?.trim() !== DEMO_RESET_CONFIRMATION) throw new Error('DEMO_RESET_CONFIRM_REQUIRED')
}

export async function clearLocalDemoR2(apiRoot = DEFAULT_API_ROOT): Promise<void> {
  const localR2Path = resolve(apiRoot, '.wrangler', 'state', 'v3', 'r2')
  await rm(localR2Path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 })
}
