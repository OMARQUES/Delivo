import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import StoreOrdersView from './StoreOrdersView.vue'

const api = vi.hoisted(() => vi.fn(async () => []))
vi.mock('../../lib/api', () => ({ api }))

beforeEach(() => { api.mockClear(); vi.stubEnv('VITE_DISABLE_POLLING', 'true') })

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
