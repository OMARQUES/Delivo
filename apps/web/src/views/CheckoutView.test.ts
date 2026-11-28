import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../stores/auth'
import { useCartStore } from '../stores/cart'
import type { CardFormData } from '../lib/mp-brick'
import CheckoutView from './CheckoutView.vue'

const replace = vi.fn()
const cardSubmit = vi.hoisted(() => ({ current: null as null | ((data: CardFormData) => Promise<void>) }))

vi.mock('vue-router', () => ({ useRouter: () => ({ replace }) }))
vi.mock('../lib/mp-brick', () => ({
  cardConfigured: () => true,
  mountCardBrick: vi.fn(async (_container: string, _amount: number, onSubmit: (data: CardFormData) => Promise<void>) => {
    cardSubmit.current = onSubmit
    return vi.fn()
  }),
}))

const customer = {
  id: 'customer-1',
  name: 'Ana',
  role: 'CUSTOMER' as const,
  status: 'ACTIVE' as const,
  phone: null,
  email: 'ana@example.test',
}

function button(wrapper: VueWrapper, label: string) {
  const match = wrapper.findAll('button').find((item) => item.text() === label)
  if (!match) throw new Error(`button not found: ${label}`)
  return match
}

function apiMock(contactStatus = 200) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '')
    const method = init?.method ?? 'GET'
    if (path === '/me/addresses') {
      return new Response(JSON.stringify([{
        id: 'address-1', label: 'Casa', addressText: 'Rua A, 1', reference: null, lat: -23.5, lng: -51.9,
      }]), { status: 200 })
    }
    if (path === '/orders/quote') {
      return new Response(JSON.stringify({ subtotalCents: 1000, deliveryFeeCents: 500, totalCents: 1500, problems: [] }), { status: 200 })
    }
    if (path === '/auth/me/contact' && method === 'PATCH') {
      if (contactStatus !== 200) {
        return new Response(JSON.stringify({ error: 'Serviço indisponível' }), { status: contactStatus })
      }
      return new Response(JSON.stringify({ phone: '44999998888' }), { status: 200 })
    }
    if (path === '/orders' && method === 'POST') {
      return new Response(JSON.stringify({ order: { id: 'order-1' }, payment: null }), { status: 200 })
    }
    throw new Error(`unexpected request: ${method} ${path}`)
  })
}

function orderBodies(fetchMock: ReturnType<typeof apiMock>) {
  return fetchMock.mock.calls
    .filter(([input, init]) => new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '') === '/orders' && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init?.body)) as { idempotencyKey: string })
}

async function mountCheckout(fetchMock: ReturnType<typeof apiMock>) {
  vi.stubGlobal('fetch', fetchMock)
  const auth = useAuthStore()
  auth.setSession({ user: { ...customer }, accessToken: 'access', accessExpiresAt: new Date(Date.now() + 300_000).toISOString() })
  const cart = useCartStore()
  cart.$patch({
    storeSlug: 'store-1',
    storeName: 'Store',
    items: [{
      uid: 'item-1', productId: 'product-1', name: 'Item', quantity: 1,
      unitPriceCents: 1000, selections: [], optionLabels: [],
    }],
  })
  const wrapper = mount(CheckoutView, {
    global: { stubs: { MapPicker: { template: '<div />' } } },
  })
  await flushPromises()
  return { wrapper, auth }
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  replace.mockReset()
  vi.restoreAllMocks()
  cardSubmit.current = null
})

describe('CheckoutView optional contact prompt', () => {
  it('offers contact phone once and Agora não continues order immediately', async () => {
    const fetchMock = apiMock()
    const { wrapper } = await mountCheckout(fetchMock)

    await button(wrapper, 'Confirmar pedido').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="contact-prompt"]').exists()).toBe(true)
    expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '') === '/orders' && init?.method === 'POST')).toBe(false)

    await button(wrapper, 'Agora não').trigger('click')
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/pedido/order-1')
  })

  it('saves contact into Pinia and persistence before continuing', async () => {
    const fetchMock = apiMock()
    const { wrapper, auth } = await mountCheckout(fetchMock)
    await button(wrapper, 'Confirmar pedido').trigger('click')
    await wrapper.find('[data-testid="contact-phone"]').setValue('(44) 99999-8888')

    await button(wrapper, 'Salvar telefone e continuar').trigger('click')
    await flushPromises()

    expect(auth.user?.phone).toBe('44999998888')
    // Session is memory-only now — the updated phone must NOT be persisted to storage.
    expect(localStorage.getItem('delivery.auth')).toBeNull()
    const contactCall = fetchMock.mock.calls.find(([input]) => new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '') === '/auth/me/contact')
    expect(JSON.parse(String(contactCall?.[1]?.body))).toEqual({ phone: '(44) 99999-8888' })
    expect(replace).toHaveBeenCalledWith('/pedido/order-1')
  })

  it('never blocks checkout after contact API failure', async () => {
    const fetchMock = apiMock(503)
    const { wrapper, auth } = await mountCheckout(fetchMock)
    await button(wrapper, 'Confirmar pedido').trigger('click')
    await wrapper.find('[data-testid="contact-phone"]').setValue('(44) 99999-8888')

    await button(wrapper, 'Salvar telefone e continuar').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Serviço indisponível')
    expect(replace).not.toHaveBeenCalled()
    expect(auth.user?.phone).toBeNull()
    expect(localStorage.getItem('delivery.auth')).toBeNull()

    await button(wrapper, 'Continuar sem telefone').trigger('click')
    await flushPromises()
    expect(replace).toHaveBeenCalledWith('/pedido/order-1')
  })

  it('does not bypass checkout validity while contact prompt is open', async () => {
    const fetchMock = apiMock()
    const { wrapper } = await mountCheckout(fetchMock)
    await button(wrapper, 'Confirmar pedido').trigger('click')
    ;(wrapper.vm as unknown as { addressId: string }).addressId = ''
    await flushPromises()

    await button(wrapper, 'Agora não').trigger('click')
    await flushPromises()

    expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '') === '/orders' && init?.method === 'POST')).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })

  it('does not bypass card details while contact prompt is open', async () => {
    const fetchMock = apiMock()
    const { wrapper } = await mountCheckout(fetchMock)
    await button(wrapper, 'Confirmar pedido').trigger('click')
    ;(wrapper.vm as unknown as { paymentMethod: string }).paymentMethod = 'CARD_ONLINE'
    await flushPromises()

    await button(wrapper, 'Agora não').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Preencha os dados do cartão')
    expect(fetchMock.mock.calls.some(([input, init]) => new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '') === '/orders' && init?.method === 'POST')).toBe(false)
    expect(replace).not.toHaveBeenCalled()
  })

  it('rotates card attempt key only after PAYMENT_REJECTED', async () => {
    const fetchMock = apiMock()
    const originalFetch = fetchMock.getMockImplementation()!
    let orderCalls = 0
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '')
      if (path === '/orders' && init?.method === 'POST') {
        orderCalls += 1
        if (orderCalls === 1) {
          return new Response(JSON.stringify({ error: 'Pagamento recusado', code: 'PAYMENT_REJECTED' }), { status: 402 })
        }
        return new Response(JSON.stringify({ order: { id: 'order-2' }, payment: null }), { status: 201 })
      }
      return originalFetch(input, init)
    })
    const { wrapper, auth } = await mountCheckout(fetchMock)
    auth.user!.phone = '44999998888'
    ;(wrapper.vm as unknown as { paymentMethod: string }).paymentMethod = 'CARD_ONLINE'
    await flushPromises()

    await cardSubmit.current!({ token: 'token-1', payment_method_id: 'visa', installments: 1 })
    await flushPromises()
    await cardSubmit.current!({ token: 'token-2', payment_method_id: 'visa', installments: 1 })
    await flushPromises()

    const bodies = orderBodies(fetchMock)
    expect(bodies).toHaveLength(2)
    expect(bodies[1]!.idempotencyKey).not.toBe(bodies[0]!.idempotencyKey)
    expect(replace).toHaveBeenCalledWith('/pedido/order-2')
    wrapper.unmount()
  })

  it('retains card attempt key after network failure and 503', async () => {
    const fetchMock = apiMock()
    const originalFetch = fetchMock.getMockImplementation()!
    let orderCalls = 0
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input), 'http://localhost').pathname.replace(/^\/api/, '')
      if (path === '/orders' && init?.method === 'POST') {
        orderCalls += 1
        if (orderCalls === 1) throw new TypeError('network unavailable')
        return new Response(JSON.stringify({ error: 'Indisponível', code: 'PAYMENT_UNCERTAIN' }), { status: 503 })
      }
      return originalFetch(input, init)
    })
    const { wrapper, auth } = await mountCheckout(fetchMock)
    auth.user!.phone = '44999998888'
    ;(wrapper.vm as unknown as { paymentMethod: string }).paymentMethod = 'CARD_ONLINE'
    await flushPromises()

    await cardSubmit.current!({ token: 'token-1', payment_method_id: 'visa', installments: 1 })
    await flushPromises()
    await cardSubmit.current!({ token: 'token-2', payment_method_id: 'visa', installments: 1 })
    await flushPromises()

    const bodies = orderBodies(fetchMock)
    expect(bodies).toHaveLength(2)
    expect(bodies[1]!.idempotencyKey).toBe(bodies[0]!.idempotencyKey)
    wrapper.unmount()
  })
})
