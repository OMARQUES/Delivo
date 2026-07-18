/** Polling stays enabled unless a local/manual smoke explicitly disables it. */
export function operationalPollingEnabled(disabledValue: string | undefined): boolean {
  return disabledValue?.trim().toLowerCase() !== 'true'
}
