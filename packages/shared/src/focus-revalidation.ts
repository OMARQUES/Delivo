export type FocusRevalidationTarget = {
  addEventListener: (type: 'focus' | 'visibilitychange', listener: EventListener) => void
  removeEventListener: (type: 'focus' | 'visibilitychange', listener: EventListener) => void
}

/** Revalidate authoritative state after a background tab becomes usable again. */
export function installFocusRevalidation(
  refresh: () => void | Promise<void>,
  target: FocusRevalidationTarget,
  isVisible: () => boolean = () => typeof document === 'undefined' || document.visibilityState === 'visible',
): () => void {
  let scheduled = false
  const request = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      void refresh()
    })
  }
  const onFocus: EventListener = () => request()
  const onVisibility: EventListener = () => { if (isVisible()) request() }
  target.addEventListener('focus', onFocus)
  target.addEventListener('visibilitychange', onVisibility)
  return () => {
    target.removeEventListener('focus', onFocus)
    target.removeEventListener('visibilitychange', onVisibility)
  }
}
