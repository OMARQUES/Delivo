import { and, eq } from 'drizzle-orm'
import type { DbTransaction } from '../db/client'
import { fulfillmentCommandReceipts } from '../db/schema'

export type FulfillmentCommandActor =
  | { kind: 'USER'; role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'; userId: string }
  | { kind: 'SYSTEM_DEADLINE'; deadlineId: string; leaseOwner: string }

export class FulfillmentCommandError extends Error {
  constructor(
    public code: 'IDEMPOTENCY_KEY_REUSED' | 'COMMAND_IN_PROGRESS',
    message: string,
    public status: 409 = 409,
  ) {
    super(message)
    this.name = 'FulfillmentCommandError'
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('command input contains a non-finite number')
    return JSON.stringify(value)
  }
  if (value instanceof Date) return JSON.stringify(value.toISOString())
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const entries = Object.keys(record).sort().map((key) => {
      if (record[key] === undefined) throw new TypeError('command input contains undefined')
      return `${JSON.stringify(key)}:${canonicalJson(record[key])}`
    })
    return `{${entries.join(',')}}`
  }
  throw new TypeError('command input is not canonical JSON')
}

export async function hashFulfillmentCommandInput(input: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(input))
  const digest = await crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function claimFulfillmentCommand(
  tx: DbTransaction,
  input: {
    actor: FulfillmentCommandActor
    commandType: string
    resourceId: string
    idempotencyKey: string
    inputHash: string
  },
): Promise<
  | { kind: 'CLAIMED'; receiptId: string }
  | { kind: 'REPLAY'; resultCode: string; resultResourceId: string | null }
> {
  const actorKind = input.actor.kind
  const actorId = input.actor.kind === 'USER' ? input.actor.userId : input.actor.deadlineId
  const actorRole = input.actor.kind === 'USER' ? input.actor.role : null
  const [created] = await tx.insert(fulfillmentCommandReceipts).values({
    actorKind,
    actorId,
    actorRole,
    commandType: input.commandType,
    resourceId: input.resourceId,
    idempotencyKey: input.idempotencyKey,
    inputHash: input.inputHash,
  }).onConflictDoNothing().returning({ id: fulfillmentCommandReceipts.id })
  if (created) return { kind: 'CLAIMED', receiptId: created.id }

  const [existing] = await tx.select().from(fulfillmentCommandReceipts).where(and(
    eq(fulfillmentCommandReceipts.actorKind, actorKind),
    eq(fulfillmentCommandReceipts.actorId, actorId),
    eq(fulfillmentCommandReceipts.commandType, input.commandType),
    eq(fulfillmentCommandReceipts.resourceId, input.resourceId),
    eq(fulfillmentCommandReceipts.idempotencyKey, input.idempotencyKey),
  )).limit(1)
  if (!existing) throw new Error('command receipt conflict could not be resolved')
  if (existing.inputHash !== input.inputHash) {
    throw new FulfillmentCommandError(
      'IDEMPOTENCY_KEY_REUSED',
      'Chave de idempotência já usada para outra intenção',
    )
  }
  if (existing.status !== 'COMPLETED' || existing.resultCode === null) {
    throw new FulfillmentCommandError('COMMAND_IN_PROGRESS', 'Comando ainda em processamento')
  }
  return {
    kind: 'REPLAY',
    resultCode: existing.resultCode,
    resultResourceId: existing.resultResourceId,
  }
}

export async function completeFulfillmentCommand(
  tx: DbTransaction,
  receiptId: string,
  result: { resultCode: string; resultResourceId: string | null },
): Promise<{ resultCode: string; resultResourceId: string | null }> {
  const [completed] = await tx.update(fulfillmentCommandReceipts).set({
    status: 'COMPLETED',
    resultCode: result.resultCode,
    resultResourceId: result.resultResourceId,
    completedAt: new Date(),
  }).where(and(
    eq(fulfillmentCommandReceipts.id, receiptId),
    eq(fulfillmentCommandReceipts.status, 'STARTED'),
  )).returning({
    resultCode: fulfillmentCommandReceipts.resultCode,
    resultResourceId: fulfillmentCommandReceipts.resultResourceId,
  })
  if (!completed?.resultCode) throw new Error('command receipt was not claimable')
  return { resultCode: completed.resultCode, resultResourceId: completed.resultResourceId }
}
