import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import DeliveriesView from './DeliveriesView.vue'

const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(async () => ({ active: [], returns: [] })))
vi.mock('../lib/api', () => ({ api, apiBlob: vi.fn() }))
vi.mock('vue-router', () => ({ RouterLink: { template: '<a><slot /></a>' } }))

function activeTask(over: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1', orderId: 'order-1', jobId: 'job-1', jobStatus: 'IN_ROUTE',
    assignmentId: 'asg-1', status: 'ACTIVE',
    origin: 'ORIGINAL', fulfillment: 'DELIVERY', pickupSource: 'STORE', pickupMode: 'CLICK', custodyHeld: true,
    arrivedDestination: true,
    payCents: 500, paymentMethod: 'PIX_ONLINE', totalCents: 2500, changeForCents: null, deliveryFeeCents: 500, note: null,
    storeName: 'Loja', storeAddressText: 'Origem', storeLat: -23.5, storeLng: -46.6, storePhone: '11999999999',
    customerName: 'Cliente', customerPhone: null, destAddressText: 'Destino', destAddressReference: null,
    destLat: -23.4, destLng: -46.5, incident: null, addressChange: null, rescue: null, ...over,
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  api.mockImplementation(async (path: string) => path === '/driver/operations' ? { active: [], returns: [] } : {})
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
})

it('reads active work once and refreshes for deliveries and conversation topics only', async () => {
  const wrapper = mount(DeliveriesView); await flushPromises(); expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/driver/operations')
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-deliveries' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-offers' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'order-conversations' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(3); wrapper.unmount()
})

it('loads more operations without replacing active work', async () => {
  api.mockImplementation(async (path: string) => {
    if (path === '/driver/operations') {
      return { active: [activeTask()], returns: [], rescueSources: [], nextCursor: 'page-2' }
    }
    if (path === '/driver/operations?cursor=page-2') {
      return {
        active: [activeTask({ taskId: 'task-2', jobId: 'job-2', customerName: 'Bia' })],
        returns: [],
        rescueSources: [],
        nextCursor: null,
      }
    }
    return {}
  })

  const wrapper = mount(DeliveriesView)
  await flushPromises()
  await wrapper.get('[data-testid="load-more-driver-operations"]').trigger('click')
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/driver/operations?cursor=page-2')
  expect(wrapper.text()).toContain('Cliente')
  expect(wrapper.text()).toContain('Bia')
  wrapper.unmount()
})

it('delivers an active task with the customer code', async () => {
  api.mockImplementation(async (path: string) => path === '/driver/operations' ? { active: [activeTask()], returns: [] } : {})
  const wrapper = mount(DeliveriesView); await flushPromises()
  await wrapper.get('input[aria-label="Código de recebimento do cliente"]').setValue('123456')
  await wrapper.get('button.bg-green-600').trigger('click'); await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/fulfillment-tasks/task-1/deliver', expect.objectContaining({
    method: 'POST', body: expect.stringContaining('"code":"123456"'),
  }))
  wrapper.unmount()
})

it('reports a delivery attempt with the required location proof', async () => {
  api.mockImplementation(async (path: string) => path === '/driver/operations' ? { active: [activeTask()], returns: [] } : {})
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: { getCurrentPosition: (ok: (p: GeolocationPosition) => void) => ok({ coords: { latitude: -23.5, longitude: -46.6, accuracy: 10 }, timestamp: Date.parse('2026-07-25T12:00:00Z') } as GeolocationPosition) },
  })
  const wrapper = mount(DeliveriesView); await flushPromises()
  const select = wrapper.get('select[aria-label="Registrar problema na entrega"]')
  ;(select.element as HTMLSelectElement).value = 'CUSTOMER_UNAVAILABLE'
  await select.trigger('change'); await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/fulfillment-tasks/task-1/delivery-attempt', expect.objectContaining({
    method: 'POST', body: expect.stringContaining('"reason":"CUSTOMER_UNAVAILABLE"'),
  }))
  const call = api.mock.calls.find(([p]) => String(p).endsWith('/delivery-attempt'))
  expect(String(call?.[1]?.body)).toContain('"location"')
  wrapper.unmount()
})

it('lets the assigned driver stop an unsafe pickup before taking custody', async () => {
  api.mockImplementation(async (path: string) => path === '/driver/operations'
    ? { active: [activeTask({ status: 'READY', custodyHeld: false })], returns: [] } : {})
  vi.stubGlobal('prompt', vi.fn(() => 'risco identificado antes da coleta'))
  const wrapper = mount(DeliveriesView); await flushPromises()
  await wrapper.get('button[data-testid="unsafe-before-pickup-task-1"]').trigger('click'); await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/fulfillment-tasks/task-1/unsafe', expect.objectContaining({
    method: 'POST', body: expect.stringContaining('"note":"risco identificado antes da coleta"'),
  }))
  wrapper.unmount()
})

it('declares a return obligation', async () => {
  api.mockImplementation(async (path: string) => path === '/driver/operations' ? {
    active: [],
    returns: [{ obligationId: 'ret-1', taskId: 'task-1', orderId: 'order-1', status: 'OPEN', storeName: 'Loja', storeAddressText: 'Rua A', driverReturnedAt: null, totalPayCents: 300 }],
  } : {})
  const wrapper = mount(DeliveriesView); await flushPromises()
  await wrapper.get('button').trigger('click'); await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/return-obligations/ret-1/declare', { method: 'POST' })
  wrapper.unmount()
})

it('submits cargo damage only through a draft with required private evidence', async () => {
  api.mockImplementation(async (path: string) => {
    if (path === '/driver/operations') return { active: [activeTask()], returns: [] }
    if (path === '/driver/fulfillment-tasks/task-1/incident-drafts') return { id: 'draft-1' }
    return {}
  })
  const wrapper = mount(DeliveriesView)
  await flushPromises()
  await wrapper.get('select[aria-label="Categoria da avaria"]').setValue('CRUSHED')
  const file = new File(['image'], 'damage.jpg', { type: 'image/jpeg' })
  Object.defineProperty(
    wrapper.get('input[aria-label="Fotos da avaria"]').element,
    'files',
    { configurable: true, value: [file] },
  )
  await wrapper.get('input[aria-label="Fotos da avaria"]').trigger('change')
  await wrapper.get('button[data-testid="submit-damage-task-1"]').trigger('click')
  await flushPromises()

  expect(api).toHaveBeenCalledWith(
    '/driver/fulfillment-tasks/task-1/incident-drafts',
    expect.objectContaining({ method: 'POST', body: expect.stringContaining('"damageCategory":"CRUSHED"') }),
  )
  expect(api).toHaveBeenCalledWith(
    '/incident-drafts/draft-1/evidence/1',
    expect.objectContaining({ method: 'PUT', body: file }),
  )
  expect(api).toHaveBeenCalledWith(
    '/incident-drafts/draft-1/submit',
    expect.objectContaining({ method: 'POST' }),
  )
  expect(api.mock.calls.some(([path]) => String(path).endsWith('/damage'))).toBe(false)
  wrapper.unmount()
})
