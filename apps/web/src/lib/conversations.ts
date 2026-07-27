import type { OrderConversationKind, SupportEscalationReason, SupportResolutionCode } from '@delivery/shared'
import { api } from './api'

// FLOW-COMMS-01: thin API layer for order-scoped conversations + ADMIN support. Message text
// is always rendered with Vue text interpolation — never v-html — so it stays inert.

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
export type ConversationMessage = {
  id: string
  senderRole: string
  own: boolean
  text: string | null
  purged: boolean
  createdAt: string
}
export type ChannelHistory = { messages: ConversationMessage[]; nextCursor: string | null }

const base = (orderId: string) => `/order-communications/orders/${orderId}/channels`
const qs = (params: Record<string, string | undefined>) => {
  const entries = Object.entries(params).filter(([, v]) => v != null) as [string, string][]
  return entries.length ? `?${new URLSearchParams(entries).toString()}` : ''
}

export const listChannels = (orderId: string) => api<ChannelSummary[]>(base(orderId))
export const getChannelMessages = (orderId: string, conversationId: string, cursor?: string) =>
  api<ChannelHistory>(`${base(orderId)}/${conversationId}/messages${qs({ cursor })}`)
export const sendChannelMessage = (orderId: string, conversationId: string, clientMessageId: string, text: string) =>
  api<ConversationMessage>(`${base(orderId)}/${conversationId}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId, text }) })
export const markChannelRead = (orderId: string, conversationId: string, messageId: string) =>
  api<void>(`${base(orderId)}/${conversationId}/read`, { method: 'POST', body: JSON.stringify({ messageId }) })
export const openEscalation = (
  orderId: string, conversationId: string, clientRequestId: string, reason: SupportEscalationReason, description: string,
) => api<{ escalationId: string; status: string }>(`${base(orderId)}/${conversationId}/escalations`, { method: 'POST', body: JSON.stringify({ clientRequestId, reason, description }) })

// ADMIN support queue.
export type SupportQueueItem = {
  id: string; orderId: string; kind: OrderConversationKind; reason: string; status: string; openedAt: string; closedAt: string | null; unreadCount: number
}
export const listEscalations = (status: 'OPEN' | 'CLOSED', cursor?: string) =>
  api<{ items: SupportQueueItem[]; nextCursor: string | null }>(`/admin/support/escalations${qs({ status, cursor })}`)
export const getEscalation = (id: string) =>
  api<SupportQueueItem & { openerRole: string; resolutionCode: string | null }>(`/admin/support/escalations/${id}`)
export const getEscalationMessages = (id: string, cursor?: string) =>
  api<ChannelHistory>(`/admin/support/escalations/${id}/messages${qs({ cursor })}`)
export const replyEscalation = (id: string, clientMessageId: string, text: string) =>
  api<ConversationMessage>(`/admin/support/escalations/${id}/messages`, { method: 'POST', body: JSON.stringify({ clientMessageId, text }) })
export const markEscalationRead = (id: string, messageId: string) =>
  api<void>(`/admin/support/escalations/${id}/read`, { method: 'POST', body: JSON.stringify({ messageId }) })
export const closeEscalation = (id: string, clientRequestId: string, resolutionCode: SupportResolutionCode, internalNote: string) =>
  api<{ escalationId: string; status: string }>(`/admin/support/escalations/${id}/close`, { method: 'POST', body: JSON.stringify({ clientRequestId, resolutionCode, internalNote }) })

export const CHANNEL_LABELS: Record<OrderConversationKind, string> = {
  CUSTOMER_STORE: 'Loja',
  CUSTOMER_DRIVER: 'Entregador',
  STORE_DRIVER: 'Entregador',
}
export const PRIVACY_WARNING = 'Não compartilhe telefone, e-mail, senhas, dados de pagamento ou códigos de verificação.'
