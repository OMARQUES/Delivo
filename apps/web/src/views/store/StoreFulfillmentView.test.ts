import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import StoreFulfillmentView from './StoreFulfillmentView.vue'

const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>())
vi.mock('../../lib/api', () => ({ api }))

const EMPTY = { tasks: [], returns: [], incidents: [], nextCursor: null }

function task(over: Record<string, unknown> = {}) {
  return {
    taskId: 'task-1', orderId: 'order-1', orderStatus: 'READY',
    cancelRequestedAt: null, cancelRequestNote: null,
    status: 'READY', origin: 'ORIGINAL', fulfillment: 'DELIVERY',
    customerName: 'Ana', destAddressText: 'Rua B, 20', destAddressReference: null, totalCents: 2500,
    paymentMethod: 'PIX_ONLINE', jobId: null, jobStatus: null, pickupSource: null, target: null,
    assignmentId: null, driverUserId: null, driverName: null, pickupMode: null, payCents: null,
    dispatchable: true, incident: null, ...over,
  }
}

function mockFulfillment(payload: Record<string, unknown>) {
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/fulfillment') return { ...EMPTY, ...payload }
    if (path === '/store/me/driver-management') return { links: [] }
    return {}
  })
}

beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  mockFulfillment({})
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
})

it('reads the store fulfillment snapshot once on mount', async () => {
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/store/me/fulfillment')
  wrapper.unmount()
})

it('loads the next operational page without replacing the current cards', async () => {
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/fulfillment') {
      return { ...EMPTY, tasks: [task()], nextCursor: 'page-2' }
    }
    if (path === '/store/me/fulfillment?cursor=page-2') {
      return { ...EMPTY, tasks: [task({ taskId: 'task-2', customerName: 'Bia' })] }
    }
    if (path === '/store/me/driver-management') return { links: [] }
    return {}
  })

  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()
  await wrapper.get('[data-testid="load-more-fulfillment"]').trigger('click')
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/store/me/fulfillment?cursor=page-2')
  expect(wrapper.text()).toContain('Ana')
  expect(wrapper.text()).toContain('Bia')
  wrapper.unmount()
})

it('advances the commercial order from the same operational card', async () => {
  mockFulfillment({
    tasks: [task({ status: 'PLANNED', orderStatus: 'PENDING', dispatchable: false })],
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()

  await wrapper.findAll('button').find((button) => button.text() === 'Aceitar pedido')!.trigger('click')
  await flushPromises()

  const call = api.mock.calls.find(([path]) => path === '/store/me/orders/order-1/status')
  expect(call?.[1]).toMatchObject({ method: 'PATCH' })
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({ to: 'ACCEPTED' })
  wrapper.unmount()
})

it('approves or rejects a Customer cancellation request in Operação', async () => {
  mockFulfillment({
    tasks: [task({
      status: 'PLANNED',
      orderStatus: 'PREPARING',
      cancelRequestedAt: '2026-07-27T12:00:00.000Z',
      cancelRequestNote: 'Não preciso mais',
      dispatchable: false,
    })],
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()

  expect(wrapper.text()).toContain('Não preciso mais')
  await wrapper.findAll('button').find((button) => button.text() === 'Negar cancelamento')!.trigger('click')
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/store/me/orders/order-1/cancel-request/deny', { method: 'POST' })
  wrapper.unmount()
})

it('proposes an item reduction from Operação', async () => {
  mockFulfillment({
    tasks: [task({ status: 'PLANNED', orderStatus: 'ACCEPTED', dispatchable: false })],
  })
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/fulfillment') {
      return {
        ...EMPTY,
        tasks: [task({ status: 'PLANNED', orderStatus: 'ACCEPTED', dispatchable: false })],
      }
    }
    if (path === '/store/me/driver-management') return { links: [] }
    if (path === '/store/me/orders/order-1') {
      return {
        id: 'order-1',
        status: 'ACCEPTED',
        amendment: null,
        items: [{ id: 'item-1', nameSnapshot: 'Pizza', quantity: 2 }],
      }
    }
    return {}
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()

  await wrapper.findAll('button').find((button) => button.text() === 'Ajustar itens')!.trigger('click')
  await flushPromises()
  await wrapper.get('input[aria-label="Nova quantidade de Pizza"]').setValue('1')
  await wrapper.findAll('button').find((button) => button.text() === 'Enviar alteração')!.trigger('click')
  await flushPromises()

  const call = api.mock.calls.find(([path]) => path === '/store/me/orders/order-1/amendments')
  expect(call?.[1]?.method).toBe('POST')
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({
    items: [{ orderItemId: 'item-1', newQuantity: 1 }],
  })
  wrapper.unmount()
})

it('requires a Store-authored reason before directly cancelling an order', async () => {
  mockFulfillment({
    tasks: [task({ status: 'PLANNED', orderStatus: 'ACCEPTED', dispatchable: false })],
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()

  await wrapper.findAll('button').find((button) => button.text() === 'Cancelar pedido')!.trigger('click')
  const confirm = wrapper.findAll('button').find((button) => button.text() === 'Confirmar cancelamento')!
  expect(confirm.attributes('disabled')).toBeDefined()
  await wrapper.get('input[aria-label="Motivo do cancelamento"]').setValue('Item indisponível')
  await confirm.trigger('click')
  await flushPromises()

  const call = api.mock.calls.find(([path]) => path === '/store/me/orders/order-1/status')
  expect(JSON.parse(String(call?.[1]?.body))).toEqual({
    to: 'CANCELLED',
    reason: 'Item indisponível',
  })
  wrapper.unmount()
})

it('dispatches the selected ready tasks as one job', async () => {
  mockFulfillment({ tasks: [task(), task({ taskId: 'task-2', customerName: 'Bia' })] })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()

  const boxes = wrapper.findAll('input[type="checkbox"]')
  expect(boxes).toHaveLength(2)
  await boxes[0]!.trigger('change')
  await boxes[1]!.trigger('change')

  const dispatch = wrapper.findAll('button').find((b) => b.text().includes('Despachar 2'))
  expect(dispatch).toBeTruthy()
  await dispatch!.trigger('click')
  await flushPromises()

  const call = api.mock.calls.find(([p]) => p === '/store/me/delivery-jobs')
  expect(call).toBeTruthy()
  const body = JSON.parse(String(call![1]!.body)) as { taskIds: string[]; target: string }
  expect(body.taskIds).toEqual(['task-1', 'task-2'])
  expect(body.target).toBe('GENERAL')
  wrapper.unmount()
})

it('confirms a CLICK pickup for the job after opening the proof', async () => {
  mockFulfillment({
    tasks: [task({ dispatchable: false, jobId: 'job-1', jobStatus: 'ASSIGNED', driverName: 'Duda', pickupMode: 'CLICK' })],
  })
  api.mockImplementation(async (path: string) => {
    if (path === '/store/me/fulfillment') {
      return { ...EMPTY, tasks: [task({ dispatchable: false, jobId: 'job-1', jobStatus: 'ASSIGNED', driverName: 'Duda', pickupMode: 'CLICK' })] }
    }
    if (path === '/store/me/driver-management') return { links: [] }
    if (path === '/store/me/delivery-jobs/job-1/pickup-proof') return { mode: 'CLICK', pin: '123456', qrToken: null, qrExpiresAt: null }
    return {}
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()

  await wrapper.findAll('button').find((b) => b.text() === 'Confirmar coleta')!.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('PIN 123456')

  await wrapper.findAll('button').find((b) => b.text() === 'Entreguei ao entregador')!.trigger('click')
  await flushPromises()
  const call = api.mock.calls.find(([p]) => p === '/store/me/delivery-jobs/job-1/pickup-confirm')
  expect(JSON.parse(String(call![1]!.body))).toEqual({ method: 'CLICK' })
  wrapper.unmount()
})

it('settles a counter pickup with the customer code', async () => {
  mockFulfillment({
    tasks: [task({ fulfillment: 'PICKUP', status: 'ACTIVE', dispatchable: false, destAddressText: null })],
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()

  await wrapper.get('input[aria-label="Código do cliente Ana"]').setValue('654321')
  await wrapper.findAll('button').find((b) => b.text() === 'Entregar ao cliente')!.trigger('click')
  await flushPromises()

  const call = api.mock.calls.find(([p]) => p === '/store/me/fulfillment-tasks/task-1/handoff')
  expect(JSON.parse(String(call![1]!.body))).toEqual({ code: '654321' })
  wrapper.unmount()
})

it('confirms a return obligation', async () => {
  mockFulfillment({
    returns: [{ obligationId: 'ret-1', taskId: 'task-1', orderId: 'order-1', status: 'AWAITING_CONFIRMATION', driverName: 'Duda', driverReturnedAt: '2026-07-25T12:00:00Z', totalPayCents: 300 }],
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()
  await wrapper.findAll('button').find((b) => b.text() === 'Recebi de volta')!.trigger('click')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/store/me/return-obligations/ret-1/confirm', { method: 'POST' })
  wrapper.unmount()
})

it('resolves a cargo damage incident in place', async () => {
  mockFulfillment({
    incidents: [{ id: 'inc-1', family: 'CARGO_DAMAGE', type: 'GOODS_DAMAGED_IN_TRANSIT', visibility: 'INTERNAL', orderId: 'order-1', affectedTaskId: 'task-1', currentDeadlineAt: null }],
  })
  const wrapper = mount(StoreFulfillmentView)
  await flushPromises()
  await wrapper.findAll('button').find((b) => b.text() === 'Reenviar')!.trigger('click')
  await flushPromises()
  const call = api.mock.calls.find(([p]) => p === '/store/me/incidents/inc-1/damage-resolution')
  expect(JSON.parse(String(call![1]!.body))).toEqual({ resolution: 'REPLACEMENT' })
  wrapper.unmount()
})
