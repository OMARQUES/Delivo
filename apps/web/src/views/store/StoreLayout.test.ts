import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import StoreLayout from './StoreLayout.vue'

const push = vi.hoisted(() => ({
  enablePush: vi.fn(),
  preparePush: vi.fn(),
  pushConfigured: vi.fn(),
  refreshPushRegistration: vi.fn(),
  stopPushForegroundListener: vi.fn(),
}))
const mocks = vi.hoisted(() => ({ api: vi.fn() }))

vi.mock('../../lib/push', () => push)
vi.mock('../../lib/api', () => ({ api: mocks.api }))

function mountLayout() {
  return mount(StoreLayout, {
    global: {
      stubs: {
        RouterLink: { template: '<a><slot /></a>' },
        RouterView: { template: '<div />' },
      },
    },
  })
}

function alertButton(wrapper: ReturnType<typeof mountLayout>) {
  return wrapper.findAll('button').find((button) => button.text().includes('Ativar alertas'))
}

beforeEach(() => {
  vi.clearAllMocks()
  push.pushConfigured.mockReturnValue(true)
  push.preparePush.mockResolvedValue('ready')
  push.refreshPushRegistration.mockResolvedValue('off')
  push.enablePush.mockResolvedValue('ok')
  mocks.api.mockImplementation(async (path: string) => {
    if (path === '/store/me') return { isPaused: false }
    return undefined
  })
})

describe('StoreLayout push and availability', () => {
  it('refreshes granted Push automatically on mount', async () => {
    const wrapper = mountLayout()
    await flushPromises()
    expect(push.preparePush).toHaveBeenCalledTimes(1)
    expect(push.refreshPushRegistration).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('explains a notification permission already blocked by the browser', async () => {
    push.refreshPushRegistration.mockResolvedValue('denied')
    const wrapper = mountLayout()
    await flushPromises()
    expect(wrapper.text()).toContain('Permita notificações nas configurações do navegador')
    expect(alertButton(wrapper)).toBeUndefined()
    wrapper.unmount()
  })

  it('shows safe actionable copy for Push Service unavailable', async () => {
    push.refreshPushRegistration.mockResolvedValue('push-service-unavailable')
    const wrapper = mountLayout()
    await flushPromises()
    expect(wrapper.text()).toContain('serviço de notificações do navegador está indisponível')
    expect(wrapper.text()).not.toContain('AbortError')
    wrapper.unmount()
  })

  it('starts Push activation before awaiting an unpause mutation', async () => {
    let resolvePatch!: (value: { isPaused: boolean }) => void
    mocks.api.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/store/me' && !init?.method) return Promise.resolve({ isPaused: true })
      return new Promise<{ isPaused: boolean }>((resolve) => { resolvePatch = resolve })
    })
    let resolvePush!: (value: 'ok') => void
    push.enablePush.mockReturnValue(new Promise((resolve) => { resolvePush = resolve }))
    const wrapper = mountLayout()
    await flushPromises()
    const toggle = wrapper.findAll('button').find((button) => button.text().includes('Pedidos pausados'))!
    const pending = toggle.trigger('click')
    await Promise.resolve()
    expect(push.enablePush).toHaveBeenCalledTimes(1)
    expect(mocks.api).toHaveBeenCalledWith('/store/me', expect.objectContaining({ method: 'PATCH' }))
    resolvePatch({ isPaused: false })
    resolvePush('ok')
    await pending
    await flushPromises()
    expect(wrapper.text()).toContain('Recebendo pedidos')
    wrapper.unmount()
  })

  it('does not roll back unpause when Push activation fails', async () => {
    mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/store/me' && !init?.method) return { isPaused: true }
      return { isPaused: false }
    })
    push.enablePush.mockResolvedValue('registration-failed')
    const wrapper = mountLayout()
    await flushPromises()
    await wrapper.findAll('button').find((button) => button.text().includes('Pedidos pausados'))!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Não foi possível ativar alertas')
    expect(wrapper.text()).toContain('Recebendo pedidos')
    wrapper.unmount()
  })

  it('pauses without disabling Push and disables repeated availability clicks while saving', async () => {
    let resolvePatch!: (value: { isPaused: boolean }) => void
    mocks.api.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/store/me' && !init?.method) return Promise.resolve({ isPaused: false })
      return new Promise<{ isPaused: boolean }>((resolve) => { resolvePatch = resolve })
    })
    const wrapper = mountLayout()
    await flushPromises()
    const toggle = wrapper.findAll('button').find((button) => button.text().includes('Recebendo pedidos'))!
    const first = toggle.trigger('click')
    await flushPromises()
    expect(toggle.attributes('disabled')).toBeDefined()
    await toggle.trigger('click')
    expect(mocks.api).toHaveBeenCalledTimes(2)
    expect(push.enablePush).not.toHaveBeenCalled()
    resolvePatch({ isPaused: true })
    await first
    wrapper.unmount()
  })

  it('surfaces missing Firebase configuration', async () => {
    push.pushConfigured.mockReturnValue(false)
    const wrapper = mountLayout()
    await flushPromises()
    expect(wrapper.text()).toContain('Alertas ainda não configurados.')
    expect(alertButton(wrapper)).toBeUndefined()
    wrapper.unmount()
  })
})
