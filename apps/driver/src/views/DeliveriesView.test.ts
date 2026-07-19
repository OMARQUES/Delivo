import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import DeliveriesView from './DeliveriesView.vue'
const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(async () => []))
const apiBlob = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Blob>>(async () => new Blob(['evidence'], { type: 'image/jpeg' })))
vi.mock('../lib/api', () => ({ api, apiBlob }))
beforeEach(() => { api.mockClear(); vi.stubEnv('VITE_DISABLE_POLLING', 'true') })
it('refreshes deliveries only for driver-deliveries', async () => {
  const wrapper = mount(DeliveriesView); await flushPromises(); expect(api).toHaveBeenCalledTimes(3)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-deliveries' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(6); wrapper.unmount()
})

it('loads return evidence by logical id and revokes object URLs on unmount', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockImplementation(async (path: string) => path.includes('scope=returns') ? [{
    id: 'order-1', storeName: 'Loja', storeAddressText: 'Rua A', returnPhotoCount: 1,
    returnEvidence: [descriptor], returnedAt: null, driverReturnedAt: null,
  }] : [])
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:driver-evidence')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(DeliveriesView)
  await flushPromises()

  expect(apiBlob).toHaveBeenCalledWith('/return-evidence/evidence-1')
  expect(createUrl).toHaveBeenCalled()
  wrapper.unmount()
  expect(revokeUrl).toHaveBeenCalledWith('blob:driver-evidence')
})
