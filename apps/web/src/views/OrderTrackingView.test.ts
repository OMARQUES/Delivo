import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OrderTrackingView from './OrderTrackingView.vue'

const mocks = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api', () => ({ api: mocks.api }))
vi.mock('vue-router', () => ({ useRoute: () => ({ params: { orderId: 'order-1' } }) }))

const baseOrder = {
  id: 'order-1', status: 'AWAITING_PAYMENT', fulfillment: 'PICKUP', paymentMethod: 'CARD_ONLINE',
  subtotalCents: 1000, deliveryFeeCents: null, totalCents: 1000, addressText: null,
  cancelReason: null, cancelRequestedAt: null, createdAt: '2026-07-16T12:00:00.000Z',
  items: [], storeName: 'Pizzaria', storePhone: null, storeSlug: 'pizzaria', driverName: null,
  payment: { qrCode: null, qrCodeBase64: null, expiresAt: '2026-07-16T12:30:00.000Z' },
  paymentResolution: 'PROCESSING', amendment: null, events: [],
  handoff: null,
  cancellationPolicy: { action: 'DIRECT', reason: 'FAST', lateEligibleAt: null, requiresInTransitConfirmation: false },
}

beforeEach(() => {
  mocks.api.mockReset()
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
  vi.stubGlobal('confirm', vi.fn(() => true))
})

describe('OrderTrackingView handoff', () => {
  it('shows the server-provided code immediately and confirms fallback authoritatively', async () => {
    const active = { ...baseOrder, status: 'OUT_FOR_DELIVERY', handoff: { code: '123456', mode: 'FIXED', customerMayConfirm: true } }
    mocks.api.mockResolvedValueOnce(active).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ...active, status: 'DELIVERED', handoff: null })
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: true, CustomerPushControl: true } } })
    await flushPromises()
    expect(wrapper.text()).toContain('123456')
    await wrapper.get('[data-testid="customer-handoff-confirm"]').trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/orders/order-1/handoff/confirm', { method: 'POST', body: '{}' })
    expect(wrapper.text()).not.toContain('123456')
    wrapper.unmount()
  })

  it('never renders a code when handoff is null', async () => {
    mocks.api.mockResolvedValueOnce(baseOrder)
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: true, CustomerPushControl: true } } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('Código de retirada')
    wrapper.unmount()
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('OrderTrackingView online cancellation', () => {
  it('does not poll while local polling isolation is enabled', async () => {
    vi.useFakeTimers()
    mocks.api.mockResolvedValue(baseOrder)
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: true, CustomerPushControl: true } } })
    await vi.runOnlyPendingTimersAsync()
    expect(mocks.api).toHaveBeenCalledTimes(1)
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('reloads only matching customer push events and coalesces concurrent refreshes', async () => {
    let release!: (value: typeof baseOrder) => void
    mocks.api
      .mockResolvedValueOnce(baseOrder)
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CustomerPushControl: true } },
    })
    await flushPromises()

    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'customer-orders', orderId: 'another-order' },
    }))
    expect(mocks.api).toHaveBeenCalledTimes(1)

    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'customer-orders', orderId: 'order-1' },
    }))
    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'customer-orders', orderId: 'order-1' },
    }))
    expect(mocks.api).toHaveBeenCalledTimes(2)
    release(baseOrder)
    await flushPromises()
    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'order-conversations', orderId: 'order-1' },
    }))
    await flushPromises()
    // The earlier burst drains one trailing authoritative refresh, then the
    // conversation event adds one more refresh.
    expect(mocks.api).toHaveBeenCalledTimes(4)
    wrapper.unmount()
  })

  it('explains automatic refund while canceled payment remains under analysis', async () => {
    mocks.api.mockResolvedValueOnce({ ...baseOrder, status: 'CANCELLED', paymentResolution: 'PROCESSING' })
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('O pagamento ainda está em análise')
    expect(wrapper.text()).toContain('o estorno será realizado automaticamente')
    wrapper.unmount()
  })

  it('shows card processing deadline and cancels directly from awaiting payment', async () => {
    mocks.api.mockResolvedValueOnce(baseOrder).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({
      ...baseOrder,
      status: 'CANCELLED',
      cancelReason: 'Cancelado pelo cliente',
      payment: null,
      paymentResolution: 'NOT_CHARGED',
    })
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } },
    })
    await flushPromises()

    expect(wrapper.text()).toContain('Aguardando confirmação do pagamento')
    expect(wrapper.text()).toContain('expira em')
    const cancel = wrapper.find('[data-testid="cancel-awaiting-payment"]')
    expect(cancel.exists()).toBe(true)

    await cancel.trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/orders/order-1/cancel', {
      method: 'POST',
      body: JSON.stringify({}),
    })
    expect(wrapper.text()).toContain('nenhuma cobrança foi concluída')
    wrapper.unmount()
  })

  it('warns before delayed in-transit cancellation and mutates only after final action', async () => {
    const delayed = { ...baseOrder, status: 'OUT_FOR_DELIVERY', cancellationPolicy: { action: 'DIRECT', reason: 'DELAYED', lateEligibleAt: '2026-07-16T12:30:00.000Z', requiresInTransitConfirmation: true } }
    mocks.api.mockResolvedValueOnce(delayed).mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ...delayed, status: 'CANCELLED', paymentResolution: 'PROCESSING' })
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } })
    await flushPromises()
    await wrapper.find('[data-testid="cancel-payment"]').trigger('click')
    expect(wrapper.text()).toContain('O entregador pode já estar com o pedido')
    expect(mocks.api).toHaveBeenCalledTimes(1)
    await wrapper.get('button.bg-red-600').trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/orders/order-1/cancel', { method: 'POST', body: JSON.stringify({ confirmInTransitCancellation: true }) })
    wrapper.unmount()
  })
})
