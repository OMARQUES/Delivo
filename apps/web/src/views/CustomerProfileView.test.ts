import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import CustomerProfileView from './CustomerProfileView.vue'

const mocks = vi.hoisted(() => ({ api: vi.fn() }))
vi.mock('../lib/api', () => ({ api: mocks.api }))

describe('CustomerProfileView', () => {
  beforeEach(() => { vi.stubGlobal('confirm', vi.fn(() => true)); mocks.api.mockReset() })

  it('shows and rotates a fixed code using authoritative response', async () => {
    mocks.api.mockResolvedValueOnce({ mode: 'FIXED', code: '123456', version: 1 })
      .mockResolvedValueOnce({ mode: 'FIXED', code: '654321', version: 2 })
    const wrapper = mount(CustomerProfileView); await flushPromises()
    expect(wrapper.text()).toContain('123456')
    await wrapper.get('button').trigger('click'); await flushPromises()
    expect(mocks.api).toHaveBeenCalledWith('/me/handoff-code/rotate', { method: 'POST', body: '{}' })
    expect(wrapper.text()).toContain('654321')
  })

  it('hides rotation in per-order mode', async () => {
    mocks.api.mockResolvedValue({ mode: 'PER_ORDER', code: null, version: 3 })
    const wrapper = mount(CustomerProfileView); await flushPromises()
    expect(wrapper.text()).toContain('Código diferente por pedido')
    expect(wrapper.find('button').exists()).toBe(false)
  })
})
