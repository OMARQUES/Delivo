import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import StoreOrdersView from './StoreOrdersView.vue'

const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(async () => []))
const apiBlob = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Blob>>(async () => new Blob(['evidence'], { type: 'image/jpeg' })))
vi.mock('../../lib/api', () => ({ api, apiBlob }))

beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  api.mockResolvedValue([])
  apiBlob.mockReset()
  apiBlob.mockResolvedValue(new Blob(['evidence'], { type: 'image/jpeg' }))
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
})

it('coalesces a Store order push burst into one active and one trailing refresh', async () => {
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(5)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(15)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-drivers' } }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(15)
  wrapper.unmount()
})

it('loads return evidence by logical id and revokes object URLs on unmount', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockImplementation(async (path: string) => path.includes('scope=returns') ? [{
    id: 'order-1', customerName: 'Cliente', totalCents: 1000,
    returnPendingAt: '2026-07-19T12:00:00Z', driverReturnedAt: null, returnEvidence: [descriptor],
  }] : [])
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:store-evidence')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(StoreOrdersView)
  await flushPromises()

  expect(apiBlob).toHaveBeenCalledWith('/return-evidence/evidence-1')
  expect(createUrl).toHaveBeenCalled()
  wrapper.unmount()
  expect(revokeUrl).toHaveBeenCalledWith('blob:store-evidence')
})

it('revokes a private evidence URL when the descriptor leaves the refreshed list', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockImplementation(async (path: string) => path.includes('scope=returns') ? [{
    id: 'order-1', customerName: 'Cliente', totalCents: 1000,
    returnPendingAt: '2026-07-19T12:00:00Z', driverReturnedAt: null, returnEvidence: [descriptor],
  }] : [])
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:store-stale')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const wrapper = mount(StoreOrdersView)
  await flushPromises()

  api.mockResolvedValue([])
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()

  expect(revokeUrl).toHaveBeenCalledWith('blob:store-stale')
  wrapper.unmount()
})
