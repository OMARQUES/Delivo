import { and, asc, eq, exists, inArray, isNotNull, lte, or, sql } from 'drizzle-orm'
import type { Db } from '../db/client'
import { orderConversations, orderMessages, orderSupportEscalations } from '../db/schema'

// FLOW-COMMS-01: bounded, idempotent, isolated content retention. Message bodies and
// internal resolution notes are nulled 90 days after the later of terminal time or
// escalation closure (encoded as order_conversations.purge_after). Opening an escalation
// nulls purge_after (paused); closing recomputes it. Active/non-terminal channels keep a
// null purge_after and are never purged. Only IDs, timestamps, sender role snapshot,
// escalation reason/resolution code, and purge markers are preserved. This stage never
// touches order/payment rows and logs only sanitized counts.

const MAX_BATCH = 100

export type CommunicationRetentionSummary = {
  conversationsPurged: number
  messagesPurged: number
  notesPurged: number
}

function boundedLimit(limit: number): number {
  if (!Number.isFinite(limit)) return MAX_BATCH
  return Math.min(MAX_BATCH, Math.max(0, Math.floor(limit)))
}

export async function purgeExpiredCommunicationContent(
  db: Db,
  now: Date,
  limit: number = MAX_BATCH,
): Promise<CommunicationRetentionSummary> {
  const batch = boundedLimit(limit)
  const empty: CommunicationRetentionSummary = { conversationsPurged: 0, messagesPurged: 0, notesPurged: 0 }
  if (batch <= 0) return empty

  return db.transaction(async (tx) => {
    // Expired conversations that still hold content, claimed with a bounded SKIP LOCKED lock
    // on order_conversations only (never inverts the orders → conversations → … lock order).
    const due = await tx
      .select({ id: orderConversations.id })
      .from(orderConversations)
      .where(and(
        isNotNull(orderConversations.purgeAfter),
        lte(orderConversations.purgeAfter, now),
        or(
          exists(tx.select({ x: sql`1` }).from(orderMessages)
            .where(and(eq(orderMessages.conversationId, orderConversations.id), isNotNull(orderMessages.content)))),
          exists(tx.select({ x: sql`1` }).from(orderSupportEscalations)
            .where(and(eq(orderSupportEscalations.conversationId, orderConversations.id), isNotNull(orderSupportEscalations.internalNote)))),
        ),
      ))
      .orderBy(asc(orderConversations.purgeAfter))
      .limit(batch)
      .for('update', { skipLocked: true })
    if (due.length === 0) return empty
    const ids = due.map((r) => r.id)

    const purgedMessages = await tx
      .update(orderMessages)
      .set({ content: null, contentPurgedAt: now })
      .where(and(inArray(orderMessages.conversationId, ids), isNotNull(orderMessages.content)))
      .returning({ id: orderMessages.id })

    const purgedNotes = await tx
      .update(orderSupportEscalations)
      .set({ internalNote: null, resolutionNotePurgedAt: now })
      .where(and(inArray(orderSupportEscalations.conversationId, ids), isNotNull(orderSupportEscalations.internalNote)))
      .returning({ id: orderSupportEscalations.id })

    return { conversationsPurged: ids.length, messagesPurged: purgedMessages.length, notesPurged: purgedNotes.length }
  })
}
