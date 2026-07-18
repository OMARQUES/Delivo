import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const push = vi.hoisted(() => ({
  prepare: vi.fn(), enable: vi.fn(), refresh: vi.fn(), disable: vi.fn(), stopForeground: vi.fn(),
  pushConfigured: vi.fn(),
}))
vi.mock('../lib/push', () => ({
  pushConfigured: push.pushConfigured,
  webPushFor: () => push,
}))

import CustomerPushControl from './CustomerPushControl.vue'

describe('CustomerPushControl', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    push.pushConfigured.mockReturnValue(true)
    push.prepare.mockResolvedValue('ready')
    push.refresh.mockResolvedValue('off')
    push.enable.mockResolvedValue('ok')
  })

  it('refreshes a prior grant on mount without requesting permission', async () => {
    const wrapper = mount(CustomerPushControl)
    await vi.waitFor(() => expect(push.refresh).toHaveBeenCalledTimes(1))
    expect(push.prepare).toHaveBeenCalledTimes(1)
    expect(push.enable).not.toHaveBeenCalled()
    expect(wrapper.get('button').text()).toContain('Ativar alertas')
  })

  it('activates from the explicit button and announces the result', async () => {
    const wrapper = mount(CustomerPushControl)
    await vi.waitFor(() => expect(push.refresh).toHaveBeenCalledTimes(1))
    await wrapper.get('button').trigger('click')
    await vi.waitFor(() => expect(push.enable).toHaveBeenCalledTimes(1))
    expect(wrapper.get('[role="status"]').text()).toContain('ativados')
  })

  it('renders nothing when Firebase public configuration is absent', () => {
    push.pushConfigured.mockReturnValue(false)
    expect(mount(CustomerPushControl).html()).toBe('<!--v-if-->')
  })
})
