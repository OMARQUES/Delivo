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

export async function hashFulfillmentUploadInput(input: {
  contentType: string
  sizeBytes: number
  bytes: ArrayBuffer
}): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', input.bytes)
  const contentDigest = Array.from(
    new Uint8Array(digest),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('')
  return hashFulfillmentCommandInput({
    contentDigest,
    contentType: input.contentType,
    sizeBytes: input.sizeBytes,
  })
}

type CommandReplay = {
  kind: 'REPLAY'
  resultCode: string
  resultResourceId: string | null
  httpStatus: number
  resultBody: string
  resultContentType: string | null
}

function completedReplay(
  existing: typeof fulfillmentCommandReceipts.$inferSelect,
): CommandReplay {
  if (
    existing.status !== 'COMPLETED'
    || existing.resultCode === null
    || existing.httpStatus === null
    || existing.resultBody === null
  ) {
    throw new FulfillmentCommandError('COMMAND_IN_PROGRESS', 'Comando ainda em processamento')
  }
  return {
    kind: 'REPLAY',
    resultCode: existing.resultCode,
    resultResourceId: existing.resultResourceId,
    httpStatus: existing.httpStatus,
    resultBody: existing.resultBody,
    resultContentType: existing.resultContentType,
  }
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
  | CommandReplay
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
  return completedReplay(existing)
}

/**
 * Claims an external-storage command without holding a database transaction over R2 I/O.
 * STARTED receipts are resumable: their UUID is also the immutable object-key suffix.
 */
export async function claimResumableFulfillmentCommand(
  tx: DbTransaction,
  input: {
    actor: Extract<FulfillmentCommandActor, { kind: 'USER' }>
    commandType: string
    resourceId: string
    idempotencyKey: string
    inputHash: string
  },
): Promise<{ kind: 'CLAIMED' | 'RESUME'; receiptId: string } | CommandReplay> {
  const [created] = await tx.insert(fulfillmentCommandReceipts).values({
    actorKind: 'USER',
    actorId: input.actor.userId,
    actorRole: input.actor.role,
    commandType: input.commandType,
    resourceId: input.resourceId,
    idempotencyKey: input.idempotencyKey,
    inputHash: input.inputHash,
  }).onConflictDoNothing().returning({ id: fulfillmentCommandReceipts.id })
  if (created) return { kind: 'CLAIMED', receiptId: created.id }

  const [existing] = await tx.select().from(fulfillmentCommandReceipts).where(and(
    eq(fulfillmentCommandReceipts.actorKind, 'USER'),
    eq(fulfillmentCommandReceipts.actorId, input.actor.userId),
    eq(fulfillmentCommandReceipts.commandType, input.commandType),
    eq(fulfillmentCommandReceipts.resourceId, input.resourceId),
    eq(fulfillmentCommandReceipts.idempotencyKey, input.idempotencyKey),
  )).limit(1)
  if (!existing) throw new Error('resumable command receipt conflict could not be resolved')
  if (existing.inputHash !== input.inputHash) {
    throw new FulfillmentCommandError(
      'IDEMPOTENCY_KEY_REUSED',
      'Chave de idempotência já usada para outra intenção',
    )
  }
  if (existing.status === 'COMPLETED') return completedReplay(existing)
  return { kind: 'RESUME', receiptId: existing.id }
}

export async function completeFulfillmentCommand(
  tx: DbTransaction,
  receiptId: string,
  result: {
    resultCode: string
    resultResourceId: string | null
    httpStatus: number
    resultBody: string
    resultContentType: string | null
  },
): Promise<typeof result> {
  if (
    !Number.isSafeInteger(result.httpStatus)
    || result.httpStatus < 200
    || result.httpStatus > 299
    || new TextEncoder().encode(result.resultBody).byteLength > 262_144
    || (result.resultContentType !== null && (
      result.resultContentType.length < 1
      || result.resultContentType.length > 100
    ))
  ) {
    throw new TypeError('command result is outside the bounded HTTP contract')
  }
  const [completed] = await tx.update(fulfillmentCommandReceipts).set({
    status: 'COMPLETED',
    resultCode: result.resultCode,
    resultResourceId: result.resultResourceId,
    httpStatus: result.httpStatus,
    resultBody: result.resultBody,
    resultContentType: result.resultContentType,
    completedAt: new Date(),
  }).where(and(
    eq(fulfillmentCommandReceipts.id, receiptId),
    eq(fulfillmentCommandReceipts.status, 'STARTED'),
  )).returning({
    resultCode: fulfillmentCommandReceipts.resultCode,
    resultResourceId: fulfillmentCommandReceipts.resultResourceId,
    httpStatus: fulfillmentCommandReceipts.httpStatus,
    resultBody: fulfillmentCommandReceipts.resultBody,
    resultContentType: fulfillmentCommandReceipts.resultContentType,
  })
  if (
    !completed?.resultCode
    || completed.httpStatus === null
    || completed.resultBody === null
  ) {
    const [existing] = await tx.select().from(fulfillmentCommandReceipts)
      .where(eq(fulfillmentCommandReceipts.id, receiptId)).limit(1)
    if (
      existing?.status === 'COMPLETED'
      && existing.resultCode === result.resultCode
      && existing.resultResourceId === result.resultResourceId
      && existing.httpStatus === result.httpStatus
      && existing.resultBody === result.resultBody
      && existing.resultContentType === result.resultContentType
    ) {
      return result
    }
    throw new Error('command receipt was not claimable')
  }
  return {
    resultCode: completed.resultCode,
    resultResourceId: completed.resultResourceId,
    httpStatus: completed.httpStatus,
    resultBody: completed.resultBody,
    resultContentType: completed.resultContentType,
  }
}
