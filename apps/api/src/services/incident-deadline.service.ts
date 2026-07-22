import { and, eq, isNull, lte, or } from 'drizzle-orm'
import type { Db } from '../db/client'
import { incidentRouteChangeProposals, orderIncidents } from '../db/schema'
import { transitionIncident, lockOrder } from './incident.service'
import { escalateStoreResponseTimeout } from './item-claim.service'
import { resolveContactWindowTimeout } from './delivery-attempt-incident.service'
import { expireAddressChangeProposal } from './delayed-address-change.service'

const LEASE_MS = 60_000

/**
 * Claim one due incident deadline in a short transaction. SKIP LOCKED prevents two
 * cron invocations from processing the same row; lease expiry makes a crashed worker
 * retryable without a queue.
 */
async function claimIncident(db: Db, now: Date, owner: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(orderIncidents).where(and(
      isNull(orderIncidents.closedAt),
      lte(orderIncidents.currentDeadlineAt, now),
      or(isNull(orderIncidents.deadlineLeasedUntil), lte(orderIncidents.deadlineLeasedUntil, now)),
    )).orderBy(orderIncidents.currentDeadlineAt).limit(1).for('update', { skipLocked: true })
    if (!row) return null
    const [claimed] = await tx.update(orderIncidents).set({
      deadlineLeaseOwner: owner,
      deadlineLeasedUntil: new Date(now.getTime() + LEASE_MS),
    }).where(and(eq(orderIncidents.id, row.id), isNull(orderIncidents.closedAt))).returning()
    return claimed ?? null
  })
}

async function releaseIncidentLease(db: Db, incidentId: string, owner: string) {
  await db.update(orderIncidents).set({ deadlineLeaseOwner: null, deadlineLeasedUntil: null })
    .where(and(eq(orderIncidents.id, incidentId), eq(orderIncidents.deadlineLeaseOwner, owner)))
}

async function claimProposal(db: Db, now: Date, owner: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(incidentRouteChangeProposals).where(and(
      eq(incidentRouteChangeProposals.status, 'PENDING'),
      lte(incidentRouteChangeProposals.responseDeadlineAt, now),
      or(isNull(incidentRouteChangeProposals.deadlineLeasedUntil), lte(incidentRouteChangeProposals.deadlineLeasedUntil, now)),
    )).orderBy(incidentRouteChangeProposals.responseDeadlineAt).limit(1).for('update', { skipLocked: true })
    if (!row) return null
    const [claimed] = await tx.update(incidentRouteChangeProposals).set({
      deadlineLeaseOwner: owner,
      deadlineLeasedUntil: new Date(now.getTime() + LEASE_MS),
    }).where(and(eq(incidentRouteChangeProposals.id, row.id), eq(incidentRouteChangeProposals.status, 'PENDING'))).returning()
    return claimed ?? null
  })
}

async function releaseProposalLease(db: Db, proposalId: string, owner: string) {
  await db.update(incidentRouteChangeProposals).set({ deadlineLeaseOwner: null, deadlineLeasedUntil: null })
    .where(and(eq(incidentRouteChangeProposals.id, proposalId), eq(incidentRouteChangeProposals.deadlineLeaseOwner, owner)))
}

async function escalateToAdmin(db: Db, incidentId: string) {
  await db.transaction(async (tx) => {
    const [incident] = await tx.select({ orderId: orderIncidents.orderId, closedAt: orderIncidents.closedAt })
      .from(orderIncidents).where(eq(orderIncidents.id, incidentId)).limit(1)
    if (!incident || incident.closedAt) return
    await lockOrder(tx, incident.orderId)
    await transitionIncident(tx, incidentId, { state: 'AWAITING_ADMIN', currentDeadlineAt: null })
  })
}

/** One bounded deadline stage. Each claimed row is isolated and crash-retryable. */
export async function runIncidentDeadlines(db: Db, now: Date, limit = 100) {
  const boundedLimit = Math.max(1, Math.min(100, Math.floor(limit)))
  let storeTimeouts = 0
  let contactTimeouts = 0
  let escalated = 0
  let proposalTimeouts = 0
  let failures = 0
  let due = 0

  for (let i = 0; i < boundedLimit; i += 1) {
    const owner = crypto.randomUUID()
    const incident = await claimIncident(db, now, owner)
    if (!incident) break
    due += 1
    try {
      if (incident.state === 'CONTACT_WINDOW') {
        await resolveContactWindowTimeout(db, incident.id)
        contactTimeouts += 1
      } else if (incident.state === 'AWAITING_STORE') {
        if (incident.type === 'GOODS_DAMAGED_IN_TRANSIT') {
          await escalateToAdmin(db, incident.id)
          escalated += 1
        } else {
          await escalateStoreResponseTimeout(db, incident.id)
          storeTimeouts += 1
        }
      } else {
        await escalateToAdmin(db, incident.id)
        escalated += 1
      }
    } catch {
      failures += 1
    } finally {
      await releaseIncidentLease(db, incident.id, owner).catch(() => undefined)
    }
  }

  for (let i = 0; i < boundedLimit; i += 1) {
    const owner = crypto.randomUUID()
    const proposal = await claimProposal(db, now, owner)
    if (!proposal) break
    try {
      await expireAddressChangeProposal(db, proposal.id)
      proposalTimeouts += 1
    } catch {
      failures += 1
    } finally {
      await releaseProposalLease(db, proposal.id, owner).catch(() => undefined)
    }
  }

  return { storeTimeouts, contactTimeouts, escalated, proposalTimeouts, failures, due }
}
