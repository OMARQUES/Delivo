import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import DriverLayout from './DriverLayout.vue'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  enablePush: vi.fn(),
  preparePush: vi.fn(),
  pushConfigured: vi.fn(),
  refreshPushRegistration: vi.fn(),
  stopPushForegroundListener: vi.fn(),
  pushHealth: vi.fn(),
  subscribePushHealth: vi.fn(),
  logout: vi.fn(),
}))

vi.mock('../lib/api', () => ({ api: mocks.api }))
vi.mock('../lib/push', () => ({
  enablePush: mocks.enablePush,
  preparePush: mocks.preparePush,
  pushConfigured: mocks.pushConfigured,
  refreshPushRegistration: mocks.refreshPushRegistration,
  stopPushForegroundListener: mocks.stopPushForegroundListener,
  pushHealth: mocks.pushHealth,
  subscribePushHealth: mocks.subscribePushHealth,
}))
vi.mock('../stores/auth', () => ({ useAuthStore: () => ({ logout: mocks.logout }) }))
vi.mock('vue-router', () => ({ useRouter: () => ({ replace: vi.fn() }) }))

function mountLayout() {
  return mount(DriverLayout, {
    global: {
      stubs: {
        RouterLink: { template: '<a><slot /></a>' },
        RouterView: { template: '<div />' },
      },
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.pushConfigured.mockReturnValue(true)
  mocks.preparePush.mockResolvedValue('ready')
  mocks.refreshPushRegistration.mockResolvedValue('off')
  mocks.enablePush.mockResolvedValue('ok')
  mocks.pushHealth.mockReturnValue('unknown')
  mocks.subscribePushHealth.mockImplementation((listener: (state: string) => void) => {
    listener('unknown')
    return () => {}
  })
  mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/driver/me') return { isAvailable: false, pixKey: '' }
    if (path === '/driver/shifts/active') return null
    if (path === '/driver/links') return []
    if (path === '/driver/shift-authorizations') return []
    if (path === '/driver/shifts/recent') return []
    if (path === '/driver/me/availability') {
      const body = JSON.parse(String(init?.body)) as { isAvailable: boolean }
      return { isAvailable: body.isAvailable }
    }
    return undefined
  })
})

describe('DriverLayout push and availability', () => {
  it('handles automatic mount refresh without an unhandled rejection', async () => {
    const wrapper = mountLayout()
    await flushPromises()
    expect(mocks.preparePush).toHaveBeenCalledTimes(1)
    expect(mocks.refreshPushRegistration).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('starts Push activation in the unavailable-to-available click', async () => {
    let resolvePatch!: (value: { isAvailable: boolean }) => void
    mocks.api.mockImplementation((path: string) => {
      if (path === '/driver/me') return Promise.resolve({ isAvailable: false, pixKey: '' })
      if (path === '/driver/shifts/active') return Promise.resolve(null)
      if (path === '/driver/links') return Promise.resolve([])
      if (path === '/driver/shift-authorizations') return Promise.resolve([])
      if (path === '/driver/shifts/recent') return Promise.resolve([])
      if (path === '/driver/me/availability') {
        return new Promise<{ isAvailable: boolean }>((resolve) => { resolvePatch = resolve })
      }
      return Promise.resolve(undefined)
    })
    let resolvePush!: (value: 'ok') => void
    mocks.enablePush.mockReturnValue(new Promise((resolve) => { resolvePush = resolve }))
    const wrapper = mountLayout()
    await flushPromises()
    const toggle = wrapper.findAll('button').find((button) => button.text() === 'Indisponível')!
    const pending = toggle.trigger('click')
    await Promise.resolve()
    expect(mocks.enablePush).toHaveBeenCalledTimes(1)
    resolvePatch({ isAvailable: true })
    resolvePush('ok')
    await pending
    await flushPromises()
    expect(wrapper.text()).toContain('Disponível')
    wrapper.unmount()
  })

  it('keeps availability true when Push fails', async () => {
    mocks.enablePush.mockResolvedValue('push-service-unavailable')
    const wrapper = mountLayout()
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === 'Indisponível')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Disponível')
    expect(wrapper.text()).toContain('serviço de notificações do navegador está indisponível')
    wrapper.unmount()
  })

  it('becomes unavailable without disabling Push', async () => {
    mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/driver/me') return { isAvailable: true, pixKey: '' }
      if (path === '/driver/shifts/active') return null
      if (path === '/driver/links') return []
      if (path === '/driver/shift-authorizations') return []
      if (path === '/driver/shifts/recent') return []
      if (path === '/driver/me/availability') {
        const body = JSON.parse(String(init?.body)) as { isAvailable: boolean }
        return { isAvailable: body.isAvailable }
      }
      return undefined
    })
    const wrapper = mountLayout()
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === 'Disponível')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Indisponível')
    expect(mocks.enablePush).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows the same Push Service guidance as Store', async () => {
    mocks.refreshPushRegistration.mockResolvedValue('push-service-unavailable')
    const wrapper = mountLayout()
    await flushPromises()
    expect(wrapper.text()).toContain('serviço de notificações do navegador está indisponível')
    expect(wrapper.text()).not.toContain('AbortError')
    wrapper.unmount()
  })

  it('maps an unexpected activation rejection to generic retry copy', async () => {
    mocks.enablePush.mockRejectedValue(new Error('provider detail'))
    const wrapper = mountLayout()
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text() === 'Indisponível')!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Não foi possível ativar alertas. Tente novamente.')
    expect(wrapper.text()).not.toContain('provider detail')
    wrapper.unmount()
  })
})
