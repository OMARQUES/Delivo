import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import StoreProfileView from './StoreProfileView.vue'
import { storeAvailability } from '../../lib/store-availability'

const store = {
  id: 'store-1', name: 'Demo', slug: 'demo', category: 'OTHER', phone: '',
  addressText: 'Rua A', lat: -23.5, lng: -46.6, logoKey: null,
  deliveryFeeMode: 'FIXED', deliveryFixedFeeCents: 500,
  deliveryMinFeeCents: null, deliveryPerKmCents: null, deliveryMaxKm: null,
  minOrderCents: null, deliveryEtaMinutes: [20, 40], pickupEtaMinutes: [10, 20],
  isPaused: false, openingHours: [], pixKey: null, pickupConfirmationMode: 'CLICK',
} as const

const mocks = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../../lib/api', () => ({ api: mocks.api }))

beforeEach(() => {
  vi.clearAllMocks()
  storeAvailability.sync(false)
  mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/store/me' && !init?.method) return { ...store }
    if (path === '/store/me' && init?.method === 'PATCH') return { ...store, isPaused: true }
    return undefined
  })

})

describe('StoreProfileView availability synchronization', () => {
  it('saves the Store pickup confirmation preference', async () => {
    const wrapper = mount(StoreProfileView, { global: { stubs: { MapPicker: true } } })
    await flushPromises()
    const select = wrapper.findAll('select').find((node) => node.text().includes('Conferir PIN'))!
    await select.setValue('QR')
    await wrapper.findAll('button').find((button) => button.text() === 'Salvar')!.trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/store/me', expect.objectContaining({ body: expect.stringContaining('"pickupConfirmationMode":"QR"') }))
  })

  it('uses the shared isPaused value and synchronizes a successful full Profile save', async () => {
    const wrapper = mount(StoreProfileView, {
      global: { stubs: { MapPicker: true } },
    })
    await flushPromises()
    const checkbox = wrapper.get('input[type="checkbox"]')
    expect((checkbox.element as HTMLInputElement).checked).toBe(false)

    storeAvailability.sync(true)
    await flushPromises()
    expect((checkbox.element as HTMLInputElement).checked).toBe(true)

    await wrapper.findAll('button').find((button) => button.text() === 'Salvar')!.trigger('click')
    await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/store/me', expect.objectContaining({
      method: 'PATCH',
      body: expect.stringContaining('"isPaused":true'),
    }))
    expect(storeAvailability.isPaused.value).toBe(true)
  })
})
