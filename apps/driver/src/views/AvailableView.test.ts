import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import AvailableView from './AvailableView.vue'
const api = vi.hoisted(() => vi.fn())
const push = vi.hoisted(() => vi.fn())
vi.mock('../lib/api', () => ({ api }))
vi.mock('vue-router', () => ({ useRouter: () => ({ push }) }))
beforeEach(() => {
  vi.stubEnv('VITE_DISABLE_POLLING', 'true'); api.mockReset(); push.mockReset()
  api.mockResolvedValue({ opportunities: [], active: [] })
})

it('reads unified jobs once and refreshes only for opportunity topics', async () => {
  const wrapper = mount(AvailableView); await flushPromises(); expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/driver/delivery-jobs')
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-offers' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-deliveries' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2); wrapper.unmount()
})

it('renders a job opportunity and accepts it', async () => {
  api.mockResolvedValue({
    opportunities: [{
      id: 'job-1', status: 'OFFERED', pickupSource: 'STORE', storeName: 'Loja', target: 'GENERAL',
      tasks: [{ id: 't1', fulfillment: 'DELIVERY', status: 'READY', destAddressText: null }], payCents: null,
    }],
    active: [],
  })
  const wrapper = mount(AvailableView); await flushPromises()
  const accept = wrapper.findAll('button').find((b) => b.text() === 'Aceitar')
  expect(accept).toBeTruthy()
  await accept!.trigger('click'); await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/delivery-jobs/job-1/accept', { method: 'POST' })
  expect(push).toHaveBeenCalledWith('/entregas')
  wrapper.unmount()
})

it('offers refuse only for targeted jobs', async () => {
  api.mockResolvedValue({
    opportunities: [{
      id: 'job-2', status: 'OFFERED', pickupSource: 'DRIVER', storeName: 'Loja', target: 'SPECIFIC',
      tasks: [{ id: 't2', fulfillment: 'DELIVERY', status: 'READY', destAddressText: null }], payCents: null,
    }],
    active: [],
  })
  const wrapper = mount(AvailableView); await flushPromises()
  const refuse = wrapper.findAll('button').find((b) => b.text() === 'Recusar')
  expect(refuse).toBeTruthy()
  await refuse!.trigger('click'); await flushPromises()
  const call = api.mock.calls.find((c) => String(c[0]).endsWith('/refuse'))
  expect(call?.[0]).toBe('/driver/delivery-jobs/job-2/refuse')
  wrapper.unmount()
})
