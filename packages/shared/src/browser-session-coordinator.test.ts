import { describe, expect, it, vi } from 'vitest'
import {
  createBrowserSessionCoordinator,
  type BroadcastChannelLike,
  type CoordinatorRefreshOutcome,
} from './browser-session-coordinator'

type State = { accessToken: string }

/** In-memory BroadcastChannel bus so multiple coordinators share messages. */
function makeBus() {
  const channels: FakeChannel[] = []
  class FakeChannel implements BroadcastChannelLike {
    onmessage: ((event: { data: unknown }) => void) | null = null
    closed = false
    constructor(readonly name: string) { channels.push(this) }
    postMessage(message: unknown) {
      for (const other of channels) {
        if (other !== this && !other.closed) other.onmessage?.({ data: message })
      }
    }
    close() { this.closed = true }
  }
  return { create: (name: string) => new FakeChannel(name) }
}

const immediateLocks = {
  async request(_n: string, _o: { mode: 'exclusive' }, cb: () => Promise<void>) { await cb() },
}

describe('createBrowserSessionCoordinator', () => {
  it('is single-flight per tab and broadcasts refreshed state to other tabs', async () => {
    const bus = makeBus()
    const applied: Array<State | null> = []
    const refresh = vi.fn<() => Promise<CoordinatorRefreshOutcome<State>>>(
      async () => ({ status: 'refreshed', state: { accessToken: 'acc-2' } }),
    )
    const tabA = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'web-refresh', requestRefresh: refresh,
      applyRemoteState: () => {}, locks: immediateLocks, createChannel: bus.create,
    })
    const tabB = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'web-refresh', requestRefresh: async () => ({ status: 'concurrent' }),
      applyRemoteState: (s) => applied.push(s), locks: immediateLocks, createChannel: bus.create,
    })
    tabA.open(); tabB.open()

    const [a, b, c] = await Promise.all([tabA.refresh(), tabA.refresh(), tabA.refresh()])
    expect([a, b, c]).toEqual([true, true, true])
    expect(refresh).toHaveBeenCalledTimes(1) // single-flight
    expect(applied.at(-1)).toEqual({ accessToken: 'acc-2' }) // tab B received the broadcast
  })

  it('broadcasts logout and applies it in other tabs', async () => {
    const bus = makeBus()
    const applied: Array<State | null> = []
    const tabA = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'l', requestRefresh: async () => ({ status: 'unauthenticated' }),
      applyRemoteState: () => {}, createChannel: bus.create,
    })
    const tabB = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'l', requestRefresh: async () => ({ status: 'concurrent' }),
      applyRemoteState: (s) => applied.push(s), createChannel: bus.create,
    })
    tabA.open(); tabB.open()
    tabA.broadcastLogout()
    expect(applied.at(-1)).toBeNull()
  })

  it('does not treat a logout broadcast as a refreshed session while waiting for the lock', async () => {
    const bus = makeBus()
    const refresh = vi.fn<() => Promise<CoordinatorRefreshOutcome<State>>>(async () => ({ status: 'unavailable' }))
    const other = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'web-refresh', requestRefresh: async () => ({ status: 'concurrent' }),
      applyRemoteState: () => {}, createChannel: bus.create,
    })
    const tab = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'web-refresh', requestRefresh: refresh, applyRemoteState: () => {},
      createChannel: bus.create,
      locks: { async request(_name, _options, callback) { other.broadcastLogout(); await callback() } },
    })
    tab.open(); other.open()

    expect(await tab.refresh()).toBe(false)
    expect(refresh).toHaveBeenCalledOnce()
  })

  it('on REFRESH_CONCURRENT waits then adopts another tab broadcast without retrying', async () => {
    const bus = makeBus()
    let delayResolve: (() => void) | null = null
    const refresh = vi.fn<() => Promise<CoordinatorRefreshOutcome<State>>>(async () => ({ status: 'concurrent' }))
    const tab = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'l', requestRefresh: refresh, applyRemoteState: () => {},
      locks: immediateLocks, createChannel: bus.create,
      delay: () => new Promise<void>((resolve) => { delayResolve = resolve }),
    })
    const other = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'l', requestRefresh: async () => ({ status: 'concurrent' }),
      applyRemoteState: () => {}, createChannel: bus.create,
    })
    tab.open(); other.open()

    const pending = tab.refresh()
    // Let the refresh reach the bounded wait, then have another tab broadcast fresh state.
    await vi.waitFor(() => expect(delayResolve).toBeTypeOf('function'))
    other.broadcastLogin({ accessToken: 'from-other' })
    delayResolve!()
    expect(await pending).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1) // adopted the broadcast, no retry
  })

  it('under the lock, adopts a session another tab published while waiting, without refreshing', async () => {
    const bus = makeBus()
    let clock = 0
    const now = () => (clock += 1) // strictly increasing so requestedAt < the later broadcast
    const refresh = vi.fn<() => Promise<CoordinatorRefreshOutcome<State>>>(
      async () => ({ status: 'refreshed', state: { accessToken: 'self' } }),
    )
    const other = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'web-refresh', requestRefresh: async () => ({ status: 'concurrent' }),
      applyRemoteState: () => {}, createChannel: bus.create,
    })
    const tab = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'web-refresh', requestRefresh: refresh, applyRemoteState: () => {},
      createChannel: bus.create, now,
      // Simulate the sibling tab publishing fresh state while we were queued for the lock.
      locks: { async request(_n, _o, cb) { other.broadcastLogin({ accessToken: 'from-other' }); await cb() } },
    })
    tab.open(); other.open()

    expect(await tab.refresh()).toBe(true)
    expect(refresh).not.toHaveBeenCalled() // adopted the sibling's broadcast; no redundant rotation
  })

  it('on REFRESH_CONCURRENT with no broadcast retries exactly once', async () => {
    const outcomes: CoordinatorRefreshOutcome<State>[] = [
      { status: 'concurrent' },
      { status: 'refreshed', state: { accessToken: 'acc-retry' } },
    ]
    const refresh = vi.fn(async () => outcomes.shift()!)
    const tab = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'l', requestRefresh: refresh, applyRemoteState: () => {},
      locks: immediateLocks, delay: async () => {},
    })
    expect(await tab.refresh()).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('works without Web Locks or BroadcastChannel (fallback to per-tab single-flight)', async () => {
    const refresh = vi.fn<() => Promise<CoordinatorRefreshOutcome<State>>>(
      async () => ({ status: 'refreshed', state: { accessToken: 'acc' } }),
    )
    const tab = createBrowserSessionCoordinator<State>({
      channelName: 'web', lockName: 'l', requestRefresh: refresh, applyRemoteState: () => {},
    })
    tab.open() // no channel factory → no-op
    expect(await tab.refresh()).toBe(true)
    expect(refresh).toHaveBeenCalledTimes(1)
  })
})
