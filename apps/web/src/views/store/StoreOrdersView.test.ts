import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import StoreOrdersView from './StoreOrdersView.vue'

type Operations = { active: unknown[]; returns: unknown[]; batches: unknown[]; shifts: unknown[] }

const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>())
const apiBlob = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Blob>>(async () => new Blob(['evidence'], { type: 'image/jpeg' })))
const pushMock = vi.hoisted(() => ({
  value: 'healthy' as 'healthy' | 'unhealthy' | 'unknown',
  listeners: new Set<(state: string) => void>(),
}))
const ops = vi.hoisted(() => ({ current: { active: [], returns: [], batches: [], shifts: [] } as Operations, done: [] as unknown[] }))

vi.mock('../../lib/api', () => ({ api, apiBlob }))
vi.mock('../../lib/push', () => ({
  webPushFor: () => ({
    health: () => pushMock.value,
    subscribeHealth: (listener: (state: string) => void) => {
      pushMock.listeners.add(listener)
      listener(pushMock.value)
      return () => pushMock.listeners.delete(listener)
    },
  }),
}))

function setPushHealth(next: 'healthy' | 'unhealthy' | 'unknown') {
  pushMock.value = next
  for (const listener of [...pushMock.listeners]) listener(next)
}

function wireApi() {
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/operations') return ops.current
    if (path.startsWith('/store/me/orders?scope=done')) return ops.done
    if (path.startsWith('/store/me/orders/')) return { id: 'detail', items: [], events: [] }
    return {}
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  ops.current = { active: [], returns: [], batches: [], shifts: [] }
  ops.done = []
  wireApi()
  apiBlob.mockReset()
  apiBlob.mockResolvedValue(new Blob(['evidence'], { type: 'image/jpeg' }))
  pushMock.value = 'healthy'
  pushMock.listeners.clear()
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
})

afterEach(() => vi.useRealTimers())

it('renders from one operational snapshot and coalesces a push burst into one active and one trailing refresh', async () => {
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/store/me/operations')
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(3)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-drivers' } }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(3)
  wrapper.unmount()
})

it('loads completed history lazily only when its disclosure opens', async () => {
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  expect(api.mock.calls.some(([path]) => path.includes('scope=done'))).toBe(false)

  const details = wrapper.get('details')
  ;(details.element as HTMLDetailsElement).open = true
  await details.trigger('toggle')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/store/me/orders?scope=done')
  wrapper.unmount()
})

it('loads return evidence by logical id and revokes object URLs on unmount', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  ops.current = {
    active: [], batches: [], shifts: [],
    returns: [{
      id: 'order-1', customerName: 'Cliente', totalCents: 1000,
      returnPendingAt: '2026-07-19T12:00:00Z', driverReturnedAt: null, returnEvidence: [descriptor],
    }],
  }
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:store-evidence')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(StoreOrdersView)
  await flushPromises()

  expect(apiBlob).toHaveBeenCalledWith('/return-evidence/evidence-1')
  expect(createUrl).toHaveBeenCalled()
  wrapper.unmount()
  expect(revokeUrl).toHaveBeenCalledWith('blob:store-evidence')
})

it('revokes a private evidence URL when the descriptor leaves the refreshed snapshot', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  ops.current = {
    active: [], batches: [], shifts: [],
    returns: [{
      id: 'order-1', customerName: 'Cliente', totalCents: 1000,
      returnPendingAt: '2026-07-19T12:00:00Z', driverReturnedAt: null, returnEvidence: [descriptor],
    }],
  }
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:store-stale')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const wrapper = mount(StoreOrdersView)
  await flushPromises()

  ops.current = { active: [], returns: [], batches: [], shifts: [] }
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()

  expect(revokeUrl).toHaveBeenCalledWith('blob:store-stale')
  wrapper.unmount()
})

it('runs no timer-backed refresh while Push is healthy and the page is visible', async () => {
  vi.stubEnv('VITE_DISABLE_POLLING', 'false')
  vi.stubEnv('VITE_OPERATIONAL_POLL_INTERVAL_MS', '60000')
  setPushHealth('healthy')
  vi.useFakeTimers()
  const wrapper = mount(StoreOrdersView)
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(180_000)
  expect(api).toHaveBeenCalledTimes(1)
  wrapper.unmount()
})

it('polls the snapshot once per interval only while Push is unhealthy and visible', async () => {
  vi.stubEnv('VITE_DISABLE_POLLING', 'false')
  vi.stubEnv('VITE_OPERATIONAL_POLL_INTERVAL_MS', '60000')
  setPushHealth('unhealthy')
  vi.useFakeTimers()
  const wrapper = mount(StoreOrdersView)
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(3)
  setPushHealth('healthy')
  await vi.advanceTimersByTimeAsync(180_000)
  expect(api).toHaveBeenCalledTimes(3)
  wrapper.unmount()
})
