import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import MyOrdersView from './MyOrdersView.vue'

const mocks = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api', () => ({ api: mocks.api }))

beforeEach(() => mocks.api.mockReset())

describe('MyOrdersView push convergence', () => {
  it('reloads customer order events once while a request is in flight', async () => {
    let release!: (value: unknown) => void
    mocks.api
      .mockResolvedValueOnce({ items: [], nextCursor: null })
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
      .mockResolvedValue({ items: [], nextCursor: null })
    const wrapper = mount(MyOrdersView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CustomerPushControl: true } },
    })
    await flushPromises()

    window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
    expect(mocks.api).toHaveBeenCalledTimes(1)
    window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'customer-orders' } }))
    window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'customer-orders' } }))
    expect(mocks.api).toHaveBeenCalledTimes(2)

    release({ items: [], nextCursor: null })
    await flushPromises()
    window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'order-conversations' } }))
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledTimes(3)
    wrapper.unmount()
  })
})
