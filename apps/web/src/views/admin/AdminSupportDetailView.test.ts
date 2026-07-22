import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AdminSupportDetailView from './AdminSupportDetailView.vue'

const mocks = vi.hoisted(() => ({
  getEscalation: vi.fn(),
  getEscalationMessages: vi.fn(),
  markEscalationRead: vi.fn(),
  closeEscalation: vi.fn(),
}))

vi.mock('vue-router', () => ({ useRoute: () => ({ params: { escalationId: 'escalation-1' } }) }))
vi.mock('../../lib/conversations', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/conversations')>(),
  getEscalation: mocks.getEscalation,
  getEscalationMessages: mocks.getEscalationMessages,
  markEscalationRead: mocks.markEscalationRead,
  closeEscalation: mocks.closeEscalation,
}))
vi.mock('../../lib/push', () => ({
  webPushFor: () => ({ health: () => 'healthy', subscribeHealth: () => () => {} }),
}))

const detail = {
  id: 'escalation-1', orderId: 'order-1', kind: 'CUSTOMER_STORE', reason: 'OTHER',
  status: 'OPEN', openedAt: '2026-07-21T12:00:00.000Z', closedAt: null, unreadCount: 0,
  openerRole: 'CUSTOMER', resolutionCode: null,
}
const message = (id: string) => ({
  id, senderRole: 'CUSTOMER', own: false, text: id, purged: false,
  createdAt: '2026-07-21T12:00:00.000Z',
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('VITE_DISABLE_POLLING', 'true')
  mocks.getEscalation.mockResolvedValue(detail)
  mocks.markEscalationRead.mockResolvedValue(undefined)
  mocks.closeEscalation.mockResolvedValue({ escalationId: 'escalation-1', status: 'CLOSED' })
})

describe('AdminSupportDetailView', () => {
  it('loads every message page without discarding the newest page', async () => {
    mocks.getEscalationMessages
      .mockResolvedValueOnce({ messages: [message('newer')], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ messages: [message('older')], nextCursor: null })

    const wrapper = mount(AdminSupportDetailView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } },
    })
    await flushPromises()
    expect(wrapper.text()).toContain('Carregar mensagens anteriores')

    await wrapper.get('[data-testid="load-older-support"]').trigger('click')
    await flushPromises()

    expect(mocks.getEscalationMessages).toHaveBeenNthCalledWith(2, 'escalation-1', 'cursor-1')
    expect(wrapper.findAll('li').map((item) => item.text())).toEqual(['CUSTOMERolder', 'CUSTOMERnewer'])
    expect(wrapper.find('[data-testid="load-older-support"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('explains the private-note limit and closes exactly once with a valid note', async () => {
    mocks.getEscalationMessages.mockResolvedValue({ messages: [], nextCursor: null })
    mocks.getEscalation
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce({ ...detail, status: 'CLOSED', closedAt: '2026-07-21T12:10:00.000Z' })
    const wrapper = mount(AdminSupportDetailView, {
      global: { stubs: { RouterLink: { template: '<a><slot /></a>' } } },
    })
    await flushPromises()

    const closeButton = wrapper.get('[data-testid="close-support"]')
    expect(wrapper.text()).toContain('Mínimo 10 caracteres')
    expect(closeButton.attributes('disabled')).toBeDefined()
    await wrapper.get('#support-note').setValue('resolvido corretamente')
    expect(closeButton.attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-testid="close-support-form"]').trigger('submit')
    await flushPromises()

    expect(mocks.closeEscalation).toHaveBeenCalledTimes(1)
    expect(mocks.closeEscalation).toHaveBeenCalledWith(
      'escalation-1', expect.any(String), 'RESOLVED', 'resolvido corretamente',
    )
    expect(wrapper.text()).toContain('Atendimento encerrado.')
    expect(wrapper.text()).toContain('CLOSED')
    wrapper.unmount()
  })
})
