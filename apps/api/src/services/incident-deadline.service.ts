import { and, asc, eq, isNull, lte, or } from 'drizzle-orm'
import type { Db } from '../db/client'
import { incidentFulfillmentOrders, incidentFulfillmentRuns, incidentRouteChangeProposals, orderIncidents } from '../db/schema'
import { transitionIncident, lockOrder, recordIncidentEvent } from './incident.service'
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

/**
 * Escalate one rescue that still has no assignee after its snapshotted offer window.
 * The offer and physical custody stay active; ADMIN visibility must not pretend that
 * the cargo moved or cancel the commercial order. The short transaction itself is the
 * crash boundary: rollback leaves the deadline retryable, SKIP LOCKED prevents overlap.
 */
async function escalateOneUnacceptedRescue(db: Db, now: Date) {
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select({ id: incidentFulfillmentRuns.id }).from(incidentFulfillmentRuns).where(and(
      eq(incidentFulfillmentRuns.kind, 'RESCUE'),
      or(eq(incidentFulfillmentRuns.status, 'PENDING'), eq(incidentFulfillmentRuns.status, 'OFFERED')),
      lte(incidentFulfillmentRuns.offerDeadlineAt, now),
    )).orderBy(incidentFulfillmentRuns.offerDeadlineAt).limit(1)
    if (!candidate) return false
    const members = await tx.select({ incidentId: incidentFulfillmentOrders.incidentId, orderId: incidentFulfillmentOrders.orderId })
      .from(incidentFulfillmentOrders).where(eq(incidentFulfillmentOrders.runId, candidate.id))
      .orderBy(asc(incidentFulfillmentOrders.orderId))
    for (const member of members) {
      await lockOrder(tx, member.orderId)
    }
    const [run] = await tx.select().from(incidentFulfillmentRuns).where(and(
      eq(incidentFulfillmentRuns.id, candidate.id),
      or(eq(incidentFulfillmentRuns.status, 'PENDING'), eq(incidentFulfillmentRuns.status, 'OFFERED')),
      lte(incidentFulfillmentRuns.offerDeadlineAt, now),
    )).for('update', { skipLocked: true })
    if (!run) return false
    for (const member of members) {
      await recordIncidentEvent(tx, {
        incidentId: member.incidentId, orderId: member.orderId, actorRole: 'SYSTEM', actorUserId: null,
        code: 'RESCUE_OFFER_TIMEOUT', requestKey: `deadline:rescue:${run.id}`,
      })
      await transitionIncident(tx, member.incidentId, { state: 'AWAITING_ADMIN', currentDeadlineAt: null })
    }
    await tx.update(incidentFulfillmentRuns).set({ offerDeadlineAt: null }).where(and(
      eq(incidentFulfillmentRuns.id, run.id),
      or(eq(incidentFulfillmentRuns.status, 'PENDING'), eq(incidentFulfillmentRuns.status, 'OFFERED')),
    ))
    return true
  })
}

async function escalateToAdmin(db: Db, incidentId: string) {
  await db.transaction(async (tx) => {
    const [incident] = await tx.select({ orderId: orderIncidents.orderId, closedAt: orderIncidents.closedAt })
      .from(orderIncidents).where(eq(orderIncidents.id, incidentId)).limit(1)
    if (!incident || incident.closedAt) return
    await lockOrder(tx, incident.orderId)
    const [current] = await tx.select().from(orderIncidents).where(eq(orderIncidents.id, incidentId)).for('update').limit(1)
    if (!current || current.closedAt || current.currentDeadlineAt == null) return
    await recordIncidentEvent(tx, {
      incidentId, orderId: current.orderId, actorRole: 'SYSTEM', actorUserId: null,
      code: 'INCIDENT_DEADLINE_ESCALATED',
      requestKey: `deadline:escalate:${current.currentDeadlineAt.toISOString()}`,
    })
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
  let rescueEscalations = 0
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

  for (let i = 0; i < boundedLimit; i += 1) {
    try {
      if (!await escalateOneUnacceptedRescue(db, now)) break
      rescueEscalations += 1
    } catch {
      failures += 1
      break
    }
  }

  return { storeTimeouts, contactTimeouts, escalated, proposalTimeouts, rescueEscalations, failures, due }
}
