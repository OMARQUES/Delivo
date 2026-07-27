import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ listChannels: vi.fn(), getChannelMessages: vi.fn(), markChannelRead: vi.fn() }))
vi.mock('../lib/conversations', async (importActual) => ({
  ...(await importActual<typeof import('../lib/conversations')>()),
  listChannels: mocks.listChannels,
  getChannelMessages: mocks.getChannelMessages,
  markChannelRead: mocks.markChannelRead,
}))
vi.mock('../lib/push', () => ({ pushHealth: () => 'healthy', subscribePushHealth: () => () => {} }))
import ConversationPanel from './ConversationPanel.vue'

beforeEach(() => {
  mocks.listChannels.mockResolvedValue([{
    id: 'customer-channel', kind: 'CUSTOMER_DRIVER', taskId: 'task-1', assignmentId: 'assignment-1',
    generationLabel: 'PEDIDO_ORIGINAL', writable: true, unreadCount: 1, lastMessageAt: null, escalationOpen: false,
  }])
  mocks.getChannelMessages.mockResolvedValue({ messages: [{ id: 'm1', senderRole: 'CUSTOMER', own: false, text: '<img src=x onerror=alert(1)> http://evil.example', purged: false, createdAt: '2026-07-21T12:00:00Z' }], nextCursor: null })
  mocks.markChannelRead.mockResolvedValue(undefined)
})
afterEach(() => vi.clearAllMocks())

it('renders hostile text inert and marks only displayed message read', async () => {
  const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1' } })
  await flushPromises()
  expect(wrapper.find('img').exists()).toBe(false)
  expect(wrapper.find('a').exists()).toBe(false)
  expect(wrapper.text()).toContain('<img src=x onerror=alert(1)>')
  expect(mocks.markChannelRead).toHaveBeenCalledWith('order-1', 'customer-channel', 'm1')
  wrapper.unmount()
})

it('clears revoked channels without retrying their message endpoint', async () => {
  const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1' } })
  await flushPromises()
  mocks.listChannels.mockResolvedValueOnce([])
  window.dispatchEvent(new CustomEvent('delivery:push', {
    detail: { topic: 'order-conversations', orderId: 'order-1' },
  }))
  await flushPromises()

  expect(mocks.getChannelMessages).toHaveBeenCalledTimes(1)
  expect(wrapper.text()).toContain('Nenhuma mensagem')
  wrapper.unmount()
})

it('identifies Customer and Store channels and highlights the selected peer', async () => {
  mocks.listChannels.mockResolvedValueOnce([
    { id: 'customer-channel', kind: 'CUSTOMER_DRIVER', taskId: 'task-1', assignmentId: 'assignment-1', generationLabel: 'PEDIDO_ORIGINAL', writable: true, unreadCount: 1, lastMessageAt: null, escalationOpen: false },
    { id: 'store-channel', kind: 'STORE_DRIVER', taskId: 'task-1', assignmentId: 'assignment-1', generationLabel: 'PEDIDO_ORIGINAL', writable: true, unreadCount: 0, lastMessageAt: null, escalationOpen: false },
  ])
  const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1' } })
  await flushPromises()

  const customer = wrapper.get('[data-testid="driver-channel-CUSTOMER_DRIVER"]')
  const store = wrapper.get('[data-testid="driver-channel-STORE_DRIVER"]')
  expect(customer.text()).toContain('Cliente')
  expect(store.text()).toContain('Loja')
  expect(wrapper.text()).toContain('Conversa com: Cliente')
  expect(customer.classes()).toContain('bg-black')

  await store.trigger('click')
  await flushPromises()
  expect(wrapper.text()).toContain('Conversa com: Loja')
  expect(store.classes()).toContain('bg-black')
  expect(customer.classes()).not.toContain('bg-black')
  wrapper.unmount()
})
