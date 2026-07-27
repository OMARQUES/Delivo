import { and, count, eq, isNull, sql } from 'drizzle-orm'
import type {
  CustomerRemedyPreference,
  DamageCategory,
  IncidentOriginRole,
  ItemClaimType,
} from '@delivery/shared'
import type { Db, DbTransaction } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentDraftClaimComponents,
  incidentDrafts,
  incidentEvidence,
  orders,
  returnEvidence,
  rescueTransfers,
  stores,
} from '../db/schema'
import { quotaExceededError } from '../uploads/image-normalizer'
import { reportTaskCargoDamageInTransaction } from './cargo-damage.service'
import { lockTaskGeneration } from './fulfillment-generation.service'
import { openTaskItemClaimInTransaction } from './fulfillment-item-claim.service'
import { IncidentError } from './incident.service'

const MIN_DRAFT_TTL_MINUTES = 5
const MAX_DRAFT_TTL_MINUTES = 120
export const DEFAULT_INCIDENT_DRAFT_TTL_MINUTES = 30
export const INCIDENT_EVIDENCE_SLOT_LIMIT = 3

export function resolveIncidentDraftTtlMinutes(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_INCIDENT_DRAFT_TTL_MINUTES
  const value = raw.trim()
  if (!/^[0-9]+$/.test(value)) throw new Error('INCIDENT_DRAFT_TTL_MINUTES inválido')
  const minutes = Number(value)
  if (
    !Number.isSafeInteger(minutes)
    || minutes < MIN_DRAFT_TTL_MINUTES
    || minutes > MAX_DRAFT_TTL_MINUTES
  ) {
    throw new Error('INCIDENT_DRAFT_TTL_MINUTES inválido')
  }
  return minutes
}

function assertTtlMinutes(ttlMinutes: number): void {
  if (
    !Number.isSafeInteger(ttlMinutes)
    || ttlMinutes < MIN_DRAFT_TTL_MINUTES
    || ttlMinutes > MAX_DRAFT_TTL_MINUTES
  ) {
    throw new IncidentError('INCIDENT_NOT_ALLOWED', 'Prazo do rascunho inválido', 400)
  }
}

function expiresAt(now: Date, ttlMinutes: number): Date {
  assertTtlMinutes(ttlMinutes)
  return new Date(now.getTime() + ttlMinutes * 60_000)
}

type DraftDescriptor = { id: string; expiresAt: string }

async function loadMatchingCustomerReplay(
  tx: DbTransaction,
  input: CreateCustomerClaimDraftInput,
): Promise<DraftDescriptor | null> {
  const [row] = await tx.select().from(incidentDrafts).where(and(
    eq(incidentDrafts.authorUserId, input.customerUserId),
    eq(incidentDrafts.requestKey, input.requestKey),
  )).limit(1)
  if (!row) return null
  const components = await tx.select({
    fulfillmentTaskItemId: incidentDraftClaimComponents.fulfillmentTaskItemId,
    quantity: incidentDraftClaimComponents.quantity,
  }).from(incidentDraftClaimComponents)
    .where(eq(incidentDraftClaimComponents.draftId, row.id))
  const expected = [...input.components]
    .map((c) => `${c.fulfillmentTaskItemId}:${c.quantity}`)
    .sort()
  const actual = components.map((c) => `${c.fulfillmentTaskItemId}:${c.quantity}`).sort()
  if (
    row.kind !== 'CUSTOMER_CLAIM'
    || row.affectedTaskId !== input.taskId
    || row.claimType !== input.type
    || row.customerPreference !== input.preference
    || expected.length !== actual.length
    || expected.some((value, index) => value !== actual[index])
  ) {
    throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave já usada para outro rascunho', 409)
  }
  return { id: row.id, expiresAt: row.expiresAt.toISOString() }
}

export type CreateCustomerClaimDraftInput = {
  orderId: string
  taskId: string
  customerUserId: string
  type: ItemClaimType
  preference: CustomerRemedyPreference
  components: readonly { fulfillmentTaskItemId: string; quantity: number }[]
  requestKey: string
  now: Date
  ttlMinutes: number
}

export async function createCustomerClaimDraft(
  db: Db,
  input: CreateCustomerClaimDraftInput,
): Promise<DraftDescriptor> {
  if (input.components.length === 0) {
    throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Selecione ao menos um item', 400)
  }
  assertTtlMinutes(input.ttlMinutes)
  const [candidate] = await db.select({ orderId: fulfillmentTasks.orderId })
    .from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).limit(1)
  if (!candidate || candidate.orderId !== input.orderId) {
    throw new IncidentError('INCIDENT_NOT_FOUND', 'Entrega não encontrada', 404)
  }
  return db.transaction(async (tx) => {
    await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.id, candidate.orderId)).for('update')
    const replay = await loadMatchingCustomerReplay(tx, input)
    if (replay) return replay
    const [task] = await tx.select().from(fulfillmentTasks)
      .where(eq(fulfillmentTasks.id, input.taskId)).for('update')
    if (
      !task
      || task.orderId !== input.orderId
      || task.customerId !== input.customerUserId
    ) {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Entrega não encontrada', 404)
    }
    if (task.status !== 'DELIVERED') {
      throw new IncidentError('INCIDENT_NOT_ALLOWED', 'A entrega ainda não foi recebida', 409)
    }
    if (!task.claimWindowUntil || input.now.getTime() > task.claimWindowUntil.getTime()) {
      throw new IncidentError('INCIDENT_WINDOW_CLOSED', 'Janela de reclamação encerrada', 409)
    }
    const ids = input.components.map((component) => component.fulfillmentTaskItemId)
    if (new Set(ids).size !== ids.length) {
      throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Item repetido no rascunho', 422)
    }
    const manifest = await tx.select({
      id: fulfillmentTaskItems.id,
      quantity: fulfillmentTaskItems.quantity,
    }).from(fulfillmentTaskItems).where(eq(fulfillmentTaskItems.taskId, task.id))
    const byId = new Map(manifest.map((row) => [row.id, row]))
    for (const component of input.components) {
      const line = byId.get(component.fulfillmentTaskItemId)
      if (
        !line
        || !Number.isSafeInteger(component.quantity)
        || component.quantity <= 0
        || component.quantity > line.quantity
      ) {
        throw new IncidentError('CLAIM_COMPONENT_INVALID', 'Componente inválido', 422)
      }
    }
    const expiry = expiresAt(input.now, input.ttlMinutes)
    const [draft] = await tx.insert(incidentDrafts).values({
      orderId: task.orderId,
      storeId: task.storeId,
      customerId: task.customerId,
      affectedTaskId: task.id,
      authorUserId: input.customerUserId,
      authorRole: 'CUSTOMER',
      kind: 'CUSTOMER_CLAIM',
      claimType: input.type,
      customerPreference: input.preference,
      requestKey: input.requestKey,
      expiresAt: expiry,
      createdAt: input.now,
      updatedAt: input.now,
    }).returning({ id: incidentDrafts.id })
    if (!draft) throw new Error('incident draft was not created')
    await tx.insert(incidentDraftClaimComponents).values(input.components.map((component) => ({
      draftId: draft.id,
      fulfillmentTaskItemId: component.fulfillmentTaskItemId,
      quantity: component.quantity,
      createdAt: input.now,
    })))
    return { id: draft.id, expiresAt: expiry.toISOString() }
  })
}

async function driverOwnsTaskCustody(
  tx: DbTransaction,
  taskId: string,
  driverUserId: string,
): Promise<boolean> {
  const [live] = await tx.select({
    assignmentDriverUserId: deliveryAssignments.driverUserId,
    sourceDriverUserId: rescueTransfers.sourceDriverUserId,
    rescueStatus: rescueTransfers.status,
  }).from(deliveryJobTasks)
    .leftJoin(
      deliveryAssignments,
      and(
        eq(deliveryAssignments.jobId, deliveryJobTasks.jobId),
        eq(deliveryAssignments.status, 'ACTIVE'),
      ),
    )
    .leftJoin(rescueTransfers, eq(rescueTransfers.successorJobId, deliveryJobTasks.jobId))
    .where(and(eq(deliveryJobTasks.taskId, taskId), isNull(deliveryJobTasks.endedAt)))
    .limit(1)
  if (!live) return false
  if (
    live.sourceDriverUserId
    && live.rescueStatus
    && ['OPEN', 'ASSIGNED', 'ARRIVED'].includes(live.rescueStatus)
  ) {
    return live.sourceDriverUserId === driverUserId
  }
  return live.assignmentDriverUserId === driverUserId
}

export type CreateDriverCargoDamageDraftInput = {
  taskId: string
  driverUserId: string
  damageCategory?: DamageCategory | null
  note?: string | null
  requestKey: string
  now: Date
  ttlMinutes: number
}

export async function createDriverCargoDamageDraft(
  db: Db,
  input: CreateDriverCargoDamageDraftInput,
): Promise<DraftDescriptor> {
  assertTtlMinutes(input.ttlMinutes)
  const [candidate] = await db.select({ orderId: fulfillmentTasks.orderId })
    .from(fulfillmentTasks).where(eq(fulfillmentTasks.id, input.taskId)).limit(1)
  if (!candidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Task não encontrada', 404)
  return db.transaction(async (tx) => {
    await tx.select({ id: orders.id }).from(orders)
      .where(eq(orders.id, candidate.orderId)).for('update')
    const [replay] = await tx.select().from(incidentDrafts).where(and(
      eq(incidentDrafts.authorUserId, input.driverUserId),
      eq(incidentDrafts.requestKey, input.requestKey),
    )).limit(1)
    if (replay) {
      if (
        replay.kind !== 'DRIVER_CARGO_DAMAGE'
        || replay.affectedTaskId !== input.taskId
        || replay.damageCategory !== (input.damageCategory ?? null)
        || replay.privateNote !== (input.note ?? null)
      ) {
        throw new IncidentError('REQUEST_KEY_CONFLICT', 'Chave já usada para outro rascunho', 409)
      }
      return { id: replay.id, expiresAt: replay.expiresAt.toISOString() }
    }
    const [task] = await tx.select().from(fulfillmentTasks)
      .where(eq(fulfillmentTasks.id, input.taskId)).for('update')
    if (!task || task.status !== 'ACTIVE' || !await driverOwnsTaskCustody(tx, task.id, input.driverUserId)) {
      throw new IncidentError('INCIDENT_NOT_FOUND', 'Task não encontrada', 404)
    }
    const expiry = expiresAt(input.now, input.ttlMinutes)
    const [draft] = await tx.insert(incidentDrafts).values({
      orderId: task.orderId,
      storeId: task.storeId,
      customerId: task.customerId,
      affectedTaskId: task.id,
      authorUserId: input.driverUserId,
      authorRole: 'DRIVER',
      kind: 'DRIVER_CARGO_DAMAGE',
      damageCategory: input.damageCategory ?? null,
      privateNote: input.note ?? null,
      requestKey: input.requestKey,
      expiresAt: expiry,
      createdAt: input.now,
      updatedAt: input.now,
    }).returning({ id: incidentDrafts.id })
    if (!draft) throw new Error('incident draft was not created')
    return { id: draft.id, expiresAt: expiry.toISOString() }
  })
}

function assertDraftAuthor(
  draft: typeof incidentDrafts.$inferSelect,
  actorUserId: string,
  actorRole: 'CUSTOMER' | 'DRIVER',
): void {
  if (draft.authorUserId !== actorUserId || draft.authorRole !== actorRole) {
    throw new IncidentError('INCIDENT_NOT_FOUND', 'Rascunho não encontrado', 404)
  }
}

/** Cheap gate called before request bytes are read or decoded. */
export async function authorizeIncidentDraftEvidenceUpload(
  db: Db,
  input: {
    draftId: string
    actorUserId: string
    actorRole: 'CUSTOMER' | 'DRIVER'
    slot: number
    now: Date
  },
): Promise<void> {
  if (!Number.isSafeInteger(input.slot) || input.slot < 1 || input.slot > 3) {
    throw new IncidentError('EVIDENCE_REQUIRED', 'Slot de evidência inválido', 400)
  }
  const [draft] = await db.select().from(incidentDrafts)
    .where(eq(incidentDrafts.id, input.draftId)).limit(1)
  if (!draft) throw new IncidentError('INCIDENT_NOT_FOUND', 'Rascunho não encontrado', 404)
  assertDraftAuthor(draft, input.actorUserId, input.actorRole)
  if (draft.status !== 'OPEN' || draft.expiresAt.getTime() <= input.now.getTime()) {
    throw new IncidentError('INCIDENT_WINDOW_CLOSED', 'Rascunho expirado ou enviado', 409)
  }
}

export async function attachIncidentDraftEvidence(
  db: Db,
  input: {
    draftId: string
    actorUserId: string
    actorRole: 'CUSTOMER' | 'DRIVER'
    slot: number
    objectKey: string
    contentType: string
    sizeBytes: number
    privateQuotaBytes: number
    now: Date
  },
): Promise<{ id: string; contentType: string; createdAt: string; replacedObjectKey: string | null }> {
  await authorizeIncidentDraftEvidenceUpload(db, input)
  return db.transaction(async (tx) => {
    const [candidate] = await tx.select({ storeId: incidentDrafts.storeId }).from(incidentDrafts)
      .where(eq(incidentDrafts.id, input.draftId)).limit(1)
    if (!candidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Rascunho não encontrado', 404)
    const [store] = await tx.select({ id: stores.id }).from(stores)
      .where(eq(stores.id, candidate.storeId)).for('update')
    if (!store) throw new IncidentError('INCIDENT_NOT_FOUND', 'Rascunho não encontrado', 404)
    const [draft] = await tx.select().from(incidentDrafts)
      .where(eq(incidentDrafts.id, input.draftId)).for('update')
    if (!draft) throw new IncidentError('INCIDENT_NOT_FOUND', 'Rascunho não encontrado', 404)
    assertDraftAuthor(draft, input.actorUserId, input.actorRole)
    if (draft.status !== 'OPEN' || draft.expiresAt.getTime() <= input.now.getTime()) {
      throw new IncidentError('INCIDENT_WINDOW_CLOSED', 'Rascunho expirado ou enviado', 409)
    }
    const [existing] = await tx.select().from(incidentEvidence).where(and(
      eq(incidentEvidence.draftId, draft.id),
      eq(incidentEvidence.slot, input.slot),
    )).for('update').limit(1)
    const [incidentUsage] = await tx.select({
      total: sql<string>`coalesce(sum(${incidentEvidence.sizeBytes}), 0)`,
    }).from(incidentEvidence).where(and(
      eq(incidentEvidence.storeId, draft.storeId),
      isNull(incidentEvidence.deletedAt),
    ))
    const [returnUsage] = await tx.select({
      total: sql<string>`coalesce(sum(${returnEvidence.sizeBytes}), 0)`,
    }).from(returnEvidence)
      .innerJoin(orders, eq(returnEvidence.orderId, orders.id))
      .where(and(
        eq(orders.storeId, draft.storeId),
        isNull(returnEvidence.deletedAt),
      ))
    const projected = Number(incidentUsage?.total ?? 0)
      + Number(returnUsage?.total ?? 0)
      - (existing?.sizeBytes ?? 0)
      + input.sizeBytes
    if (projected > input.privateQuotaBytes) throw quotaExceededError()

    if (existing) {
      if (existing.objectKey === input.objectKey) {
        if (
          existing.contentType !== input.contentType
          || existing.sizeBytes !== input.sizeBytes
          || existing.deletedAt !== null
        ) {
          throw new Error('incident evidence immutable object metadata mismatch')
        }
        return {
          id: existing.id,
          contentType: existing.contentType,
          createdAt: existing.createdAt.toISOString(),
          replacedObjectKey: null,
        }
      }
      const replacedObjectKey = existing.objectKey
      const [updated] = await tx.update(incidentEvidence).set({
        objectKey: input.objectKey,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        damageCategory: draft.damageCategory,
        createdAt: input.now,
        expiresAt: draft.expiresAt,
        deletedAt: null,
        deleteAttemptCount: 0,
        nextDeleteAttemptAt: null,
        deleteLeaseOwner: null,
        deleteLeasedUntil: null,
        lastDeleteFailure: null,
      }).where(eq(incidentEvidence.id, existing.id)).returning({
        id: incidentEvidence.id,
        contentType: incidentEvidence.contentType,
        createdAt: incidentEvidence.createdAt,
      })
      if (!updated) throw new Error('incident evidence was not replaced')
      return {
        id: updated.id,
        contentType: updated.contentType,
        createdAt: updated.createdAt.toISOString(),
        replacedObjectKey,
      }
    }
    const [created] = await tx.insert(incidentEvidence).values({
      draftId: draft.id,
      incidentId: null,
      orderId: draft.orderId,
      storeId: draft.storeId,
      authorUserId: input.actorUserId,
      authorRole: input.actorRole,
      slot: input.slot,
      damageCategory: draft.damageCategory,
      objectKey: input.objectKey,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      expiresAt: draft.expiresAt,
      createdAt: input.now,
    }).returning({
      id: incidentEvidence.id,
      contentType: incidentEvidence.contentType,
      createdAt: incidentEvidence.createdAt,
    })
    if (!created) throw new Error('incident evidence was not created')
    return {
      id: created.id,
      contentType: created.contentType,
      createdAt: created.createdAt.toISOString(),
      replacedObjectKey: null,
    }
  })
}

export async function submitIncidentDraft(
  db: Db,
  input: {
    draftId: string
    actorUserId: string
    actorRole: 'CUSTOMER' | 'DRIVER'
    requestKey: string
    now: Date
    storeResponseMinutes?: number
  },
): Promise<{ incidentId: string; replayed: boolean }> {
  const [candidate] = await db.select({
    orderId: incidentDrafts.orderId,
    taskId: incidentDrafts.affectedTaskId,
  })
    .from(incidentDrafts).where(eq(incidentDrafts.id, input.draftId)).limit(1)
  if (!candidate) throw new IncidentError('INCIDENT_NOT_FOUND', 'Rascunho não encontrado', 404)
  const result = await db.transaction(async (tx) => {
    // A cargo report can belong to a multi-order rescue. Lock the complete core
    // generation before the draft/evidence/incident rows to preserve the global order.
    const generation = await lockTaskGeneration(tx, candidate.taskId)
    if (generation.task.orderId !== candidate.orderId) {
      throw new IncidentError('INCIDENT_STATE_CHANGED', 'Rascunho mudou durante o envio', 409)
    }
    const [draft] = await tx.select().from(incidentDrafts)
      .where(eq(incidentDrafts.id, input.draftId)).for('update')
    if (!draft) throw new IncidentError('INCIDENT_NOT_FOUND', 'Rascunho não encontrado', 404)
    assertDraftAuthor(draft, input.actorUserId, input.actorRole)
    if (draft.status === 'SUBMITTED' && draft.submittedIncidentId) {
      return { kind: 'submitted' as const, incidentId: draft.submittedIncidentId, replayed: true }
    }
    if (draft.status !== 'OPEN' || draft.expiresAt.getTime() <= input.now.getTime()) {
      if (draft.status === 'OPEN') {
        await tx.update(incidentDrafts).set({ status: 'EXPIRED', updatedAt: input.now })
          .where(eq(incidentDrafts.id, draft.id))
      }
      return { kind: 'expired' as const }
    }
    const [evidenceCount] = await tx.select({ total: count() }).from(incidentEvidence)
      .where(and(
        eq(incidentEvidence.draftId, draft.id),
        isNull(incidentEvidence.deletedAt),
      ))
    const total = evidenceCount?.total ?? 0
    if (total > INCIDENT_EVIDENCE_SLOT_LIMIT) {
      throw new IncidentError('EVIDENCE_REQUIRED', 'Quantidade de evidências inválida', 409)
    }
    if (draft.kind === 'DRIVER_CARGO_DAMAGE' && total < 1) {
      throw new IncidentError('EVIDENCE_REQUIRED', 'Avaria exige ao menos uma foto', 409)
    }

    let incidentId: string
    if (draft.kind === 'CUSTOMER_CLAIM') {
      const components = await tx.select({
        fulfillmentTaskItemId: incidentDraftClaimComponents.fulfillmentTaskItemId,
        quantity: incidentDraftClaimComponents.quantity,
      }).from(incidentDraftClaimComponents)
        .where(eq(incidentDraftClaimComponents.draftId, draft.id))
      if (!draft.claimType || !draft.customerPreference) {
        throw new IncidentError('INCIDENT_STATE_CHANGED', 'Rascunho incompleto', 409)
      }
      const opened = await openTaskItemClaimInTransaction(tx, {
        taskId: draft.affectedTaskId,
        customerUserId: draft.customerId,
        type: draft.claimType as ItemClaimType,
        preference: draft.customerPreference,
        components,
        requestKey: input.requestKey,
        now: input.now,
        storeResponseMinutes: input.storeResponseMinutes,
      })
      incidentId = opened.incidentId
    } else {
      const opened = await reportTaskCargoDamageInTransaction(tx, {
        taskId: draft.affectedTaskId,
        driverUserId: draft.authorUserId,
        damageCategory: draft.damageCategory,
        note: draft.privateNote,
        requestKey: input.requestKey,
        now: input.now,
        storeResponseMinutes: input.storeResponseMinutes,
      })
      incidentId = opened.incidentId
    }
    await tx.update(incidentEvidence).set({
      incidentId,
      expiresAt: null,
    }).where(and(
      eq(incidentEvidence.draftId, draft.id),
      isNull(incidentEvidence.deletedAt),
    ))
    const [submitted] = await tx.update(incidentDrafts).set({
      status: 'SUBMITTED',
      submittedIncidentId: incidentId,
      submittedAt: input.now,
      updatedAt: input.now,
    }).where(and(
      eq(incidentDrafts.id, draft.id),
      eq(incidentDrafts.status, 'OPEN'),
    )).returning({ id: incidentDrafts.id })
    if (!submitted) throw new IncidentError('INCIDENT_STATE_CHANGED', 'Rascunho mudou durante o envio', 409)
    return { kind: 'submitted' as const, incidentId, replayed: false }
  })
  if (result.kind === 'expired') {
    throw new IncidentError('INCIDENT_WINDOW_CLOSED', 'Rascunho expirado', 409)
  }
  return { incidentId: result.incidentId, replayed: result.replayed }
}

export type IncidentDraftActorRole = Extract<IncidentOriginRole, 'CUSTOMER' | 'DRIVER'>
