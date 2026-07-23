/**
 * SEC-SESSIONS-01 multi-tab session coordinator.
 *
 * Each tab keeps its own in-memory session; this coordinator keeps tabs convergent
 * without any storage. A single Web Lock (when available) serializes refresh across
 * tabs so only one rotates the HttpOnly cookie at a time; a `BroadcastChannel` (when
 * available) propagates the refreshed in-memory access state, login and logout. Only
 * the minimal session response and categorical state are broadcast — never a refresh,
 * CSRF or step-up token. When neither primitive exists it falls back to per-tab
 * single-flight plus the backend's 5-second collision handling. No leader election,
 * IndexedDB, or service-worker refresh.
 */

export type CoordinatorRefreshOutcome<S> =
  | { status: 'refreshed'; state: S }
  | { status: 'concurrent' }
  | { status: 'unauthenticated' }

export interface BroadcastChannelLike {
  postMessage(message: unknown): void
  close?: () => void
  onmessage: ((event: { data: unknown }) => void) | null
}

export interface LockManagerLike {
  request(name: string, options: { mode: 'exclusive' }, callback: () => Promise<void>): Promise<void>
}

export type BrowserSessionCoordinatorDeps<S> = {
  channelName: string
  lockName: string
  /** Perform the actual refresh; apply the result to THIS tab's store, then return it. */
  requestRefresh: () => Promise<CoordinatorRefreshOutcome<S>>
  /** Apply session state broadcast by ANOTHER tab (null = that tab logged out/expired). */
  applyRemoteState: (state: S | null) => void
  /** Web Locks (navigator.locks) when supported. */
  locks?: LockManagerLike | undefined
  /** Factory for a BroadcastChannel when supported. */
  createChannel?: ((name: string) => BroadcastChannelLike) | undefined
  now?: () => number
  delay?: (ms: number) => Promise<void>
  /** Bounded wait for another tab's rotation before a single retry on REFRESH_CONCURRENT. */
  concurrentBackoffMs?: number
}

export type BrowserSessionCoordinator<S> = {
  open: () => void
  close: () => void
  refresh: () => Promise<boolean>
  broadcastLogin: (state: S) => void
  broadcastLogout: () => void
}

type Message<S> = { type: 'session'; state: S } | { type: 'logout' }

export function createBrowserSessionCoordinator<S>(
  deps: BrowserSessionCoordinatorDeps<S>,
): BrowserSessionCoordinator<S> {
  const now = deps.now ?? (() => Date.now())
  const delay = deps.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const backoffMs = deps.concurrentBackoffMs ?? 400
  let channel: BroadcastChannelLike | null = null
  let inFlight: Promise<boolean> | null = null
  let lastRemoteAt = 0

  function open() {
    if (channel || !deps.createChannel) return
    channel = deps.createChannel(deps.channelName)
    channel.onmessage = (event) => {
      const message = event.data as Message<S> | null
      if (!message || typeof message !== 'object') return
      if (message.type === 'session') {
        lastRemoteAt = now()
        deps.applyRemoteState(message.state)
      } else if (message.type === 'logout') {
        lastRemoteAt = now()
        deps.applyRemoteState(null)
      }
    }
  }

  function post(message: Message<S>) {
    channel?.postMessage(message)
  }

  async function withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!deps.locks?.request) return fn()
    let result!: T
    await deps.locks.request(deps.lockName, { mode: 'exclusive' }, async () => {
      result = await fn()
    })
    return result
  }

  async function runRefresh(allowConcurrentRetry: boolean): Promise<boolean> {
    const startedAt = now()
    const outcome = await deps.requestRefresh()
    if (outcome.status === 'refreshed') {
      post({ type: 'session', state: outcome.state })
      return true
    }
    if (outcome.status === 'unauthenticated') {
      post({ type: 'logout' })
      return false
    }
    // REFRESH_CONCURRENT: another tab is rotating. Wait a bounded interval; if that tab
    // broadcasts fresh state we are done, otherwise retry exactly once.
    if (allowConcurrentRetry) {
      await delay(backoffMs)
      if (lastRemoteAt > startedAt) return true
      return runRefresh(false)
    }
    return false
  }

  return {
    open,
    close() {
      channel?.close?.()
      channel = null
    },
    refresh() {
      if (inFlight) return inFlight
      inFlight = withLock(() => runRefresh(true)).finally(() => {
        inFlight = null
      })
      return inFlight
    },
    broadcastLogin(state: S) {
      post({ type: 'session', state })
    },
    broadcastLogout() {
      post({ type: 'logout' })
    },
  }
}
