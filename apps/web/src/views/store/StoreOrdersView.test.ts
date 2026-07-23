import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import StoreOrdersView from './StoreOrdersView.vue'

type Operations = { active: unknown[]; returns: unknown[]; batches: unknown[]; shifts: unknown[]; incidents?: unknown[] }

const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>())
const apiBlob = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Blob>>(async () => new Blob(['evidence'], { type: 'image/jpeg' })))
const pushMock = vi.hoisted(() => ({
  value: 'healthy' as 'healthy' | 'unhealthy' | 'unknown',
  listeners: new Set<(state: string) => void>(),
}))
const ops = vi.hoisted(() => ({ current: { active: [], returns: [], batches: [], shifts: [] } as Operations, done: [] as unknown[] }))

vi.mock('../../lib/api', () => ({ api, apiBlob }))
vi.mock('../../lib/push', () => ({
  webPushFor: () => ({
    health: () => pushMock.value,
    subscribeHealth: (listener: (state: string) => void) => {
      pushMock.listeners.add(listener)
      listener(pushMock.value)
      return () => pushMock.listeners.delete(listener)
    },
  }),
}))

function setPushHealth(next: 'healthy' | 'unhealthy' | 'unknown') {
  pushMock.value = next
  for (const listener of [...pushMock.listeners]) listener(next)
}

function wireApi() {
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/operations') return ops.current
    if (path.startsWith('/store/me/orders?scope=done')) return ops.done
    if (path.startsWith('/store/me/orders/')) return { id: 'detail', items: [], events: [] }
    return {}
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  ops.current = { active: [], returns: [], batches: [], shifts: [] }
  ops.done = []
  wireApi()
  apiBlob.mockReset()
  apiBlob.mockResolvedValue(new Blob(['evidence'], { type: 'image/jpeg' }))
  pushMock.value = 'healthy'
  pushMock.listeners.clear()
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
})

afterEach(() => vi.useRealTimers())

it('renders from one operational snapshot and coalesces a push burst into one active and one trailing refresh', async () => {
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/store/me/operations')
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(3)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-drivers' } }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(3)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'order-conversations' } }))
  await flushPromises()
  expect(api).toHaveBeenCalledTimes(4)
  wrapper.unmount()
})

it('shows a post-delivery claim in the Store inbox and opens its item details', async () => {
  const incident = {
    id: 'incident-1', orderId: 'order-1', type: 'ITEM_DAMAGED', state: 'AWAITING_STORE', outcome: null,
    customerName: 'Cliente', currentDeadlineAt: '2026-07-23T12:10:00Z', selectedResolution: null,
    permittedCommands: ['REFUND_EXACT', 'START_CORRECTION', 'CONTEST'], correctionAddress: null, evidence: [],
    claimComponents: [{ kind: 'ITEM', orderItemId: 'item-1', orderItemOptionId: null, itemName: 'Burger', optionLabel: null, quantity: 1 }],
  }
  ops.current = { active: [], returns: [], batches: [], shifts: [], incidents: [incident] }
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/operations') return ops.current
    if (path === '/store/me/orders/order-1') return {
      id: 'order-1', customerName: 'Cliente', fulfillment: 'DELIVERY', addressText: 'Rua A', paymentMethod: 'CASH',
      status: 'DELIVERED', items: [], totalCents: 1000, subtotalCents: 1000, deliveryFeeCents: 0,
    }
    if (path === '/store/me/orders/order-1/incidents') return {
      incidents: [incident], orderCommands: [], fulfillmentRuns: [], routeChanges: [],
    }
    return {}
  })
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  expect(wrapper.text()).toContain('ITEM_DAMAGED')
  expect(wrapper.text()).toContain('Itens apontados: 1× Burger')
  await wrapper.findAll('button').find((button) => button.text() === 'Ver pedido')!.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Incidentes e correções')
  expect(wrapper.text()).toContain('Reembolso exato')
  wrapper.unmount()
})

it('loads completed history lazily only when its disclosure opens', async () => {
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  expect(api.mock.calls.some(([path]) => path.includes('scope=done'))).toBe(false)

  const details = wrapper.get('details')
  ;(details.element as HTMLDetailsElement).open = true
  await details.trigger('toggle')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/store/me/orders?scope=done')
  wrapper.unmount()
})

it('loads return evidence by logical id and revokes object URLs on unmount', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  ops.current = {
    active: [], batches: [], shifts: [],
    returns: [{
      id: 'order-1', customerName: 'Cliente', totalCents: 1000,
      returnPendingAt: '2026-07-19T12:00:00Z', driverReturnedAt: null, returnEvidence: [descriptor],
    }],
  }
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:store-evidence')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(StoreOrdersView)
  await flushPromises()

  expect(apiBlob).toHaveBeenCalledWith('/return-evidence/evidence-1')
  expect(createUrl).toHaveBeenCalled()
  wrapper.unmount()
  expect(revokeUrl).toHaveBeenCalledWith('blob:store-evidence')
})

it('revokes a private evidence URL when the descriptor leaves the refreshed snapshot', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  ops.current = {
    active: [], batches: [], shifts: [],
    returns: [{
      id: 'order-1', customerName: 'Cliente', totalCents: 1000,
      returnPendingAt: '2026-07-19T12:00:00Z', driverReturnedAt: null, returnEvidence: [descriptor],
    }],
  }
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:store-stale')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const wrapper = mount(StoreOrdersView)
  await flushPromises()

  ops.current = { active: [], returns: [], batches: [], shifts: [] }
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()

  expect(revokeUrl).toHaveBeenCalledWith('blob:store-stale')
  wrapper.unmount()
})

it('does not let a superseded detail response overwrite the currently displayed order', async () => {
  const order = {
    id: 'order-1', customerName: 'Cliente', customerPhone: null, totalCents: 1000,
    status: 'PENDING', isFirstOrder: false, createdAt: '2026-07-21T12:00:00Z',
    fulfillment: 'DELIVERY', paymentMethod: 'CASH', changeForCents: null,
    addressText: 'Rua A', note: null, cancelRequestedAt: null, cancelRequestNote: null,
    driverId: null, driverRequestedAt: null, driverRequestTarget: null,
    driverRequestRefusedAt: null, driverArrivedAt: null, batchId: null,
  }
  ops.current = { active: [order], returns: [], batches: [], shifts: [] }
  const detail = (customerName: string) => ({
    ...order, customerName, items: [], events: [], amendment: null, taxId: null,
    driverName: null, driverPhone: null,
  })
  let detailCalls = 0
  let resolveStale!: (value: unknown) => void
  let resolveFresh!: (value: unknown) => void
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/operations') return ops.current
    if (path === '/store/me/orders/order-1') {
      detailCalls += 1
      if (detailCalls === 1) return detail('Inicial')
      if (detailCalls === 2) return new Promise((resolve) => { resolveStale = resolve })
      return new Promise((resolve) => { resolveFresh = resolve })
    }
    return []
  })

  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  const detailsButton = wrapper.findAll('button').find((button) => button.text() === 'Detalhes')!
  await detailsButton.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Pedido — Inicial')

  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  await flushPromises()
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'store-orders' } }))
  resolveStale(detail('Obsoleto'))
  await flushPromises()

  // The trailing authoritative request is still pending: the stale detail must not flash.
  expect(wrapper.text()).toContain('Pedido — Inicial')
  expect(wrapper.text()).not.toContain('Pedido — Obsoleto')

  resolveFresh(detail('Atual'))
  await flushPromises()
  expect(wrapper.text()).toContain('Pedido — Atual')
  wrapper.unmount()
})

it('runs no timer-backed refresh while Push is healthy and the page is visible', async () => {
  vi.stubEnv('VITE_DISABLE_POLLING', 'false')
  vi.stubEnv('VITE_OPERATIONAL_POLL_INTERVAL_MS', '60000')
  setPushHealth('healthy')
  vi.useFakeTimers()
  const wrapper = mount(StoreOrdersView)
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(180_000)
  expect(api).toHaveBeenCalledTimes(1)
  wrapper.unmount()
})

it('polls the snapshot once per interval only while Push is unhealthy and visible', async () => {
  vi.stubEnv('VITE_DISABLE_POLLING', 'false')
  vi.stubEnv('VITE_OPERATIONAL_POLL_INTERVAL_MS', '60000')
  setPushHealth('unhealthy')
  vi.useFakeTimers()
  const wrapper = mount(StoreOrdersView)
  await vi.advanceTimersByTimeAsync(0)
  expect(api).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(api).toHaveBeenCalledTimes(3)
  setPushHealth('healthy')
  await vi.advanceTimersByTimeAsync(180_000)
  expect(api).toHaveBeenCalledTimes(3)
  wrapper.unmount()
})

it('creates a corrective delivery from an API-advertised Customer address without exposing a raw UUID field', async () => {
  const order = {
    id: 'order-1', customerName: 'Cliente', customerPhone: null, totalCents: 1000,
    status: 'DELIVERED', isFirstOrder: false, createdAt: '2026-07-21T12:00:00Z',
    fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE', changeForCents: null,
    addressText: 'Rua Original, 1', note: null, cancelRequestedAt: null, cancelRequestNote: null,
    driverId: null, driverRequestedAt: null, driverRequestTarget: null,
    driverRequestRefusedAt: null, driverArrivedAt: null, batchId: null,
  }
  ops.current = { active: [order], returns: [], batches: [], shifts: [] }
  const proposed = {
    id: '22222222-2222-4222-8222-222222222222', label: 'Trabalho',
    addressText: 'Rua Alternativa, 2', reference: null,
  }
  api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/store/me/operations') return ops.current
    if (path === '/store/me/orders/order-1') return {
      ...order, subtotalCents: 1000, deliveryFeeCents: 0, driverName: null, driverPhone: null,
      items: [{ id: '33333333-3333-4333-8333-333333333333', nameSnapshot: 'Item', quantity: 1, totalCents: 1000, note: null, options: [] }],
      events: [], amendment: null,
    }
    if (path === '/store/me/orders/order-1/incidents') return {
      incidents: [{
        id: '44444444-4444-4444-8444-444444444444', type: 'ITEM_MISSING', state: 'IN_CORRECTION',
        outcome: null, currentDeadlineAt: null, selectedResolution: 'START_CORRECTION',
        permittedCommands: ['CREATE_CORRECTION_RUN'], correctionAddress: proposed,
      }],
      orderCommands: [], fulfillmentRuns: [], routeChanges: [],
    }
    if (path.endsWith('/correction-runs') && init?.method === 'POST') return { runId: 'run-1' }
    return {}
  })
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  await wrapper.findAll('button').find((button) => button.text() === 'Detalhes')!.trigger('click')
  await flushPromises()
  expect(wrapper.text()).not.toContain('UUID de novo endereço')
  await wrapper.get('[data-testid="correction-destination"]').setValue('PROPOSED_DELIVERY')
  const quantity = wrapper.find('fieldset input[type="number"]')
  await quantity.setValue(1)
  await wrapper.get('[data-testid="create-correction-run"]').trigger('click')
  await flushPromises()
  const call = api.mock.calls.find(([path, init]) => path.endsWith('/correction-runs') && init?.method === 'POST')
  expect(JSON.parse(String(call?.[1]?.body))).toMatchObject({
    pickupMode: 'STORE_PICKUP', destinationAddressId: proposed.id,
  })
  wrapper.unmount()
})

it('uses the configured Store pickup proof instead of completing a correction directly', async () => {
  const order = {
    id: 'order-1', customerName: 'Cliente', customerPhone: null, totalCents: 1000,
    status: 'DELIVERED', isFirstOrder: false, createdAt: '2026-07-21T12:00:00Z',
    fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE', changeForCents: null,
    addressText: 'Rua Original, 1', note: null, cancelRequestedAt: null, cancelRequestNote: null,
    driverId: null, driverRequestedAt: null, driverRequestTarget: null,
    driverRequestRefusedAt: null, driverArrivedAt: null, batchId: null,
  }
  ops.current = { active: [order], returns: [], batches: [], shifts: [] }
  api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/store/me/operations') return ops.current
    if (path === '/store/me/orders/order-1') return {
      ...order, subtotalCents: 1000, deliveryFeeCents: 0, driverName: null, driverPhone: null,
      items: [], events: [], amendment: null,
    }
    if (path === '/store/me/orders/order-1/incidents') return {
      incidents: [],
      orderCommands: [],
      routeChanges: [],
      fulfillmentRuns: [{
        resourceKind: 'CORRECTION_RUN',
        runId: 'run-1',
        incidentId: 'incident-1',
        status: 'ARRIVED_STORE',
        legStatus: 'PENDING',
        pickupMode: 'STORE_PICKUP',
        pickupConfirmationMode: 'CLICK',
        dispatchTarget: 'GENERAL',
        assigned: true,
        payCents: 500,
        items: [],
      }],
    }
    if (path === '/store/me/correction-runs/run-1/pickup-proof') {
      return { mode: 'CLICK', pin: '123456', qrToken: null, qrExpiresAt: null }
    }
    if (path === '/store/me/correction-runs/run-1/pickup-confirm' && init?.method === 'POST') {
      return { runId: 'run-1', status: 'PICKED_UP' }
    }
    return {}
  })
  const wrapper = mount(StoreOrdersView)
  await flushPromises()
  await wrapper.findAll('button').find((button) => button.text() === 'Detalhes')!.trigger('click')
  await flushPromises()
  await wrapper.findAll('button').find((button) => button.text() === 'Abrir confirmação da coleta')!.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('123456')
  await wrapper.findAll('button').find((button) => button.text() === 'Confirmar coleta da reentrega')!.trigger('click')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/store/me/correction-runs/run-1/pickup-confirm', {
    method: 'POST',
    body: JSON.stringify({ method: 'CLICK' }),
  })
  expect(api.mock.calls.some(([path]) => path === '/store/me/correction-runs/run-1/pickup')).toBe(false)
  wrapper.unmount()
})
