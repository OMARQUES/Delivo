import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import AvailableView from './AvailableView.vue'
const api = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', () => ({ api }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
beforeEach(() => {
  vi.stubEnv('VITE_DISABLE_POLLING', 'true'); api.mockReset()
  api.mockResolvedValue({ available: true, inShift: false, orders: [], batches: [] })
})
it('refreshes opportunities in one read only for driver-offers', async () => {
  const wrapper = mount(AvailableView); await flushPromises(); expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/driver/opportunities')
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-offers' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-deliveries' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2); wrapper.unmount()
})
