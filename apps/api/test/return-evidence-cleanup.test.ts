import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest'
import { and, eq } from 'drizzle-orm'
import {
  closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser,
  migrateTestDb, testDb, truncateAll,
} from './helpers/test-db'
import { orders, returnEvidence, returnEvidenceAudit } from '../src/db/schema'
import { runReturnEvidenceCleanup } from '../src/services/return-evidence-cleanup.service'

const storeInput = {
  name: 'Loja Cleanup', slug: 'loja-cleanup', category: 'MERCADO' as const,
  phone: '4433334444', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9,
  owner: { name: 'Lojista', email: 'cleanup-store@test.local', password: 'senha123' },
}

let storeId: string
let customerId: string
let driverId: string

const deleteObject = vi.fn(async () => undefined)
const bucket = { delete: deleteObject } as unknown as R2Bucket

beforeAll(async () => {
  await migrateTestDb()
})

beforeEach(async () => {
  await truncateAll()
  deleteObject.mockReset()
  deleteObject.mockResolvedValue(undefined)
  const store = await createActiveStoreTestFixture(storeInput)
  storeId = store.id
  const customer = await createVerifiedTestUser({
    name: 'Cliente Cleanup', email: 'cleanup-customer@test.local', role: 'CUSTOMER', status: 'ACTIVE',
  })
  const driver = await createVerifiedTestUser({
    name: 'Driver Cleanup', email: 'cleanup-driver@test.local', role: 'DRIVER', status: 'ACTIVE',
  })
  customerId = customer.id
  driverId = driver.id
})

afterAll(closeTestDb)

async function seedOrder() {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, driverId, status: 'DELIVERY_FAILED', fulfillment: 'DELIVERY',
    paymentMethod: 'CASH', subtotalCents: 1_000, deliveryFeeCents: 500, totalCents: 1_500,
    idempotencyKey: crypto.randomUUID(), returnPendingAt: new Date(Date.now() - 60_000),
  }).returning()
  return order!
}

async function seedEvidence(over: Partial<typeof returnEvidence.$inferInsert> = {}) {
  const order = await seedOrder()
  const [evidence] = await testDb.insert(returnEvidence).values({
    orderId: order.id, objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`, contentType: 'image/webp',
    sizeBytes: 3, expiresAt: new Date(Date.now() - 1_000), ...over,
  }).returning()
  return evidence!
}

describe('runReturnEvidenceCleanup', () => {
  it('claims due evidence, deletes object, and creates a tombstone audit', async () => {
    const evidence = await seedEvidence()
    const now = new Date()
    const summary = await runReturnEvidenceCleanup(testDb, bucket, now)

    expect(summary).toMatchObject({ claimed: 1, deleted: 1, failed: 0, auditsPurged: 0, tombstonesPurged: 0 })
    expect(deleteObject).toHaveBeenCalledWith(evidence.objectKey)
    const [row] = await testDb.select().from(returnEvidence).where(eq(returnEvidence.id, evidence.id))
    expect(row).toMatchObject({ objectKey: null, deletedAt: expect.any(Date), deleteAttemptCount: 1 })
    const [audit] = await testDb.select().from(returnEvidenceAudit).where(and(
      eq(returnEvidenceAudit.evidenceId, evidence.id), eq(returnEvidenceAudit.result, 'DELETED'),
    ))
    expect(audit?.action).toBe('DELETE')
    expect(audit?.actorRole).toBe('SYSTEM')
    expect(audit?.purgeAt).toBeInstanceOf(Date)
  })

  it('leaves future evidence untouched and respects batch limit', async () => {
    const future = await seedEvidence({ expiresAt: new Date(Date.now() + 60 * 60_000) })
    const due = await seedEvidence()
    const secondDue = await seedEvidence()
    const summary = await runReturnEvidenceCleanup(testDb, bucket, new Date(), 1)

    expect(summary.claimed).toBe(1)
    expect(deleteObject).toHaveBeenCalledTimes(1)
    expect(deleteObject).toHaveBeenCalledWith(due.objectKey)
    expect(deleteObject).not.toHaveBeenCalledWith(future.objectKey)
    expect(deleteObject).not.toHaveBeenCalledWith(secondDue.objectKey)
  })

  it('retries failed deletion with bounded class and one-minute backoff', async () => {
    const evidence = await seedEvidence()
    deleteObject.mockRejectedValueOnce(new Error('provider body contains key'))
    const now = new Date()
    const summary = await runReturnEvidenceCleanup(testDb, bucket, now)

    expect(summary).toMatchObject({ claimed: 1, deleted: 0, failed: 1 })
    const [row] = await testDb.select().from(returnEvidence).where(eq(returnEvidence.id, evidence.id))
    expect(row?.objectKey).toBe(evidence.objectKey)
    expect(row?.deleteAttemptCount).toBe(1)
    expect(row?.lastDeleteFailure).toBe('R2_DELETE_FAILED')
    expect(row?.nextDeleteAttemptAt?.getTime()).toBe(now.getTime() + 60_000)
    expect(row?.deleteLeaseOwner).toBeNull()
  })

  it('recovers an expired lease and does not claim a live lease', async () => {
    const expired = await seedEvidence({
      deleteLeaseOwner: 'old-run', deleteLeasedUntil: new Date(Date.now() - 1_000),
      nextDeleteAttemptAt: new Date(Date.now() - 1_000),
    })
    const live = await seedEvidence({
      deleteLeaseOwner: 'live-run', deleteLeasedUntil: new Date(Date.now() + 60_000),
      nextDeleteAttemptAt: new Date(Date.now() - 1_000),
    })
    const summary = await runReturnEvidenceCleanup(testDb, bucket, new Date())

    expect(summary.deleted).toBe(1)
    expect(deleteObject).toHaveBeenCalledWith(expired.objectKey)
    expect(deleteObject).not.toHaveBeenCalledWith(live.objectKey)
  })

  it('recovers rows when either lease component is missing', async () => {
    const missingOwner = await seedEvidence({
      deleteLeaseOwner: null,
      deleteLeasedUntil: new Date(Date.now() + 60_000),
    })
    const missingDeadline = await seedEvidence({
      deleteLeaseOwner: 'interrupted-run',
      deleteLeasedUntil: null,
    })

    const summary = await runReturnEvidenceCleanup(testDb, bucket, new Date())

    expect(summary.deleted).toBe(2)
    expect(deleteObject).toHaveBeenCalledWith(missingOwner.objectKey)
    expect(deleteObject).toHaveBeenCalledWith(missingDeadline.objectKey)
  })

  it('caps repeated deletion failures at a six-hour retry delay', async () => {
    const evidence = await seedEvidence({ deleteAttemptCount: 99 })
    deleteObject.mockRejectedValueOnce(new Error('provider unavailable'))
    const now = new Date()

    await runReturnEvidenceCleanup(testDb, bucket, now)

    const [row] = await testDb.select().from(returnEvidence).where(eq(returnEvidence.id, evidence.id))
    expect(row?.deleteAttemptCount).toBe(100)
    expect(row?.nextDeleteAttemptAt?.getTime()).toBe(now.getTime() + 6 * 60 * 60_000)
  })

  it('recovers safely after a crash deleted R2 but left an expired database lease', async () => {
    const evidence = await seedEvidence({
      deleteAttemptCount: 1,
      deleteLeaseOwner: 'crashed-run',
      deleteLeasedUntil: new Date(Date.now() - 1_000),
    })
    // R2 delete is idempotent: undefined also represents an already-missing key.
    deleteObject.mockResolvedValueOnce(undefined)

    await runReturnEvidenceCleanup(testDb, bucket, new Date())

    const [row] = await testDb.select().from(returnEvidence).where(eq(returnEvidence.id, evidence.id))
    expect(row).toMatchObject({ objectKey: null, deletedAt: expect.any(Date), deleteAttemptCount: 2 })
  })

  it('lets two cleanup workers claim a due row only once', async () => {
    const evidence = await seedEvidence()

    const summaries = await Promise.all([
      runReturnEvidenceCleanup(testDb, bucket, new Date(), 1),
      runReturnEvidenceCleanup(testDb, bucket, new Date(), 1),
    ])

    expect(summaries.reduce((total, summary) => total + summary.claimed, 0)).toBe(1)
    expect(deleteObject).toHaveBeenCalledTimes(1)
    expect(deleteObject).toHaveBeenCalledWith(evidence.objectKey)
  })

  it('treats a missing R2 object as successful idempotent deletion', async () => {
    const evidence = await seedEvidence()
    deleteObject.mockResolvedValueOnce(undefined)
    await runReturnEvidenceCleanup(testDb, bucket, new Date())
    const [row] = await testDb.select().from(returnEvidence).where(eq(returnEvidence.id, evidence.id))
    expect(row?.objectKey).toBeNull()
  })

  it('purges due audits before old tombstones', async () => {
    const evidence = await seedEvidence({
      objectKey: null,
      deletedAt: new Date(Date.now() - 91 * 86_400_000),
      expiresAt: new Date(Date.now() - 92 * 86_400_000),
    })
    const purgeAt = new Date(Date.now() - 1_000)
    await testDb.insert(returnEvidenceAudit).values({
      evidenceId: evidence.id, orderId: evidence.orderId, actorRole: 'SYSTEM', action: 'DELETE',
      result: 'DELETED', requestId: crypto.randomUUID(), purgeAt,
    })
    const summary = await runReturnEvidenceCleanup(testDb, bucket, new Date())
    expect(summary.auditsPurged).toBe(1)
    expect(summary.tombstonesPurged).toBe(1)
    expect(await testDb.select().from(returnEvidence).where(eq(returnEvidence.id, evidence.id))).toHaveLength(0)
    expect(await testDb.select().from(returnEvidenceAudit).where(eq(returnEvidenceAudit.evidenceId, evidence.id))).toHaveLength(0)
  })

  it('does not purge a tombstone while its audit retention is active', async () => {
    const evidence = await seedEvidence({
      objectKey: null,
      deletedAt: new Date(Date.now() - 91 * 86_400_000),
      expiresAt: new Date(Date.now() - 92 * 86_400_000),
    })
    await testDb.insert(returnEvidenceAudit).values({
      evidenceId: evidence.id, orderId: evidence.orderId, actorRole: 'SYSTEM', action: 'DELETE',
      result: 'DELETED', requestId: crypto.randomUUID(), purgeAt: new Date(Date.now() + 60_000),
    })
    const summary = await runReturnEvidenceCleanup(testDb, bucket, new Date())
    expect(summary.tombstonesPurged).toBe(0)
    expect(await testDb.select().from(returnEvidence).where(eq(returnEvidence.id, evidence.id))).toHaveLength(1)
  })
})
