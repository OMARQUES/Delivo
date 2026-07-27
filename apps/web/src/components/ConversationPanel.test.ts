import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  listChannels: vi.fn(),
  getChannelMessages: vi.fn(),
  markChannelRead: vi.fn(),
  sendChannelMessage: vi.fn(),
  openEscalation: vi.fn(),
}))

vi.mock('../lib/conversations', async (importActual) => ({
  ...(await importActual<typeof import('../lib/conversations')>()),
  listChannels: mocks.listChannels,
  getChannelMessages: mocks.getChannelMessages,
  markChannelRead: mocks.markChannelRead,
  sendChannelMessage: mocks.sendChannelMessage,
  openEscalation: mocks.openEscalation,
}))
vi.mock('../lib/push', () => ({ webPushFor: () => ({ health: () => 'healthy', subscribeHealth: () => () => {} }) }))

import ConversationPanel from './ConversationPanel.vue'

const MALICIOUS = '<script>alert(1)</script><img src=x onerror="alert(2)"> visite http://evil.example agora 😀\nlinha 2'

beforeEach(() => {
  mocks.listChannels.mockResolvedValue([{
    id: 'channel-1', kind: 'CUSTOMER_STORE', taskId: null, assignmentId: null,
    generationLabel: null, writable: true, unreadCount: 0, lastMessageAt: null, escalationOpen: false,
  }])
  mocks.getChannelMessages.mockResolvedValue({
    messages: [{ id: 'm1', senderRole: 'STORE', own: false, text: MALICIOUS, purged: false, createdAt: '2026-07-21T12:00:00Z' }],
    nextCursor: null,
  })
  mocks.markChannelRead.mockResolvedValue(undefined)
})
afterEach(() => vi.clearAllMocks())

describe('ConversationPanel', () => {
  it('renders message text as inert text — no script, image, or link elements', async () => {
    const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1', audience: 'CUSTOMER' } })
    await flushPromises()
    const textEl = wrapper.find('.text')
    expect(textEl.text()).toBe(MALICIOUS) // literal, unescaped-in-textContent
    // No injected active elements.
    expect(wrapper.find('script').exists()).toBe(false)
    expect(wrapper.find('img').exists()).toBe(false)
    expect(wrapper.find('a').exists()).toBe(false)
    // The raw HTML is escaped: no live <script>/<img> markup leaked into the DOM string.
    expect(wrapper.html()).not.toContain('<script>')
    expect(wrapper.find('[onerror]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('marks the channel read through the last displayed message id on a visible load', async () => {
    const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1', audience: 'CUSTOMER' } })
    await flushPromises()
    expect(mocks.markChannelRead).toHaveBeenCalledWith('order-1', 'channel-1', 'm1')
    wrapper.unmount()
  })

  it('shows a read-only note when the channel is not writable', async () => {
    mocks.listChannels.mockResolvedValue([{
      id: 'channel-1', kind: 'CUSTOMER_STORE', taskId: null, assignmentId: null,
      generationLabel: null, writable: false, unreadCount: 0, lastMessageAt: null, escalationOpen: false,
    }])
    const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1', audience: 'CUSTOMER' } })
    await flushPromises()
    expect(wrapper.find('.composer').exists()).toBe(false)
    expect(wrapper.find('.readonly').exists()).toBe(true)
    wrapper.unmount()
  })

  it('shows a purged placeholder instead of removed content', async () => {
    mocks.getChannelMessages.mockResolvedValue({
      messages: [{ id: 'm1', senderRole: 'STORE', own: false, text: null, purged: true, createdAt: '2026-07-21T12:00:00Z' }],
      nextCursor: null,
    })
    const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1', audience: 'CUSTOMER' } })
    await flushPromises()
    expect(wrapper.find('.purged').exists()).toBe(true)
    expect(wrapper.find('.text').exists()).toBe(false)
    wrapper.unmount()
  })

  it('clears a selected channel that becomes inaccessible instead of refetching it', async () => {
    const wrapper = mount(ConversationPanel, { props: { orderId: 'order-1', audience: 'CUSTOMER' } })
    await flushPromises()
    mocks.listChannels.mockResolvedValueOnce([])
    window.dispatchEvent(new CustomEvent('delivery:push', {
      detail: { topic: 'order-conversations', orderId: 'order-1' },
    }))
    await flushPromises()

    expect(mocks.getChannelMessages).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.messages').text()).toContain('Nenhuma mensagem')
    wrapper.unmount()
  })
})
