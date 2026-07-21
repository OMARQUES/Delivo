import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import StoreCatalogView from './StoreCatalogView.vue'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  route: { params: { storeSlug: 'demo-store' } },
}))

vi.mock('../lib/api', () => ({ api: mocks.api }))
vi.mock('vue-router', () => ({ useRoute: () => mocks.route }))
vi.mock('../stores/cart', () => ({
  useCartStore: () => ({
    addItem: vi.fn(),
    clear: vi.fn(),
    isEmpty: true,
    storeSlug: null,
    storeName: null,
    count: 0,
    subtotalCents: 0,
  }),
}))

const mountView = () => mount(StoreCatalogView, {
  global: {
    stubs: {
      RouterLink: { template: '<a><slot /></a>' },
      ProductModal: true,
    },
  },
})

beforeEach(() => mocks.api.mockReset())

describe('StoreCatalogView', () => {
  it('loads the Store header and catalog through one storefront request', async () => {
    mocks.api.mockResolvedValueOnce({
      store: {
        name: 'Demo Store', slug: 'demo-store', category: 'Lanches', phone: '4400000000',
        addressText: 'Rua Teste', logoKey: null, isOpen: true,
        deliveryEtaMinutes: [20, 30], pickupEtaMinutes: [10, 15], minOrderCents: 1000,
      },
      categories: [{
        id: 'category-1', name: 'Lanches', products: [{
          id: 'product-1', name: 'Burger', description: null, photoKey: null,
          basePriceCents: 2500, isAvailable: true, groups: [],
        }],
      }],
    })

    const wrapper = mountView()
    await flushPromises()

    expect(mocks.api).toHaveBeenCalledTimes(1)
    expect(mocks.api).toHaveBeenCalledWith('/stores/demo-store/storefront')
    expect(wrapper.text()).toContain('Demo Store')
    expect(wrapper.text()).toContain('Burger')
    wrapper.unmount()
  })

  it('preserves the public not-found state when the combined request fails', async () => {
    mocks.api.mockRejectedValueOnce(new Error('not found'))

    const wrapper = mountView()
    await flushPromises()

    expect(mocks.api).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('Loja não encontrada')
    wrapper.unmount()
  })
})
