import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { toDataURL } = vi.hoisted(() => ({ toDataURL: vi.fn() }))
vi.mock('qrcode', () => ({ default: { toDataURL } }))

import PickupQrProof from './PickupQrProof.vue'

describe('PickupQrProof', () => {
  beforeEach(() => { toDataURL.mockReset(); toDataURL.mockResolvedValue('data:image/png;base64,safe') })

  it('renders the token locally without exposing it as text', async () => {
    const wrapper = mount(PickupQrProof, { props: { token: 'hqr1.private.token.value', expiresAt: '2026-07-20T12:15:00.000Z' } })
    await vi.waitFor(() => expect(toDataURL).toHaveBeenCalledWith('hqr1.private.token.value', expect.any(Object)))
    expect(wrapper.find('img').attributes('src')).toBe('data:image/png;base64,safe')
    expect(wrapper.text()).not.toContain('hqr1.private.token.value')
  })

  it('reports an encoder failure without logging the token', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    toDataURL.mockRejectedValue(new Error('encoder failed'))
    const wrapper = mount(PickupQrProof, { props: { token: 'hqr1.secret', expiresAt: null } })
    await vi.waitFor(() => expect(wrapper.text()).toContain('Não foi possível gerar o QR'))
    expect(error).not.toHaveBeenCalled()
  })
})
