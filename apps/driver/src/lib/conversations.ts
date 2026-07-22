import type { OrderConversationKind, SupportEscalationReason } from '@delivery/shared'
import { api } from './api'

export type ChannelSummary = { kind: OrderConversationKind; writable: boolean; unreadCount: number; lastMessageAt: string | null; escalationOpen: boolean }
export type ConversationMessage = { id: string; senderRole: string; own: boolean; text: string | null; purged: boolean; createdAt: string }
export type ChannelHistory = { messages: ConversationMessage[]; nextCursor: string | null }
const base = (orderId: string) => `/order-communications/orders/${orderId}/channels`
export const listChannels = (orderId: string) => api<ChannelSummary[]>(base(orderId))
export const getChannelMessages = (orderId: string, kind: OrderConversationKind, cursor?: string) =>
  api<ChannelHistory>(`${base(orderId)}/${kind}/messages${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
export const sendChannelMessage = (orderId: string, kind: OrderConversationKind, clientMessageId: string, text: string) =>
  api<ConversationMessage>(`${base(orderId)}/${kind}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId, text }) })
export const markChannelRead = (orderId: string, kind: OrderConversationKind, messageId: string) =>
  api<void>(`${base(orderId)}/${kind}/read`, { method: 'POST', body: JSON.stringify({ messageId }) })
export const openEscalation = (orderId: string, kind: OrderConversationKind, clientRequestId: string, reason: SupportEscalationReason, description: string) =>
  api(`${base(orderId)}/${kind}/escalations`, { method: 'POST', body: JSON.stringify({ clientRequestId, reason, description }) })
