import { eq } from 'drizzle-orm'
import type { Db, DbTransaction } from '../db/client'
import {
  fulfillmentAddressChangeTasks,
  fulfillmentIncidents,
  incidentDeliveryAttempts,
} from '../db/schema'
import {
  claimDueDeadlines,
  completeClaimedDeadline,
  failClaimedDeadline,
} from './workflow-deadline.service'
import { failDeliveryAttempt } from './fulfillment-delivery-attempt.service'
import { timeoutAddressChangeProposal } from './fulfillment-address-change.service'
import { runFulfillmentTransaction } from './fulfillment-transaction.service'
import { timeoutIncidentStoreResponse } from './fulfillment-incident.service'

/**
 * OPS-EXCEPTIONS-01 phase 10 step 5: the cron stage that actually runs the unified deadline kernel.
 *
 * `workflow-deadline.service` schedules, leases and retries rows; nothing consumed them until now,
 * so deadlines the new engine set (delivery contact windows) never fired. This runner claims a
 * bounded batch with `FOR UPDATE SKIP LOCKED`, dispatches each row by `handlerKind`, and records
 * the outcome. One failing row never blocks the others, and a crashed run is recovered by lease
 * expiry on the next tick.
 */

export type DeadlineRunSummary = {
  claimed: number
  completed: number
  retried: number
  deadLettered: number
  unknownKind: number
}

/** Handlers are pure per-deadline effects; each is idempotent because the kernel may retry it. */
async function dispatch(
  db: Db | DbTransaction,
  deadline: { handlerKind: string; id: string; leaseOwner: string },
  now: Date,
): Promise<'HANDLED' | 'UNKNOWN'> {
  switch (deadline.handlerKind) {
    case 'DELIVERY_CONTACT': {
      // The contact window expired without the customer reappearing: the attempt fails and the
      // goods go back through a return obligation. Already-resolved incidents no-op.
      const incidentId = await incidentForDeadline(db, deadline.id)
      if (incidentId) {
        await failDeliveryAttempt(db, {
          incidentId,
          now,
          actor: { kind: 'SYSTEM_DEADLINE', deadlineId: deadline.id, leaseOwner: deadline.leaseOwner },
        })
      }
      return 'HANDLED'
    }
    case 'ADDRESS_CHANGE_RESPONSE': {
      const proposalId = await addressChangeForDeadline(db, deadline.id)
      if (proposalId) {
        await timeoutAddressChangeProposal(db, {
          proposalId,
          actor: {
            kind: 'SYSTEM_DEADLINE',
            deadlineId: deadline.id,
            leaseOwner: deadline.leaseOwner,
          },
          now,
        })
      }
      return 'HANDLED'
    }
    case 'INCIDENT_STORE_RESPONSE': {
      const incidentId = await storeIncidentForDeadline(db, deadline.id)
      if (incidentId) {
        await timeoutIncidentStoreResponse(db, {
          incidentId,
          actor: {
            kind: 'SYSTEM_DEADLINE',
            deadlineId: deadline.id,
            leaseOwner: deadline.leaseOwner,
          },
          now,
        })
      }
      return 'HANDLED'
    }
    default:
      return 'UNKNOWN'
  }
}

async function storeIncidentForDeadline(
  db: Db | DbTransaction,
  deadlineId: string,
): Promise<string | null> {
  const [row] = await db.select({ id: fulfillmentIncidents.id })
    .from(fulfillmentIncidents)
    .where(eq(fulfillmentIncidents.currentDeadlineId, deadlineId))
    .limit(1)
  return row?.id ?? null
}

async function addressChangeForDeadline(
  db: Db | DbTransaction,
  deadlineId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ id: fulfillmentAddressChangeTasks.id })
    .from(fulfillmentAddressChangeTasks)
    .where(eq(fulfillmentAddressChangeTasks.deadlineId, deadlineId))
    .limit(1)
  return row?.id ?? null
}

/** The contact deadline is linked from the delivery-attempt row that scheduled it. */
async function incidentForDeadline(db: Db | DbTransaction, deadlineId: string): Promise<string | null> {
  const [row] = await db
    .select({ incidentId: incidentDeliveryAttempts.incidentId })
    .from(incidentDeliveryAttempts)
    .where(eq(incidentDeliveryAttempts.contactDeadlineId, deadlineId))
    .limit(1)
  return row?.incidentId ?? null
}

export async function runWorkflowDeadlines(
  db: Db,
  now: Date,
  options: { leaseOwner?: string; limit?: number; leaseMs?: number } = {},
): Promise<DeadlineRunSummary> {
  const claimed = await claimDueDeadlines(db, {
    leaseOwner: options.leaseOwner ?? 'cron',
    now,
    limit: options.limit ?? 50,
    leaseMs: options.leaseMs ?? 60_000,
  })

  const summary: DeadlineRunSummary = { claimed: claimed.length, completed: 0, retried: 0, deadLettered: 0, unknownKind: 0 }
  for (const deadline of claimed) {
    if (!deadline.leaseOwner) throw new Error('claimed deadline has no lease owner')
    try {
      const result = await runFulfillmentTransaction(db, async (tx) => {
        const dispatched = await dispatch(tx, {
          handlerKind: deadline.handlerKind,
          id: deadline.id,
          leaseOwner: deadline.leaseOwner!,
        }, now)
        if (dispatched === 'HANDLED') {
          await completeClaimedDeadline(tx, {
            id: deadline.id,
            leaseOwner: deadline.leaseOwner!,
            now,
          })
        }
        return dispatched
      })
      if (result === 'UNKNOWN') {
        // An unroutable row must not spin forever: record it as a failure so the kernel's
        // attempt budget eventually dead-letters it for an operator.
        summary.unknownKind += 1
        const outcome = await failClaimedDeadline(db, {
          id: deadline.id,
          leaseOwner: deadline.leaseOwner,
          failure: 'UNKNOWN_HANDLER',
          now,
        })
        if (outcome === 'DEAD_LETTER') summary.deadLettered += 1
        else summary.retried += 1
        continue
      }
      summary.completed += 1
    } catch (error) {
      // Never leak a provider/DB message into the deadline row; the kernel stores a bounded code.
      const outcome = await failClaimedDeadline(db, {
        id: deadline.id,
        leaseOwner: deadline.leaseOwner,
        failure: 'HANDLER_FAILED',
        now,
      })
      if (outcome === 'DEAD_LETTER') summary.deadLettered += 1
      else summary.retried += 1
      console.error('cron: falha ao processar prazo do fulfillment', {
        handlerKind: deadline.handlerKind,
        errorClass: error instanceof Error ? error.name : typeof error,
      })
    }
  }
  return summary
}
