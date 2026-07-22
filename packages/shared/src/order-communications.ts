import { z } from 'zod'

// FLOW-COMMS-01: shared contracts for secure, text-only, order-scoped
// communication. No message body, phone, e-mail, address, handoff code, or
// other personal data is represented here; these are closed catalogs, request
// schemas, and one shared text-normalization function reused by both request
// validation and server-side idempotency conflict comparison.

// --- Closed catalogs ---------------------------------------------------------

export const ORDER_CONVERSATION_KINDS = ['CUSTOMER_STORE', 'CUSTOMER_DRIVER', 'STORE_DRIVER'] as const
export type OrderConversationKind = (typeof ORDER_CONVERSATION_KINDS)[number]

export const ORDER_MESSAGE_KINDS = ['USER'] as const
export type OrderMessageKind = (typeof ORDER_MESSAGE_KINDS)[number]

export const DRIVER_CONVERSATION_ACCESS = ['ACTIVE', 'TERMINAL_RETAINED', 'REVOKED'] as const
export type DriverConversationAccess = (typeof DRIVER_CONVERSATION_ACCESS)[number]

export const SUPPORT_ESCALATION_STATUSES = ['OPEN', 'CLOSED'] as const
export type SupportEscalationStatus = (typeof SUPPORT_ESCALATION_STATUSES)[number]

export const SUPPORT_ESCALATION_REASONS = [
  'ORDER_DELAY',
  'CANNOT_CONTACT',
  'ADDRESS_OR_ACCESS',
  'ITEM_PROBLEM',
  'PAYMENT_OR_REFUND',
  'CANCELLATION',
  'DRIVER_OR_DELIVERY_PROBLEM',
  'SAFETY',
  'OTHER',
] as const
export type SupportEscalationReason = (typeof SUPPORT_ESCALATION_REASONS)[number]

export const SUPPORT_RESOLUTION_CODES = [
  'RESOLVED',
  'NO_ACTION_REQUIRED',
  'DUPLICATE',
  'NO_RESPONSE',
  'POLICY_DECLINED',
  'PARTICIPANT_REASSIGNED',
  'OTHER',
] as const
export type SupportResolutionCode = (typeof SUPPORT_RESOLUTION_CODES)[number]

// --- Text normalization (single source of truth) ----------------------------

export const MESSAGE_MIN_CODE_POINTS = 1
export const MESSAGE_MAX_CODE_POINTS = 1000
export const SUPPORT_TEXT_MIN_CODE_POINTS = 10
export const SUPPORT_TEXT_MAX_CODE_POINTS = 1000

export type NormalizedMessage =
  | { ok: true; text: string; codePoints: number }
  | { ok: false; reason: 'INVALID_CHARACTERS' }

/**
 * Deterministic, idempotent normalization applied before persisting or
 * comparing any user text. Reused by request validation and by the server's
 * idempotency conflict check so the same key + same normalized text always
 * converges to the same stored representation.
 *
 * Steps: normalize CR/CRLF line endings to LF, apply Unicode NFC, trim outer
 * whitespace. Rejects NUL, lone surrogates, and every C0/C1/DEL control
 * character except LF. Length is measured in Unicode code points, not UTF-16
 * units, and is enforced per context by the schemas below.
 */
export function normalizeMessageText(raw: string): NormalizedMessage {
  const text = raw.replace(/\r\n?/g, '\n').normalize('NFC').trim()
  let codePoints = 0
  for (const char of text) {
    const cp = char.codePointAt(0) as number
    if (cp >= 0xd800 && cp <= 0xdfff) return { ok: false, reason: 'INVALID_CHARACTERS' } // lone surrogate
    if (cp === 0x0a) {
      codePoints++
      continue // line feed is the only permitted control character
    }
    if (cp <= 0x1f || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) {
      return { ok: false, reason: 'INVALID_CHARACTERS' } // C0 / DEL / C1 control
    }
    codePoints++
  }
  return { ok: true, text, codePoints }
}

/**
 * Bounded, normalized plain-text field. Emits the normalized text as its parsed
 * output so persistence and comparison always use the canonical form.
 */
function normalizedText(min: number, max: number, label: string) {
  return z
    .string()
    .superRefine((value, ctx) => {
      const result = normalizeMessageText(value)
      if (!result.ok) {
        ctx.addIssue({ code: 'custom', message: `${label} contém caracteres não permitidos` })
        return
      }
      if (result.codePoints < min) {
        ctx.addIssue({ code: 'custom', message: `${label} muito curto` })
        return
      }
      if (result.codePoints > max) {
        ctx.addIssue({ code: 'custom', message: `${label} excede o limite permitido` })
      }
    })
    .transform((value) => {
      const result = normalizeMessageText(value)
      return result.ok ? result.text : value
    })
}

// --- Request schemas (strict; reject unknown keys) ---------------------------

/** POST .../channels/{kind}/messages */
export const SendOrderMessageSchema = z
  .object({
    clientMessageId: z.uuid(),
    text: normalizedText(MESSAGE_MIN_CODE_POINTS, MESSAGE_MAX_CODE_POINTS, 'Mensagem'),
  })
  .strict()
export type SendOrderMessageInput = z.infer<typeof SendOrderMessageSchema>

/** POST .../channels/{kind}/read */
export const MarkConversationReadSchema = z.object({ messageId: z.uuid() }).strict()
export type MarkConversationReadInput = z.infer<typeof MarkConversationReadSchema>

/** POST .../channels/{kind}/escalations — description becomes the opening message. */
export const OpenSupportEscalationSchema = z
  .object({
    clientRequestId: z.uuid(),
    reason: z.enum(SUPPORT_ESCALATION_REASONS),
    description: normalizedText(SUPPORT_TEXT_MIN_CODE_POINTS, SUPPORT_TEXT_MAX_CODE_POINTS, 'Descrição'),
  })
  .strict()
export type OpenSupportEscalationInput = z.infer<typeof OpenSupportEscalationSchema>

/** POST /admin/support/escalations/{id}/close — internalNote is never exposed to participants. */
export const CloseSupportEscalationSchema = z
  .object({
    clientRequestId: z.uuid(),
    resolutionCode: z.enum(SUPPORT_RESOLUTION_CODES),
    internalNote: normalizedText(SUPPORT_TEXT_MIN_CODE_POINTS, SUPPORT_TEXT_MAX_CODE_POINTS, 'Nota interna'),
  })
  .strict()
export type CloseSupportEscalationInput = z.infer<typeof CloseSupportEscalationSchema>

export const MESSAGE_HISTORY_DEFAULT_LIMIT = 30
export const MESSAGE_HISTORY_MAX_LIMIT = 50

/** Keyset history query: opaque forward cursor, bounded page size. */
export const MessageHistoryQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(MESSAGE_HISTORY_MAX_LIMIT).default(MESSAGE_HISTORY_DEFAULT_LIMIT),
    cursor: z.string().min(1).max(200).optional(),
  })
  .strict()
export type MessageHistoryQuery = z.infer<typeof MessageHistoryQuerySchema>
