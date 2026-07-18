import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import DeliveriesView from './DeliveriesView.vue'
const api = vi.hoisted(() => vi.fn(async () => []))
vi.mock('../lib/api', () => ({ api }))
beforeEach(() => { api.mockClear(); vi.stubEnv('VITE_DISABLE_POLLING', 'true') })
it('refreshes deliveries only for driver-deliveries', async () => {
  const wrapper = mount(DeliveriesView); await flushPromises(); expect(api).toHaveBeenCalledTimes(3)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-deliveries' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(6); wrapper.unmount()
})
