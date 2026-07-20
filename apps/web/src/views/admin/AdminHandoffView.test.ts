import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AdminHandoffView from './AdminHandoffView.vue'

const state = { id: 'order-1', status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY', hasDriver: true, returnPending: false, customerConfirmAvailable: false }
const response = (body: unknown) => new Response(JSON.stringify(body), { status: 200 })

beforeEach(() => { vi.restoreAllMocks(); vi.stubGlobal('confirm', vi.fn(() => true)) })

describe('AdminHandoffView', () => {
  it('loads one exact order without codes and submits a confirmed audited override', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(response(state)).mockResolvedValueOnce(response({ ...state, status: 'DELIVERED' }))
    vi.stubGlobal('fetch', fetchMock)
    const wrapper = mount(AdminHandoffView)
    await wrapper.get('input').setValue('order-1')
    await wrapper.get('form').trigger('submit.prevent'); await flushPromises()
    expect(JSON.stringify(state)).not.toMatch(/code|pin|token/i)
    await wrapper.get('textarea').setValue('Cliente confirmou por telefone.')
    await wrapper.get('section button').trigger('click'); await flushPromises()
    const [, init] = fetchMock.mock.calls[1]!
    expect(JSON.parse(String(init?.body))).toEqual({ reason: 'TECHNICAL_FAILURE', note: 'Cliente confirmou por telefone.' })
    expect(wrapper.text()).toContain('DELIVERED')
  })
})
