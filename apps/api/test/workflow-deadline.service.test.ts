import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeTestDb, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { workflowDeadlines } from '../src/db/schema'
import {
  cancelDeadline, claimDueDeadlines, completeDeadline, failDeadline, scheduleDeadline,
} from '../src/services/workflow-deadline.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

const T0 = new Date('2026-07-24T12:00:00.000Z')
const at = (ms: number) => new Date(T0.getTime() + ms)

describe('scheduleDeadline', () => {
  it('is idempotent per business key', async () => {
    const a = await scheduleDeadline(testDb, { handlerKind: 'STORE_RESPONSE', dueAt: at(1000), businessKey: 'k1' })
    const b = await scheduleDeadline(testDb, { handlerKind: 'STORE_RESPONSE', dueAt: at(9999), businessKey: 'k1' })
    expect(b).toBe(a)
    const rows = await testDb.select().from(workflowDeadlines)
    expect(rows).toHaveLength(1)
  })
})

describe('claimDueDeadlines', () => {
  it('claims only due, pending rows and leases them with a bumped attempt count', async () => {
    await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(-1000), businessKey: 'due' })
    await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(60_000), businessKey: 'future' })
    const claimed = await claimDueDeadlines(testDb, { leaseOwner: 'w1', now: T0, limit: 10, leaseMs: 30_000 })
    expect(claimed).toHaveLength(1)
    expect(claimed[0]!.businessKey).toBe('due')
    expect(claimed[0]!.attemptCount).toBe(1)
    expect(claimed[0]!.leaseOwner).toBe('w1')
  })

  it('re-claims a crashed worker\'s row once the lease expires (retry)', async () => {
    await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(-1000), businessKey: 'crash' })
    const first = await claimDueDeadlines(testDb, { leaseOwner: 'w1', now: T0, limit: 10, leaseMs: 30_000 })
    expect(first).toHaveLength(1)
    // Worker crashes (never completes). Before the lease expires it is not re-claimable.
    expect(await claimDueDeadlines(testDb, { leaseOwner: 'w2', now: at(10_000), limit: 10, leaseMs: 30_000 })).toHaveLength(0)
    // After the lease expires, another worker reclaims it with a higher attempt count.
    const retried = await claimDueDeadlines(testDb, { leaseOwner: 'w2', now: at(40_000), limit: 10, leaseMs: 30_000 })
    expect(retried).toHaveLength(1)
    expect(retried[0]!.attemptCount).toBe(2)
  })

  it('two concurrent claimers get disjoint sets (SKIP LOCKED)', async () => {
    for (let i = 0; i < 6; i++) await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(-1000), businessKey: `d${i}` })
    const [a, b] = await Promise.all([
      claimDueDeadlines(testDb, { leaseOwner: 'w1', now: T0, limit: 10, leaseMs: 30_000 }),
      claimDueDeadlines(testDb, { leaseOwner: 'w2', now: T0, limit: 10, leaseMs: 30_000 }),
    ])
    const idsA = new Set(a.map((r) => r.id))
    const idsB = new Set(b.map((r) => r.id))
    expect(a.length + b.length).toBe(6)
    expect([...idsA].some((id) => idsB.has(id))).toBe(false)
  })
})

describe('completion / cancellation / failure', () => {
  it('completes a claimed deadline and excludes it from future scans', async () => {
    const id = await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(-1000), businessKey: 'done' })
    await claimDueDeadlines(testDb, { leaseOwner: 'w1', now: T0, limit: 10, leaseMs: 30_000 })
    await completeDeadline(testDb, id, at(1000))
    const [row] = await testDb.select().from(workflowDeadlines).where(eq(workflowDeadlines.id, id))
    expect(row!.status).toBe('DONE')
    expect(row!.completedAt).not.toBeNull()
    expect(await claimDueDeadlines(testDb, { leaseOwner: 'w2', now: at(99_999), limit: 10, leaseMs: 30_000 })).toHaveLength(0)
  })

  it('cancels a pending deadline', async () => {
    const id = await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(-1000), businessKey: 'cancel' })
    await cancelDeadline(testDb, id, at(1000))
    const [row] = await testDb.select().from(workflowDeadlines).where(eq(workflowDeadlines.id, id))
    expect(row!.status).toBe('CANCELLED')
  })

  it('retries on failure until the attempt budget is exhausted, then dead-letters', async () => {
    const id = await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(-1000), businessKey: 'fail', maxAttempts: 1 })
    // First claim -> attemptCount 1; failure with maxAttempts 1 -> dead-letter (attemptCount >= max).
    await claimDueDeadlines(testDb, { leaseOwner: 'w1', now: T0, limit: 10, leaseMs: 30_000 })
    const outcome = await failDeadline(testDb, id, 'handler blew up', at(1000))
    expect(outcome).toBe('DEAD_LETTER')
    const [row] = await testDb.select().from(workflowDeadlines).where(eq(workflowDeadlines.id, id))
    expect(row!.status).toBe('CANCELLED')
    expect(row!.lastFailure).toBe('handler blew up')
  })

  it('releases the lease for retry when attempts remain', async () => {
    const id = await scheduleDeadline(testDb, { handlerKind: 'H', dueAt: at(-1000), businessKey: 'retry', maxAttempts: 5 })
    await claimDueDeadlines(testDb, { leaseOwner: 'w1', now: T0, limit: 10, leaseMs: 30_000 })
    const outcome = await failDeadline(testDb, id, 'transient', at(1000))
    expect(outcome).toBe('RETRY')
    // Immediately reclaimable (lease released), still PENDING.
    const again = await claimDueDeadlines(testDb, { leaseOwner: 'w2', now: at(2000), limit: 10, leaseMs: 30_000 })
    expect(again).toHaveLength(1)
    expect(again[0]!.attemptCount).toBe(2)
  })
})
