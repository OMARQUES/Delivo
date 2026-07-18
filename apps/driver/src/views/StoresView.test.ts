import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import StoresView from './StoresView.vue'
const api = vi.hoisted(() => vi.fn(async () => []))
vi.mock('../lib/api', () => ({ api }))
beforeEach(() => api.mockClear())
it('refreshes links only for driver-links', async () => {
  const wrapper = mount(StoresView); await flushPromises(); expect(api).toHaveBeenCalledTimes(1)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-links' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2); wrapper.unmount()
})
