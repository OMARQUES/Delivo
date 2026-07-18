import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import AvailableView from './AvailableView.vue'
const api = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', () => ({ api }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))
beforeEach(() => {
  vi.stubEnv('VITE_DISABLE_POLLING', 'true'); api.mockReset()
  api.mockResolvedValueOnce({ isAvailable: true }).mockResolvedValueOnce(null).mockResolvedValueOnce([]).mockResolvedValueOnce([])
})
it('refreshes offers only for driver-offers', async () => {
  const wrapper = mount(AvailableView); await flushPromises(); expect(api).toHaveBeenCalledTimes(4)
  api.mockResolvedValueOnce({ isAvailable: true }).mockResolvedValueOnce(null).mockResolvedValueOnce([]).mockResolvedValueOnce([])
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-offers' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(8); wrapper.unmount()
})
