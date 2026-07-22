import { describe, expect, it } from 'vitest'
import {
  CloseSupportEscalationSchema,
  DRIVER_CONVERSATION_ACCESS,
  MarkConversationReadSchema,
  MessageHistoryQuerySchema,
  ORDER_CONVERSATION_KINDS,
  ORDER_MESSAGE_KINDS,
  OpenSupportEscalationSchema,
  SUPPORT_ESCALATION_REASONS,
  SUPPORT_ESCALATION_STATUSES,
  SUPPORT_RESOLUTION_CODES,
  SendOrderMessageSchema,
  normalizeMessageText,
} from './order-communications'

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, '0')}`
const KEY = uuid(1)

describe('order-communications catalogs', () => {
  it('expose the exact approved closed catalogs', () => {
    expect(ORDER_CONVERSATION_KINDS).toEqual(['CUSTOMER_STORE', 'CUSTOMER_DRIVER', 'STORE_DRIVER'])
    expect(ORDER_MESSAGE_KINDS).toEqual(['USER'])
    expect(DRIVER_CONVERSATION_ACCESS).toEqual(['ACTIVE', 'TERMINAL_RETAINED', 'REVOKED'])
    expect(SUPPORT_ESCALATION_STATUSES).toEqual(['OPEN', 'CLOSED'])
    expect(SUPPORT_ESCALATION_REASONS).toEqual([
      'ORDER_DELAY',
      'CANNOT_CONTACT',
      'ADDRESS_OR_ACCESS',
      'ITEM_PROBLEM',
      'PAYMENT_OR_REFUND',
      'CANCELLATION',
      'DRIVER_OR_DELIVERY_PROBLEM',
      'SAFETY',
      'OTHER',
    ])
    expect(SUPPORT_RESOLUTION_CODES).toEqual([
      'RESOLVED',
      'NO_ACTION_REQUIRED',
      'DUPLICATE',
      'NO_RESPONSE',
      'POLICY_DECLINED',
      'PARTICIPANT_REASSIGNED',
      'OTHER',
    ])
  })
})

describe('normalizeMessageText', () => {
  it('NFC-normalizes and trims outer whitespace, preserving inner line breaks', () => {
    const res = normalizeMessageText('  a\nb  ')
    expect(res).toEqual({ ok: true, text: 'a\nb', codePoints: 3 })
  })

  it('composes decomposed sequences with NFC before counting', () => {
    // "e" + combining acute (2 code points) -> "é" (1 code point)
    const res = normalizeMessageText('é')
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.text).toBe('é')
      expect(res.codePoints).toBe(1)
    }
  })

  it('counts Unicode code points, not UTF-16 units', () => {
    const res = normalizeMessageText('😀😀') // length === 4, code points === 2
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.codePoints).toBe(2)
  })

  it('normalizes CRLF and lone CR line endings to LF', () => {
    expect(normalizeMessageText('a\r\nb\rc')).toEqual({ ok: true, text: 'a\nb\nc', codePoints: 5 })
  })

  it('is idempotent (safe for server-side conflict comparison)', () => {
    const once = normalizeMessageText('  Olá\r\nmundo 😀 ')
    expect(once.ok).toBe(true)
    if (once.ok) {
      const twice = normalizeMessageText(once.text)
      expect(twice).toEqual(once)
    }
  })

  it('rejects NUL, other control characters, and lone surrogates', () => {
    expect(normalizeMessageText('a\u0000b').ok).toBe(false) // NUL
    expect(normalizeMessageText('a\u0007b').ok).toBe(false) // bell
    expect(normalizeMessageText('a\tb').ok).toBe(false) // tab (control other than LF)
    expect(normalizeMessageText('a\u007fb').ok).toBe(false) // DEL
    expect(normalizeMessageText('a\u009bb').ok).toBe(false) // C1 control
    expect(normalizeMessageText('a\ud800b').ok).toBe(false) // lone high surrogate
  })

  it('accepts an all-whitespace string as empty (length enforced by schema)', () => {
    expect(normalizeMessageText('   ')).toEqual({ ok: true, text: '', codePoints: 0 })
  })
})

describe('SendOrderMessageSchema', () => {
  it('accepts a UUID key and 1..1000 code-point normalized text', () => {
    const parsed = SendOrderMessageSchema.parse({ clientMessageId: KEY, text: '  hello 😀  ' })
    expect(parsed).toEqual({ clientMessageId: KEY, text: 'hello 😀' })
  })

  it('accepts exactly 1000 emoji code points (2000 UTF-16 units)', () => {
    const text = '😀'.repeat(1000)
    expect(text.length).toBe(2000)
    expect(SendOrderMessageSchema.safeParse({ clientMessageId: KEY, text }).success).toBe(true)
  })

  it('rejects 1001 code points, blank, control chars, and extra/missing keys', () => {
    expect(SendOrderMessageSchema.safeParse({ clientMessageId: KEY, text: '😀'.repeat(1001) }).success).toBe(false)
    expect(SendOrderMessageSchema.safeParse({ clientMessageId: KEY, text: '   ' }).success).toBe(false)
    expect(SendOrderMessageSchema.safeParse({ clientMessageId: KEY, text: 'a\tb' }).success).toBe(false)
    expect(SendOrderMessageSchema.safeParse({ clientMessageId: 'not-a-uuid', text: 'hi' }).success).toBe(false)
    expect(SendOrderMessageSchema.safeParse({ clientMessageId: KEY, text: 'hi', extra: 1 }).success).toBe(false)
    expect(SendOrderMessageSchema.safeParse({ text: 'hi' }).success).toBe(false)
  })

  it('accepts multi-line text and preserves the line breaks in output', () => {
    const parsed = SendOrderMessageSchema.parse({ clientMessageId: KEY, text: 'linha 1\nlinha 2' })
    expect(parsed.text).toBe('linha 1\nlinha 2')
  })
})

describe('MarkConversationReadSchema', () => {
  it('accepts a UUID messageId and rejects extras', () => {
    expect(MarkConversationReadSchema.parse({ messageId: KEY })).toEqual({ messageId: KEY })
    expect(MarkConversationReadSchema.safeParse({ messageId: 'x' }).success).toBe(false)
    expect(MarkConversationReadSchema.safeParse({ messageId: KEY, extra: 1 }).success).toBe(false)
    expect(MarkConversationReadSchema.safeParse({}).success).toBe(false)
  })
})

describe('OpenSupportEscalationSchema', () => {
  const base = { clientRequestId: KEY, reason: 'ORDER_DELAY' as const, description: 'a'.repeat(20) }

  it('accepts a valid reason, UUID key, and 10..1000 normalized description', () => {
    expect(OpenSupportEscalationSchema.parse(base)).toEqual(base)
  })

  it('rejects short/long descriptions, unknown reason, and extra keys', () => {
    expect(OpenSupportEscalationSchema.safeParse({ ...base, description: 'short' }).success).toBe(false)
    expect(OpenSupportEscalationSchema.safeParse({ ...base, description: 'a'.repeat(1001) }).success).toBe(false)
    expect(OpenSupportEscalationSchema.safeParse({ ...base, reason: 'BOGUS' }).success).toBe(false)
    expect(OpenSupportEscalationSchema.safeParse({ ...base, extra: 1 }).success).toBe(false)
  })

  it('normalizes the description like a message body', () => {
    const parsed = OpenSupportEscalationSchema.parse({ ...base, description: `  ${'a'.repeat(20)}  ` })
    expect(parsed.description).toBe('a'.repeat(20))
    expect(OpenSupportEscalationSchema.safeParse({ ...base, description: `a\tb${'c'.repeat(20)}` }).success).toBe(false)
  })
})

describe('CloseSupportEscalationSchema', () => {
  const base = { clientRequestId: KEY, resolutionCode: 'RESOLVED' as const, internalNote: 'a'.repeat(20) }

  it('accepts a valid resolution code, UUID key, and 10..1000 note', () => {
    expect(CloseSupportEscalationSchema.parse(base)).toEqual(base)
  })

  it('rejects short notes, unknown codes, and extra keys', () => {
    expect(CloseSupportEscalationSchema.safeParse({ ...base, internalNote: 'short' }).success).toBe(false)
    expect(CloseSupportEscalationSchema.safeParse({ ...base, resolutionCode: 'BOGUS' }).success).toBe(false)
    expect(CloseSupportEscalationSchema.safeParse({ ...base, extra: 1 }).success).toBe(false)
  })
})

describe('MessageHistoryQuerySchema', () => {
  it('defaults limit to 30, caps at 50, and accepts an opaque cursor', () => {
    expect(MessageHistoryQuerySchema.parse({})).toEqual({ limit: 30 })
    expect(MessageHistoryQuerySchema.parse({ limit: 50, cursor: 'abc' })).toEqual({ limit: 50, cursor: 'abc' })
    expect(MessageHistoryQuerySchema.safeParse({ limit: 51 }).success).toBe(false)
    expect(MessageHistoryQuerySchema.safeParse({ limit: 0 }).success).toBe(false)
    expect(MessageHistoryQuerySchema.safeParse({ extra: 1 }).success).toBe(false)
  })
})
