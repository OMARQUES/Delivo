export const DEMO_STAGING_CONFIRMATION = 'SEED_DISPOSABLE_STAGING'

export function assertDemoSeedAllowed(env: Record<string, string | undefined>): void {
  const appEnv = env.APP_ENV?.trim() || 'local'
  if (appEnv === 'local') return
  if (appEnv !== 'staging') throw new Error('DEMO_SEED_ENV_FORBIDDEN')
  if (env.DEMO_STAGING_CONFIRM?.trim() !== DEMO_STAGING_CONFIRMATION) {
    throw new Error('DEMO_SEED_STAGING_CONFIRM_REQUIRED')
  }
}
