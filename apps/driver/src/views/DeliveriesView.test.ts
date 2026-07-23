import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, expect, it, vi } from 'vitest'
import DeliveriesView from './DeliveriesView.vue'
const api = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<unknown>>(async () => []))
const apiBlob = vi.hoisted(() => vi.fn<(path: string, init?: RequestInit) => Promise<Blob>>(async () => new Blob(['evidence'], { type: 'image/jpeg' })))
vi.mock('../lib/api', () => ({ api, apiBlob }))
beforeEach(() => {
  vi.restoreAllMocks()
  api.mockReset()
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations'
    ? { active: [], returns: [] }
    : [])
  apiBlob.mockReset()
  apiBlob.mockResolvedValue(new Blob(['evidence'], { type: 'image/jpeg' }))
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
})
it('loads hot active+returns once and refreshes for deliveries and conversation badges', async () => {
  const wrapper = mount(DeliveriesView); await flushPromises(); expect(api).toHaveBeenCalledTimes(1)
  expect(api).toHaveBeenCalledWith('/driver/deliveries/operations')
  expect(api.mock.calls.some(([path]) => path.includes('scope=done'))).toBe(false)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-deliveries' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'driver-offers' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
  window.dispatchEvent(new CustomEvent('delivery:push', { detail: { topic: 'order-conversations' } })); await flushPromises()
  expect(api).toHaveBeenCalledTimes(3); wrapper.unmount()
})

it('loads completed history lazily only when its disclosure opens', async () => {
  const wrapper = mount(DeliveriesView); await flushPromises()
  expect(api.mock.calls.some(([path]) => path.includes('scope=done'))).toBe(false)
  const details = wrapper.get('details')
  ;(details.element as HTMLDetailsElement).open = true
  await details.trigger('toggle')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/deliveries?scope=done')
  wrapper.unmount()
})

it('loads return evidence by logical id and revokes object URLs on unmount', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations' ? {
    active: [],
    returns: [{
      id: 'order-1', storeName: 'Loja', storeAddressText: 'Rua A', returnPhotoCount: 1,
      returnEvidence: [descriptor], returnedAt: null, driverReturnedAt: null,
    }],
  } : [])
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:driver-evidence')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(DeliveriesView)
  await flushPromises()

  expect(apiBlob).toHaveBeenCalledWith('/return-evidence/evidence-1')
  expect(createUrl).toHaveBeenCalled()
  wrapper.unmount()
  expect(revokeUrl).toHaveBeenCalledWith('blob:driver-evidence')
})

it('revokes an object URL created after the view unmounts during an in-flight read', async () => {
  const descriptor = { id: 'evidence-1', contentType: 'image/jpeg', createdAt: '2026-07-19T12:00:00Z' }
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations' ? {
    active: [],
    returns: [{
      id: 'order-1', storeName: 'Loja', storeAddressText: 'Rua A', returnPhotoCount: 1,
      returnEvidence: [descriptor], returnedAt: null, driverReturnedAt: null,
    }],
  } : [])
  let resolveBlob!: (blob: Blob) => void
  apiBlob.mockReturnValueOnce(new Promise((resolve) => { resolveBlob = resolve }))
  const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:driver-late')
  const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

  const wrapper = mount(DeliveriesView)
  await flushPromises()
  wrapper.unmount()
  resolveBlob(new Blob(['evidence'], { type: 'image/jpeg' }))
  await flushPromises()

  expect(createUrl).toHaveBeenCalled()
  expect(revokeUrl).toHaveBeenCalledWith('blob:driver-late')
})

it('lets the assigned driver stop an unsafe pickup before taking custody', async () => {
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations' ? {
    active: [{
      id: 'order-unsafe', status: 'READY', paymentMethod: 'PIX', changeForCents: null,
      totalCents: 2500, deliveryFeeCents: 500, addressText: 'Destino', addressReference: null,
      addressLat: -23.5, addressLng: -46.6, storeName: 'Loja', storeAddressText: 'Origem',
      storeLat: -23.5, storeLng: -46.6, storePhone: '11999999999', customerName: 'Cliente',
      customerPhone: null, note: null, createdAt: '2026-07-22T12:00:00Z', batchId: null,
      activeRecoveryRunId: null, driverArrivedAt: null, returnPendingAt: null, returnedAt: null,
      driverReturnedAt: null, conversationUnreadCount: 0, incident: null, routeChangeProposal: null,
    }],
    returns: [],
  } : {})
  vi.stubGlobal('prompt', vi.fn(() => 'risco identificado antes da coleta'))

  const wrapper = mount(DeliveriesView)
  await flushPromises()
  const unsafe = wrapper.get('button[data-testid="unsafe-before-pickup-order-unsafe"]')
  await unsafe.trigger('click')
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/driver/orders/order-unsafe/incidents/delivery-attempt', expect.objectContaining({
    method: 'POST',
    body: expect.stringContaining('"reason":"UNSAFE_DELIVERY"'),
  }))
  wrapper.unmount()
})

it('sends the required location proof contract when confirming store arrival', async () => {
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations' ? {
    active: [{
      id: 'order-arrival', status: 'READY', paymentMethod: 'PIX', changeForCents: null,
      totalCents: 2500, deliveryFeeCents: 500, addressText: 'Destino', addressReference: null,
      addressLat: -23.5, addressLng: -46.6, storeName: 'Loja', storeAddressText: 'Origem',
      storeLat: -23.5, storeLng: -46.6, storePhone: '11999999999', customerName: 'Cliente',
      customerPhone: null, note: null, createdAt: '2026-07-22T12:00:00Z', batchId: null,
      activeRecoveryRunId: null, driverArrivedAt: null, returnPendingAt: null, returnedAt: null,
      driverReturnedAt: null, conversationUnreadCount: 0, incident: null, routeChangeProposal: null,
    }],
    returns: [],
  } : {})
  const previousGeolocation = Object.getOwnPropertyDescriptor(navigator, 'geolocation')
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: {
      getCurrentPosition: (success: (position: GeolocationPosition) => void) => success({
        coords: { latitude: -23.5, longitude: -46.6, accuracy: 12 },
        timestamp: Date.parse('2026-07-22T12:00:00Z'),
      } as GeolocationPosition),
    },
  })

  const wrapper = mount(DeliveriesView)
  await flushPromises()
  await wrapper.get('button').trigger('click')
  await flushPromises()

  expect(api).toHaveBeenCalledWith('/driver/orders/order-arrival/arrived', expect.objectContaining({
    method: 'POST',
    body: expect.stringMatching(/"location":\{"lat":-23\.5,"lng":-46\.6,"accuracyM":12,"sampleTimestamp":"2026-07-22T12:00:00\.000Z"\}/),
  }))
  expect(api.mock.calls.find(([path]) => path === '/driver/orders/order-arrival/arrived')?.[1]?.body).toEqual(expect.stringContaining('"requestId"'))
  wrapper.unmount()
  if (previousGeolocation) Object.defineProperty(navigator, 'geolocation', previousGeolocation)
  else Reflect.deleteProperty(navigator, 'geolocation')
})

it('renders an assigned correction in the delivery workflow and confirms Store arrival', async () => {
  api.mockImplementation(async (path: string) => path === '/driver/deliveries/operations' ? {
    active: [],
    returns: [],
    correctionRuns: [{
      resourceKind: 'CORRECTION_RUN', runId: 'run-1', status: 'ASSIGNED',
      payCents: 500, pickupConfirmationMode: 'CLICK', storeName: 'Loja',
      storeAddressText: 'Rua Loja', destinationAddressText: 'Rua Cliente',
      destinationAddressReference: null,
    }],
  } : {})
  const previousGeolocation = Object.getOwnPropertyDescriptor(navigator, 'geolocation')
  Object.defineProperty(navigator, 'geolocation', {
    configurable: true,
    value: {
      getCurrentPosition: (success: (position: GeolocationPosition) => void) => success({
        coords: { latitude: -23.5, longitude: -46.6, accuracy: 5 },
        timestamp: Date.parse('2026-07-23T12:00:00Z'),
      } as GeolocationPosition),
    },
  })
  const wrapper = mount(DeliveriesView)
  await flushPromises()
  expect(wrapper.text()).toContain('Reentrega')
  const arrive = wrapper.findAll('button').find((button) => button.text() === 'Cheguei na loja')!
  await arrive.trigger('click')
  await flushPromises()
  expect(api).toHaveBeenCalledWith('/driver/correction-runs/run-1/arrived-store', expect.objectContaining({
    method: 'POST',
    body: expect.stringContaining('"requestId"'),
  }))
  wrapper.unmount()
  if (previousGeolocation) Object.defineProperty(navigator, 'geolocation', previousGeolocation)
  else Reflect.deleteProperty(navigator, 'geolocation')
})
