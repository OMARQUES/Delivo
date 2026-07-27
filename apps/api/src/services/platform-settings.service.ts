import { eq } from 'drizzle-orm'
import {
  INCIDENT_TIMING_RANGES,
  type AppEnv,
  type IncidentTimingKey,
  resolveIncidentTimings,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import { platformSettingEvents, platformSettings } from '../db/schema'

export const PLATFORM_SETTINGS_ID = 'GLOBAL'
export const PLATFORM_SETTINGS_DEFAULTS = {
  storeAcceptanceTimeoutMinutes: 10,
  delayedCancellationMinutes: 90,
  amendmentResponseTimeoutMinutes: 10,
  returnRouteBonusPercent: 50,
  generalPoolPickupProofRequired: true,
} as const

export type PlatformSettings = typeof platformSettings.$inferSelect
type NumericSettingKey =
  | 'storeAcceptanceTimeoutMinutes'
  | 'delayedCancellationMinutes'
  | 'amendmentResponseTimeoutMinutes'
  | 'returnRouteBonusPercent'
type BooleanSettingKey = 'generalPoolPickupProofRequired'
/** OPS-EXCEPTIONS-01: nullable ADMIN incident-timer overrides (null clears to env default). */
type TimingSettingKey = IncidentTimingKey
const TIMING_SETTING_KEYS: readonly TimingSettingKey[] = [
  'itemClaimWindowMinutes',
  'incidentStoreResponseMinutes',
  'routeChangeResponseMinutes',
  'deliveryContactMinutes',
  'driverNoShowMinutes',
  'rescueSourceWaitMinutes',
]
export type PlatformSettingsPatch = Partial<
  Pick<PlatformSettings, NumericSettingKey | BooleanSettingKey | TimingSettingKey>
>

export class PlatformSettingsError extends Error {
  readonly status = 400
}

function isTimingKey(key: string): key is TimingSettingKey {
  return (TIMING_SETTING_KEYS as readonly string[]).includes(key)
}

function validate(key: keyof PlatformSettingsPatch, value: number | boolean | null): void {
  if (key === 'generalPoolPickupProofRequired') {
    if (typeof value !== 'boolean') throw new PlatformSettingsError(`${key} deve ser booleano`)
    return
  }
  if (isTimingKey(key)) {
    // null clears the override so the environment default applies again.
    if (value === null) return
    if (typeof value !== 'number' || !Number.isInteger(value)) throw new PlatformSettingsError(`${key} deve ser inteiro`)
    const [lo, hi] = INCIDENT_TIMING_RANGES[key]
    if (value < lo || value > hi) throw new PlatformSettingsError(`${key} deve estar entre ${lo} e ${hi}`)
    return
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new PlatformSettingsError(`${key} deve ser inteiro`)
  if (key === 'storeAcceptanceTimeoutMinutes' && (value < 1 || value > 180)) {
    throw new PlatformSettingsError(`${key} deve estar entre 1 e 180`)
  }
  if (key === 'delayedCancellationMinutes' && (value < 1 || value > 1440)) {
    throw new PlatformSettingsError(`${key} deve estar entre 1 e 1440`)
  }
  if (key === 'amendmentResponseTimeoutMinutes' && (value < 1 || value > 180)) {
    throw new PlatformSettingsError(`${key} deve estar entre 1 e 180`)
  }
  if (key === 'returnRouteBonusPercent' && (value < 0 || value > 100)) {
    throw new PlatformSettingsError(`${key} deve estar entre 0 e 100`)
  }
}

/**
 * OPS-EXCEPTIONS-01: effective incident timings. Reads the ADMIN global overrides from the
 * settings row and resolves the environment default where an override is unset (null).
 */
export function resolveIncidentSettings(settings: PlatformSettings, appEnv: AppEnv) {
  return resolveIncidentTimings(
    {
      itemClaimWindowMinutes: settings.itemClaimWindowMinutes,
      incidentStoreResponseMinutes: settings.incidentStoreResponseMinutes,
      routeChangeResponseMinutes: settings.routeChangeResponseMinutes,
      deliveryContactMinutes: settings.deliveryContactMinutes,
      driverNoShowMinutes: settings.driverNoShowMinutes,
      rescueSourceWaitMinutes: settings.rescueSourceWaitMinutes,
    },
    appEnv,
  )
}

export async function getPlatformSettings(db: Db | DbTransaction): Promise<PlatformSettings> {
  const [row] = await db.select().from(platformSettings).where(eq(platformSettings.id, PLATFORM_SETTINGS_ID)).limit(1)
  if (row) return row
  const [created] = await db.insert(platformSettings).values({ id: PLATFORM_SETTINGS_ID, ...PLATFORM_SETTINGS_DEFAULTS }).onConflictDoNothing().returning()
  if (created) return created
  const [existing] = await db.select().from(platformSettings).where(eq(platformSettings.id, PLATFORM_SETTINGS_ID)).limit(1)
  if (!existing) throw new Error('platform settings singleton missing')
  return existing
}

export async function updatePlatformSettings(
  db: Db,
  actorUserId: string,
  patch: PlatformSettingsPatch,
  requestId: string,
): Promise<PlatformSettings> {
  const keys = Object.keys(patch) as (keyof PlatformSettingsPatch)[]
  if (keys.length === 0) throw new PlatformSettingsError('Informe ao menos uma configuração')
  for (const key of keys) {
    const value = patch[key]
    if (value === undefined) continue
    validate(key, value as number | boolean | null)
  }
  return db.transaction(async (tx) => {
    let [current] = await tx.select().from(platformSettings).where(eq(platformSettings.id, PLATFORM_SETTINGS_ID)).for('update')
    if (!current) {
      ;[current] = await tx.insert(platformSettings).values({ id: PLATFORM_SETTINGS_ID, ...PLATFORM_SETTINGS_DEFAULTS }).returning()
    }
    if (!current) throw new Error('platform settings singleton missing')
    const changes = keys.filter((key) => patch[key] !== undefined && patch[key] !== current[key])
    if (changes.length === 0) return current
    const values = Object.fromEntries(changes.map((key) => [key, patch[key]])) as Partial<PlatformSettings>
    const [updated] = await tx.update(platformSettings).set({ ...values, updatedBy: actorUserId, updatedAt: new Date() }).where(eq(platformSettings.id, PLATFORM_SETTINGS_ID)).returning()
    if (!updated) throw new Error('platform settings update failed')
    await tx.insert(platformSettingEvents).values(changes.map((key) => ({
      key,
      previousValue: String(current[key]),
      newValue: String(patch[key]),
      actorUserId,
      requestId,
    })))
    return updated
  })
}
