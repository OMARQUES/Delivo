import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import StoreLayout from './StoreLayout.vue'

const push = vi.hoisted(() => ({
  enablePush: vi.fn(),
  pushConfigured: vi.fn(),
  refreshPushRegistration: vi.fn(),
  stopPushForegroundListener: vi.fn(),
}))

vi.mock('../../lib/push', () => push)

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

beforeEach(() => {
  vi.clearAllMocks()
  push.pushConfigured.mockReturnValue(true)
  push.refreshPushRegistration.mockResolvedValue('off')
  push.enablePush.mockResolvedValue('ok')
})

describe('StoreLayout push activation', () => {
  it('explains a notification permission already blocked by the browser', async () => {
    push.refreshPushRegistration.mockResolvedValue('denied')

    const wrapper = mountLayout()
    await flushPromises()

    expect(wrapper.text()).toContain('Permita notificações nas configurações do navegador')
    expect(wrapper.find('button').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows denied feedback after activation instead of leaving an inert button', async () => {
    push.enablePush.mockResolvedValue('denied')
    const wrapper = mountLayout()
    await flushPromises()

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Permita notificações nas configurações do navegador')
    expect(wrapper.find('button').exists()).toBe(false)
    wrapper.unmount()
  })

  it('surfaces a retryable message when Firebase registration fails', async () => {
    push.enablePush.mockRejectedValue(new Error('provider detail must stay hidden'))
    const wrapper = mountLayout()
    await flushPromises()

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Não foi possível ativar alertas')
    expect(wrapper.text()).not.toContain('provider detail')
    expect(wrapper.find('button').exists()).toBe(true)
    wrapper.unmount()
  })

  it('announces successful activation and removes the activation control', async () => {
    const wrapper = mountLayout()
    await flushPromises()

    await wrapper.get('button').trigger('click')
    await flushPromises()

    expect(wrapper.text()).toContain('Alertas ativados.')
    expect(wrapper.find('button').exists()).toBe(false)
    wrapper.unmount()
  })

  it('surfaces unsupported browsers without offering an inert control', async () => {
    push.refreshPushRegistration.mockResolvedValue('unsupported')
    const wrapper = mountLayout()
    await flushPromises()

    expect(wrapper.text()).toContain('Este navegador não suporta alertas.')
    expect(wrapper.find('button').exists()).toBe(false)
    wrapper.unmount()
  })

  it('surfaces missing Firebase configuration', async () => {
    push.pushConfigured.mockReturnValue(false)
    const wrapper = mountLayout()
    await flushPromises()

    expect(wrapper.text()).toContain('Alertas ainda não configurados.')
    expect(wrapper.find('button').exists()).toBe(false)
    wrapper.unmount()
  })
})
