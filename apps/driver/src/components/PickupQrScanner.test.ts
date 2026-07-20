import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { stop, decodeFromConstraints } = vi.hoisted(() => ({ stop: vi.fn(), decodeFromConstraints: vi.fn() }))
vi.mock('@zxing/browser', () => ({
  BrowserQRCodeReader: class {
    decodeFromConstraints = decodeFromConstraints
  },
}))

import PickupQrScanner from './PickupQrScanner.vue'

describe('PickupQrScanner', () => {
  beforeEach(() => {
    stop.mockReset()
    decodeFromConstraints.mockReset()
    decodeFromConstraints.mockImplementation(async (_constraints, _video, callback) => {
      callback({ getText: () => 'hqr1.opaque' }, undefined)
      return { stop }
    })
  })

  it('emits one decoded token and stops capture without displaying it', async () => {
    const wrapper = mount(PickupQrScanner, { attachTo: document.body })
    await vi.waitFor(() => expect(wrapper.emitted('decoded')).toEqual([['hqr1.opaque']]))
    expect(wrapper.text()).not.toContain('hqr1.opaque')
    await wrapper.vm.$nextTick()
    expect(stop).toHaveBeenCalled()
    wrapper.unmount()
  })

  it('shows an actionable camera error and releases capture on unmount', async () => {
    decodeFromConstraints.mockRejectedValue(new DOMException('denied', 'NotAllowedError'))
    const wrapper = mount(PickupQrScanner)
    await vi.waitFor(() => expect(wrapper.text()).toContain('Permita o acesso à câmera'))
    expect(wrapper.emitted('error')).toBeTruthy()
    wrapper.unmount()
  })
})
