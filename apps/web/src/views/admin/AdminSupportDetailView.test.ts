import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import AdminSupportDetailView from './AdminSupportDetailView.vue'

const mocks = vi.hoisted(() => ({
  getEscalation: vi.fn(),
  getEscalationMessages: vi.fn(),
  markEscalationRead: vi.fn(),
}))

vi.mock('vue-router', () => ({ useRoute: () => ({ params: { escalationId: 'escalation-1' } }) }))
vi.mock('../../lib/conversations', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../lib/conversations')>(),
  getEscalation: mocks.getEscalation,
  getEscalationMessages: mocks.getEscalationMessages,
  markEscalationRead: mocks.markEscalationRead,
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
})
