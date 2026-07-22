import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import DeliveriesView from './DeliveriesView.vue'
const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(async () => []))
const apiBlob = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Blob>>(async () => new Blob(['evidence'], { type: 'image/jpeg' })))
vi.mock('../lib/api', () => ({ api, apiBlob }))
beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations'
    ? { active: [], returns: [] }
    : [])
  apiBlob.mockReset()
  apiBlob.mockResolvedValue(new Blob(['evidence'], { type: 'image/jpeg' }))
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
})
it('loads hot active+returns once and refreshes for deliveries and conversation badges', async () => {
  const wrapper = mount(DeliveriesView); await flushPromises(); expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/driver/deliveries/operations')
  expect(api.mock.calls.some(([path]) => path.includes('scope=done'))).toBe(false)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-deliveries' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-offers' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'order-conversations' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(3); wrapper.unmount()
})

it('loads completed history lazily only when its disclosure opens', async () => {
  const wrapper = mount(DeliveriesView); await flushPromises()
  expect(api.mock.calls.some(([path]) => path.includes('scope=done'))).toBe(false)
  const details = wrapper.get('details')
  ;(details.element as HTMLDetailsElement).open = true
  await details.trigger('toggle')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/deliveries?scope=done')
  wrapper.unmount()
})

it('loads return evidence by logical id and revokes object URLs on unmount', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations' ? {
    active: [],
    returns: [{
      id: 'order-1', storeName: 'Loja', storeAddressText: 'Rua A', returnPhotoCount: 1,
      returnEvidence: [descriptor], returnedAt: null, driverReturnedAt: null,
    }],
  } : [])
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:driver-evidence')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(DeliveriesView)
  await flushPromises()

  expect(apiBlob).toHaveBeenCalledWith('/return-evidence/evidence-1')
  expect(createUrl).toHaveBeenCalled()
  wrapper.unmount()
  expect(revokeUrl).toHaveBeenCalledWith('blob:driver-evidence')
})

it('revokes an object URL created after the view unmounts during an in-flight read', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations' ? {
    active: [],
    returns: [{
      id: 'order-1', storeName: 'Loja', storeAddressText: 'Rua A', returnPhotoCount: 1,
      returnEvidence: [descriptor], returnedAt: null, driverReturnedAt: null,
    }],
  } : [])
  let resolveBlob!: (blob: Blob) => void
  apiBlob.mockReturnValueOnce(new Promise((resolve) => { resolveBlob = resolve }))
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:driver-late')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(DeliveriesView)
  await flushPromises()
  wrapper.unmount()
  resolveBlob(new Blob(['evidence'], { type: 'image/jpeg' }))
  await flushPromises()

  expect(createUrl).toHaveBeenCalled()
  expect(revokeUrl).toHaveBeenCalledWith('blob:driver-late')
})
