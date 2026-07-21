/** Polling stays enabled unless a local/manual smoke explicitly disables it. */
export function operationalPollingEnabled(disabledValue: string | undefined): boolean {
  return disabledValue?.trim().toLowerCase() !== 'true'
}

export const DEFAULT_OPERATIONAL_POLL_INTERVAL_MS = 10_000
export const MIN_OPERATIONAL_POLL_INTERVAL_MS = 1_000
export const MAX_OPERATIONAL_POLL_INTERVAL_MS = 300_000

export function operationalPollingIntervalMs(value: string | undefined): number {
  const normalized = value?.trim()
  if (!normalized) return DEFAULT_OPERATIONAL_POLL_INTERVAL_MS

  if (!/^\d+$/.test(normalized)) {
    throw new Error('Invalid operational polling interval')
  }

  const interval = Number(normalized)
  if (!Number.isSafeInteger(interval)
    || interval < MIN_OPERATIONAL_POLL_INTERVAL_MS
    || interval > MAX_OPERATIONAL_POLL_INTERVAL_MS) {
    throw new Error('Invalid operational polling interval')
  }

  return interval
}
