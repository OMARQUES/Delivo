import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import {
  RETURN_EVIDENCE_MAX_SIZE_BYTES,
  ReturnEvidenceConfigError,
  computeReturnEvidenceExpiresAt,
  resolveReturnEvidenceRetentionDays,
} from '../src/services/return-evidence-config'
import { orders, returnEvidence, returnEvidenceAudit, stores, users } from '../src/db/schema'
import { closeTestDb, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

beforeAll(migrateTestDb)
afterAll(closeTestDb)

describe('return evidence retention config (fail closed)', () => {
  it('defaults to 90 days when the env var is absent', () => {
    expect(resolveReturnEvidenceRetentionDays(undefined)).toBe(90)
  })

  it('accepts the inclusive bounds 1 and 365', () => {
    expect(resolveReturnEvidenceRetentionDays('1')).toBe(1)
    expect(resolveReturnEvidenceRetentionDays('365')).toBe(365)
  })

  it('normalizes surrounding whitespace on integer input', () => {
    expect(resolveReturnEvidenceRetentionDays(' 90 ')).toBe(90)
    expect(resolveReturnEvidenceRetentionDays('\t120\n')).toBe(120)
  })

  it.each([
    ['zero', '0'],
    ['negative', '-1'],
    ['decimal', '90.5'],
    ['over bound', '366'],
    ['explicit empty', ''],
    ['whitespace only', '   '],
    ['nonnumeric', 'noventa'],
    ['scientific notation', '9e1'],
    ['trailing unit', '90d'],
  ])('rejects %s values with a sanitized configuration error', (_label, raw) => {
    let caught: unknown
    try {
      resolveReturnEvidenceRetentionDays(raw)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ReturnEvidenceConfigError)
    // Fail closed without echoing attacker/operator-controlled raw input.
    if (raw.trim().length > 0) {
      expect((caught as Error).message).not.toContain(raw.trim())
    }
  })

  it('computes expiry from a single captured now (pure)', () => {
    const now = new Date('2026-07-19T12:00:00.000Z')
    const expiry = computeReturnEvidenceExpiresAt(now, 90)
    expect(expiry.toISOString()).toBe('2026-10-17T12:00:00.000Z')
    // Pure: same inputs, same output; the captured instant is not mutated.
    expect(computeReturnEvidenceExpiresAt(now, 90).getTime()).toBe(expiry.getTime())
    expect(now.toISOString()).toBe('2026-07-19T12:00:00.000Z')
    expect(computeReturnEvidenceExpiresAt(now, 1).getTime()).toBe(now.getTime() + 86_400_000)
  })

  it('exposes the 5 MiB evidence size ceiling', () => {
    expect(RETURN_EVIDENCE_MAX_SIZE_BYTES).toBe(5 * 1024 * 1024)
  })
})

/** Drizzle envelopa erros do driver; o nome da constraint fica na cadeia de `cause`. */
async function expectDbRejection(promise: Promise<unknown>, pattern: RegExp) {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  )
  expect(caught, `expected rejection matching ${pattern}`).toBeInstanceOf(Error)
  const messages: string[] = []
  let current: unknown = caught
  while (current instanceof Error) {
    messages.push(current.message)
    current = current.cause
  }
  expect(messages.join('\n')).toMatch(pattern)
}

describe('return evidence schema contract', () => {
  beforeEach(truncateAll)

  async function orderFixture() {
    const suffix = crypto.randomUUID()
    const [owner] = await testDb.insert(users).values({
      name: 'Dona Loja', email: `owner-${suffix}@test.local`, role: 'STORE',
    }).returning()
    const [customer] = await testDb.insert(users).values({
      name: 'Cliente', email: `customer-${suffix}@test.local`,
    }).returning()
    const [store] = await testDb.insert(stores).values({
      ownerUserId: owner!.id, name: 'Loja', slug: `loja-${suffix}`, category: 'restaurante',
      phone: '11999999999', city: 'Cidade', addressText: 'Rua 1', lat: 0, lng: 0,
    }).returning()
    const [order] = await testDb.insert(orders).values({
      storeId: store!.id, customerId: customer!.id, fulfillment: 'DELIVERY', paymentMethod: 'CASH',
      subtotalCents: 1000, totalCents: 1000, idempotencyKey: suffix,
    }).returning()
    return { order: order!, customer: customer! }
  }

  function activeEvidence(orderId: string, overrides: Partial<typeof returnEvidence.$inferInsert> = {}) {
    return {
      orderId,
      objectKey: `return-evidence/v1/${crypto.randomUUID()}.webp`,
      contentType: 'image/webp',
      sizeBytes: 1024,
      expiresAt: new Date(Date.now() + 90 * 86_400_000),
      ...overrides,
    }
  }

  it('dropped the legacy orders.return_photo_keys JSONB column', async () => {
    const rows = await testDb.execute<{ count: string }>(sql`
      select count(*)::text as count
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'orders'
        and column_name = 'return_photo_keys'
    `)
    expect(rows[0]!.count).toBe('0')
  })

  it('accepts an active row and a tombstone, rejecting mixed lifecycle states', async () => {
    const { order } = await orderFixture()
    // Active: object present, not deleted.
    await testDb.insert(returnEvidence).values(activeEvidence(order.id))
    // Tombstone: object gone, deletion confirmed.
    await testDb.insert(returnEvidence).values(activeEvidence(order.id, {
      objectKey: null, deletedAt: new Date(),
    }))
    // Mixed state 1: no object and not deleted.
    await expectDbRejection(
      testDb.insert(returnEvidence).values(activeEvidence(order.id, { objectKey: null })),
      /return_evidence_active_or_tombstone/,
    )
    // Mixed state 2: object still present but marked deleted.
    await expectDbRejection(
      testDb.insert(returnEvidence).values(activeEvidence(order.id, { deletedAt: new Date() })),
      /return_evidence_active_or_tombstone/,
    )
  })

  it('keeps object_key unique while non-null and allows many null tombstones', async () => {
    const { order } = await orderFixture()
    const objectKey = `return-evidence/v1/${crypto.randomUUID()}.webp`
    await testDb.insert(returnEvidence).values(activeEvidence(order.id, { objectKey }))
    await expectDbRejection(
      testDb.insert(returnEvidence).values(activeEvidence(order.id, { objectKey })),
      /return_evidence_object_key_unique/,
    )
    await testDb.insert(returnEvidence).values(activeEvidence(order.id, { objectKey: null, deletedAt: new Date() }))
    await testDb.insert(returnEvidence).values(activeEvidence(order.id, { objectKey: null, deletedAt: new Date() }))
    expect(await testDb.select().from(returnEvidence)).toHaveLength(3)
  })

  it('only accepts canonical image/webp evidence and rejects legacy MIME types', async () => {
    const { order } = await orderFixture()
    await testDb.insert(returnEvidence).values(activeEvidence(order.id, { contentType: 'image/webp' }))
    for (const contentType of ['image/jpeg', 'image/png', 'image/svg+xml']) {
      await expectDbRejection(
        testDb.insert(returnEvidence).values(activeEvidence(order.id, { contentType })),
        /return_evidence_content_type_allowed/,
      )
    }
  })

  it('requires a canonical return-evidence/v1 webp object key', async () => {
    const { order } = await orderFixture()
    await expectDbRejection(
      testDb.insert(returnEvidence).values(activeEvidence(order.id, { objectKey: `returns/${crypto.randomUUID()}.jpg` })),
      /return_evidence_object_key_canonical/,
    )
  })

  it('bounds size to 1..5 MiB', async () => {
    const { order } = await orderFixture()
    await testDb.insert(returnEvidence).values(activeEvidence(order.id, { sizeBytes: 1 }))
    await testDb.insert(returnEvidence).values(activeEvidence(order.id, { sizeBytes: RETURN_EVIDENCE_MAX_SIZE_BYTES }))
    await expectDbRejection(
      testDb.insert(returnEvidence).values(activeEvidence(order.id, { sizeBytes: 0 })),
      /return_evidence_size_bytes_valid/,
    )
    await expectDbRejection(
      testDb.insert(returnEvidence).values(activeEvidence(order.id, { sizeBytes: RETURN_EVIDENCE_MAX_SIZE_BYTES + 1 })),
      /return_evidence_size_bytes_valid/,
    )
  })

  it('rejects negative delete attempt counts and restricts order deletion', async () => {
    const { order } = await orderFixture()
    await expectDbRejection(
      testDb.insert(returnEvidence).values(activeEvidence(order.id, { deleteAttemptCount: -1 })),
      /return_evidence_delete_attempt_count_valid/,
    )
    await testDb.insert(returnEvidence).values(activeEvidence(order.id))
    // Evidence must never dangle: deleting the order is blocked while evidence exists.
    await expectDbRejection(
      testDb.delete(orders).where(sql`${orders.id} = ${order.id}`),
      /violates foreign key constraint/,
    )
  })

  it('audits with allowlisted enums and keeps audit rows when evidence is deleted', async () => {
    const { order, customer } = await orderFixture()
    const [evidence] = await testDb.insert(returnEvidence).values(activeEvidence(order.id)).returning()
    const [audit] = await testDb.insert(returnEvidenceAudit).values({
      evidenceId: evidence!.id,
      orderId: order.id,
      actorUserId: customer.id,
      actorRole: 'ADMIN',
      action: 'READ',
      result: 'SERVED',
      requestId: crypto.randomUUID(),
      purgeAt: new Date(Date.now() + 90 * 86_400_000),
    }).returning()
    expect(audit!.createdAt).toBeInstanceOf(Date)

    await expectDbRejection(testDb.insert(returnEvidenceAudit).values({
      requestedEvidenceId: crypto.randomUUID(),
      actorRole: 'HACKER' as never,
      action: 'READ',
      result: 'NOT_FOUND',
      requestId: crypto.randomUUID(),
    }), /invalid input value for enum/)
    await expectDbRejection(testDb.insert(returnEvidenceAudit).values({
      actorRole: 'SYSTEM',
      action: 'EXFILTRATE' as never,
      result: 'DENIED',
      requestId: crypto.randomUUID(),
    }), /invalid input value for enum/)
    await expectDbRejection(testDb.insert(returnEvidenceAudit).values({
      actorRole: 'SYSTEM',
      action: 'DELETE',
      result: 'SHRUGGED' as never,
      requestId: crypto.randomUUID(),
    }), /invalid input value for enum/)

    // Generic not-found attempts persist only the requested id (no FK target).
    await testDb.insert(returnEvidenceAudit).values({
      requestedEvidenceId: crypto.randomUUID(),
      actorRole: 'CUSTOMER',
      action: 'READ',
      result: 'NOT_FOUND',
      requestId: crypto.randomUUID(),
    })

    // Deleting the evidence row must not cascade-delete audit before its purge deadline.
    await testDb.delete(returnEvidence).where(sql`${returnEvidence.id} = ${evidence!.id}`)
    const [kept] = await testDb.select().from(returnEvidenceAudit)
      .where(sql`${returnEvidenceAudit.id} = ${audit!.id}`)
    expect(kept).toBeDefined()
    expect(kept!.evidenceId).toBeNull()
    expect(kept!.orderId).toBe(order.id)
  })

  it('indexes cleanup deadlines, lease claims, order projection, and audit purge', async () => {
    const rows = await testDb.execute<{ indexname: string }>(sql`
      select indexname from pg_indexes
      where schemaname = 'public'
        and tablename in ('return_evidence', 'return_evidence_audit')
      order by indexname
    `)
    const names = rows.map((row) => row.indexname)
    expect(names).toEqual(expect.arrayContaining([
      'return_evidence_order_idx',
      'return_evidence_object_key_unique',
      'return_evidence_expires_at_idx',
      'return_evidence_delete_due_idx',
      'return_evidence_audit_evidence_idx',
      'return_evidence_audit_order_idx',
      'return_evidence_audit_purge_at_idx',
    ]))
  })
})
