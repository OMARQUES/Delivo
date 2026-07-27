import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import StoreOrdersView from './StoreOrdersView.vue'

const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>())
const pushMock = vi.hoisted(() => ({
  listeners: new Set<(state: string) => void>(),
}))

vi.mock('../../lib/api', () => ({ api }))
vi.mock('../../lib/push', () => ({
  webPushFor: () => ({
    health: () => 'healthy',
    subscribeHealth: (listener: (state: string) => void) => {
      pushMock.listeners.add(listener)
      listener('healthy')
      return () => pushMock.listeners.delete(listener)
    },
  }),
}))

const activeOrder = {
  id: 'order-1',
  status: 'FULFILLING',
  customerName: 'Ana',
  customerPhone: '44999999999',
  fulfillment: 'DELIVERY',
  paymentMethod: 'PIX_ONLINE',
  totalCents: 2500,
  createdAt: '2026-07-27T12:00:00.000Z',
  conversationUnreadCount: 2,
}

function mountView() {
  return mount(StoreOrdersView, {
    global: {
      stubs: {
        RouterLink: {
          props: ['to'],
          template: '<a :href="to"><slot /></a>',
        },
      },
    },
  })
}

beforeEach(() => {
  api.mockReset()
  pushMock.listeners.clear()
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/orders?scope=active') return { items: [activeOrder], nextCursor: null }
    if (path === '/store/me/orders?scope=done') return { items: [], nextCursor: null }
    if (path === '/store/me/orders/order-1') {
      return {
        ...activeOrder,
        addressText: 'Rua B, 20',
        subtotalCents: 2000,
        deliveryFeeCents: 500,
        items: [{
          id: 'item-1',
          quantity: 1,
          nameSnapshot: 'Pizza',
          totalCents: 2000,
          note: null,
          options: [],
        }],
        events: [],
      }
    }
    return {}
  })
})

it('is a read-only order history surface and points operational work to Operação', async () => {
  const wrapper = mountView()
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/store/me/orders?scope=active')
  expect(wrapper.text()).toContain('Ana')
  expect(wrapper.text()).toContain('Em andamento')
  expect(wrapper.text()).toContain('Ir para Operação')
  expect(api.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true)
  expect(api.mock.calls.some(([path]) => path === '/store/me/operations')).toBe(false)
  wrapper.unmount()
})

it('opens detail with GET only and keeps conversations attached to the commercial order', async () => {
  const wrapper = mountView()
  await flushPromises()

  await wrapper.get('button[data-order-id="order-1"]').trigger('click')
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/store/me/orders/order-1')
  expect(wrapper.text()).toContain('1× Pizza')
  const conversation = wrapper.get('a[href="/loja/pedidos/order-1/conversas"]')
  expect(conversation.text()).toContain('Conversas (2)')
  expect(api.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true)
  wrapper.unmount()
})

it('loads completed history lazily', async () => {
  const wrapper = mountView()
  await flushPromises()
  expect(api.mock.calls.some(([path]) => path === '/store/me/orders?scope=done')).toBe(false)

  const disclosure = wrapper.get('details')
  ;(disclosure.element as HTMLDetailsElement).open = true
  await disclosure.trigger('toggle')
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/store/me/orders?scope=done')
  wrapper.unmount()
})

it('refreshes the read model after a Store-order push without introducing commands', async () => {
  const wrapper = mountView()
  await flushPromises()
  const before = api.mock.calls.length

  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()

  expect(api.mock.calls.length).toBeGreaterThan(before)
  expect(api.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true)
  wrapper.unmount()
})
