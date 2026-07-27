import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import OrderTrackingView from './OrderTrackingView.vue'

const mocks = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api', () => ({ api: mocks.api }))
vi.mock('vue-router', () => ({ useRoute: () => ({ params: { orderId: 'order-1' } }) }))

type TestOrder = {
  id: string; status: string; fulfillment: string; paymentMethod: string
  subtotalCents: number; deliveryFeeCents: number | null; totalCents: number
  addressText: string | null; cancelReason: string | null; cancelRequestedAt: string | null
  createdAt: string; items: unknown[]; storeName: string; storePhone: string | null
  storeSlug: string; driverName: string | null
  payment: { qrCode: string | null; qrCodeBase64: string | null; expiresAt: string | null } | null
  paymentResolution: string | null; amendment: null; events: unknown[]
  handoff: { code: string; mode: string; customerMayConfirm: boolean } | null
  cancellationPolicy: { action: string; reason: string; lateEligibleAt: string | null; requiresInTransitConfirmation: boolean }
  postDeliveryClaimDeadlineAt?: string | null
  fulfillmentProgress?: { deliveries: { id: string; fulfillment: string; step: string; selfConfirmAvailable: boolean }[] } | null
}

const baseOrder: TestOrder = {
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

function wireOrder(initial: TestOrder) {
  let current = initial
  mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/orders/order-1/fulfillment-incidents') return { incidents: [], claimableTasks: [] }
    if (path === '/me/addresses') return []
    if (path === '/orders/order-1' && !init) return current
    if (path === '/orders/order-1/fulfillment-tasks/task-1/confirm') {
      current = { ...current, status: 'DELIVERED', handoff: null, fulfillmentProgress: undefined }
      return { ok: true }
    }
    if (path === '/orders/order-1/cancel') {
      current = { ...current, status: 'CANCELLED', payment: null, paymentResolution: 'NOT_CHARGED' }
      return { ok: true }
    }
    return { ok: true }
  })
  return { set: (next: TestOrder) => { current = next } }
}

function orderReadCount() {
  return mocks.api.mock.calls.filter(([path, init]) => path === '/orders/order-1' && !init).length
}

describe('OrderTrackingView handoff', () => {
  it('shows the server-provided code immediately and confirms fallback authoritatively', async () => {
    // Self-confirm is unlocked on the delivery task, so the order carries the task projection.
    const active = {
      ...baseOrder, status: 'OUT_FOR_DELIVERY',
      handoff: { code: '123456', mode: 'FIXED', customerMayConfirm: true },
      fulfillmentProgress: {
        deliveries: [{ id: 'task-1', fulfillment: 'DELIVERY', step: 'IN_PROGRESS', selfConfirmAvailable: true }],
      },
    }
    wireOrder(active)
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: true, CustomerPushControl: true } } })
    await flushPromises()
    expect(wrapper.text()).toContain('123456')
    await wrapper.get('[data-testid="customer-handoff-confirm"]').trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/orders/order-1/fulfillment-tasks/task-1/confirm', { method: 'POST', body: '{}' })
    expect(wrapper.text()).not.toContain('123456')
    wrapper.unmount()
  })

  it('never renders a code when handoff is null', async () => {
    wireOrder(baseOrder)
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: true, CustomerPushControl: true } } })
    await flushPromises()
    expect(wrapper.text()).not.toContain('Código de retirada')
    wrapper.unmount()
  })
})
afterEach(() => vi.unstubAllGlobals())

describe('OrderTrackingView online cancellation', () => {
  it('creates an address inside the delayed flow and submits its server id', async () => {
    const late = {
      ...baseOrder,
      status: 'OUT_FOR_DELIVERY',
      cancellationPolicy: {
        action: 'DIRECT', reason: 'DELAYED', lateEligibleAt: '2026-01-01T00:00:00.000Z',
        requiresInTransitConfirmation: true,
      },
    }
    const created = {
      id: '11111111-1111-4111-8111-111111111111', label: 'Trabalho',
      addressText: 'Rua Nova, 123', reference: null, lat: -23.55, lng: -51.93,
    }
    mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/orders/order-1') return late
      if (path === '/orders/order-1/fulfillment-incidents') return { incidents: [], claimableTasks: [] }
      if (path === '/me/addresses' && !init) return []
      if (path === '/me/addresses' && init?.method === 'POST') return created
      return { ok: true }
    })
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: true, CustomerPushControl: true, MapPicker: true } },
    })
    await flushPromises()
    await wrapper.get('[data-testid="new-address-open-delayed"]').trigger('click')
    await wrapper.get('[data-testid="new-address-text"]').setValue(created.addressText)
    await wrapper.get('[data-testid="new-address-save"]').trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/me/addresses', expect.objectContaining({ method: 'POST' }))
    expect((wrapper.get('[data-testid="delayed-address-select"]').element as HTMLSelectElement).value).toBe(created.id)
    await wrapper.get('[data-testid="delayed-address-propose"]').trigger('click')
    await flushPromises()
    const call = mocks.api.mock.calls.find(([path]) => path === '/orders/order-1/address-change')
    expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({ addressId: created.id })
    wrapper.unmount()
  })

  it('lets a Customer contest an open claim decision', async () => {
    const delivered = { ...baseOrder, status: 'DELIVERED', payment: null }
    mocks.api.mockImplementation(async (path: string) => {
      if (path === '/orders/order-1') return delivered
      if (path === '/orders/order-1/fulfillment-incidents') {
        return {
          incidents: [{
            id: 'incident-1', type: 'ITEM_MISSING', taskId: 'task-1',
            openedAt: '2026-07-25T12:00:00.000Z', resolvedAt: null, outcome: null,
            customerMayContest: true,
          }],
          claimableTasks: [],
        }
      }
      if (path === '/me/addresses') return []
      return { ok: true }
    })
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: true, CustomerPushControl: true, MapPicker: true } },
    })
    await flushPromises()
    await wrapper.findAll('button').find((b) => b.text() === 'Contestar decisão')!.trigger('click')
    await flushPromises()
    const call = mocks.api.mock.calls.find(([path]) => String(path).endsWith('/contest'))
    expect(call?.[0]).toBe('/orders/order-1/fulfillment-incidents/incident-1/contest')
    wrapper.unmount()
  })

  it('claims a frozen manifest line while the task claim window is open', async () => {
    const delivered = {
      ...baseOrder,
      status: 'DELIVERED', payment: null,
      cancellationPolicy: {
        action: 'DIRECT', reason: 'DELAYED', lateEligibleAt: '2026-01-01T00:00:00.000Z',
        requiresInTransitConfirmation: true,
      },
    }
    // The claim window now lives on the delivered task, with its frozen manifest lines.
    mocks.api.mockImplementation(async (path: string) => {
      if (path === '/orders/order-1') return delivered
      if (path === '/orders/order-1/fulfillment-incidents') {
        return {
          incidents: [],
          claimableTasks: [{
            taskId: 'task-1',
            claimWindowUntil: new Date(Date.now() + 60_000).toISOString(),
            lines: [{ fulfillmentTaskItemId: 'line-1', nameSnapshot: 'Pizza', quantity: 2, unitValueCents: 2000 }],
          }],
        }
      }
      if (path === '/me/addresses') return []
      if (path === '/orders/order-1/incident-drafts') return { id: 'draft-1' }
      return { ok: true }
    })
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: true, CustomerPushControl: true, MapPicker: true } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Item faltando')
    // A delivered order is final: the delayed address change is not offered.
    expect(wrapper.find('[data-testid="delayed-address-select"]').exists()).toBe(false)

    await wrapper.get('[data-testid="claim-line-select"]').setValue('line-1')
    await wrapper.findAll('button').find((b) => b.text() === 'Adicionar componente')!.trigger('click')
    await wrapper.findAll('button').find((b) => b.text() === 'Abrir reclamação')!.trigger('click')
    await flushPromises()

    const call = mocks.api.mock.calls.find(([path]) => path === '/orders/order-1/incident-drafts')
    expect(call?.[0]).toBe('/orders/order-1/incident-drafts')
    const body = JSON.parse(String(call?.[1]?.body)) as {
      taskId: string
      components: { fulfillmentTaskItemId: string }[]
    }
    expect(body.taskId).toBe('task-1')
    expect(body.components).toEqual([{ fulfillmentTaskItemId: 'line-1', quantity: 1 }])
    expect(mocks.api).toHaveBeenCalledWith(
      '/incident-drafts/draft-1/submit',
      expect.objectContaining({ method: 'POST' }),
    )
    wrapper.unmount()
  })

  it('does not poll while local polling isolation is enabled', async () => {
    vi.useFakeTimers()
    wireOrder(baseOrder)
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: true, CustomerPushControl: true } } })
    await vi.runOnlyPendingTimersAsync()
    expect(orderReadCount()).toBe(1)
    wrapper.unmount()
    vi.useRealTimers()
  })

  it('reloads only matching customer push events and coalesces concurrent refreshes', async () => {
    let release!: (value: TestOrder) => void
    let reads = 0
    mocks.api.mockImplementation(async (path: string) => {
      if (path === '/orders/order-1/fulfillment-incidents') return { incidents: [], claimableTasks: [] }
      if (path === '/me/addresses') return []
      if (path === '/orders/order-1') {
        reads += 1
        if (reads === 1) return baseOrder
        if (reads === 2) return new Promise((resolve) => { release = resolve })
        return baseOrder
      }
      return { ok: true }
    })
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' }, CustomerPushControl: true } },
    })
    await flushPromises()

    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'customer-orders', orderId: 'another-order' },
    }))
    expect(orderReadCount()).toBe(1)

    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'customer-orders', orderId: 'order-1' },
    }))
    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'customer-orders', orderId: 'order-1' },
    }))
    expect(orderReadCount()).toBe(2)
    release(baseOrder)
    await flushPromises()
    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'order-conversations', orderId: 'order-1' },
    }))
    await flushPromises()
    // The earlier burst drains one trailing authoritative refresh, then the
    // conversation event adds one more refresh.
    expect(orderReadCount()).toBe(4)
    wrapper.unmount()
  })

  it('explains automatic refund while canceled payment remains under analysis', async () => {
    wireOrder({ ...baseOrder, status: 'CANCELLED', paymentResolution: 'PROCESSING' })
    const wrapper = mount(OrderTrackingView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('O pagamento ainda está em análise')
    expect(wrapper.text()).toContain('o estorno será realizado automaticamente')
    wrapper.unmount()
  })

  it('shows card processing deadline and cancels directly from awaiting payment', async () => {
    wireOrder(baseOrder)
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
    wireOrder(delayed)
    const wrapper = mount(OrderTrackingView, { global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } } })
    await flushPromises()
    await wrapper.find('[data-testid="cancel-payment"]').trigger('click')
    expect(wrapper.text()).toContain('O entregador pode já estar com o pedido')
    expect(orderReadCount()).toBe(1)
    await wrapper.get('button.bg-red-600').trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/orders/order-1/cancel', { method: 'POST', body: JSON.stringify({ confirmInTransitCancellation: true }) })
    wrapper.unmount()
  })
})
