import type { OrderConversationKind, SupportEscalationReason } from '@delivery/shared'
import { api } from './api'

export type ChannelSummary = {
  id: string
  kind: OrderConversationKind
  taskId: string | null
  assignmentId: string | null
  generationLabel: 'PEDIDO_ORIGINAL' | 'CORRECAO' | null
  writable: boolean
  unreadCount: number
  lastMessageAt: string | null
  escalationOpen: boolean
}
export type ConversationMessage = { id: string; senderRole: string; own: boolean; text: string | null; purged: boolean; createdAt: string }
export type ChannelHistory = { messages: ConversationMessage[]; nextCursor: string | null }
const base = (orderId: string) => `/order-communications/orders/${orderId}/channels`
export const listChannels = (orderId: string) => api<ChannelSummary[]>(base(orderId))
export const getChannelMessages = (orderId: string, conversationId: string, cursor?: string) =>
  api<ChannelHistory>(`${base(orderId)}/${conversationId}/messages${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
export const sendChannelMessage = (orderId: string, conversationId: string, clientMessageId: string, text: string) =>
  api<ConversationMessage>(`${base(orderId)}/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId, text }) })
export const markChannelRead = (orderId: string, conversationId: string, messageId: string) =>
  api<void>(`${base(orderId)}/${conversationId}/read`, { method: 'POST', body: JSON.stringify({ messageId }) })
export const openEscalation = (orderId: string, conversationId: string, clientRequestId: string, reason: SupportEscalationReason, description: string) =>
  api(`${base(orderId)}/${conversationId}/escalations`, { method: 'POST', body: JSON.stringify({ clientRequestId, reason, description }) })
