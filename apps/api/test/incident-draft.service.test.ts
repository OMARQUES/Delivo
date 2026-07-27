import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import {
  deliveryAssignmentTasks,
  deliveryAssignments,
  deliveryJobTasks,
  deliveryJobs,
  fulfillmentIncidents,
  fulfillmentTaskItems,
  fulfillmentTasks,
  incidentDrafts,
  incidentEvidence,
  orderItems,
  orders,
  returnObligations,
  workflowDeadlines,
} from '../src/db/schema'
import {
  attachIncidentDraftEvidence,
  createCustomerClaimDraft,
  createDriverCargoDamageDraft,
  submitIncidentDraft,
} from '../src/services/incident-draft.service'
import { runWorkflowDeadlines } from '../src/services/workflow-deadline-runner.service'
import { timeoutIncidentStoreResponse } from '../src/services/fulfillment-incident.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setup() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja',
    slug: `loja-${crypto.randomUUID().slice(0, 8)}`,
    category: 'RESTAURANTE',
    phone: '11999999999',
    city: 'São Paulo',
    addressText: 'Rua 1',
    lat: -23.5,
    lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({
    name: 'Cliente',
    email: `c-${crypto.randomUUID()}@t.local`,
    role: 'CUSTOMER',
  })
  const driver = await createVerifiedTestUser({
    name: 'Driver',
    email: `d-${crypto.randomUUID()}@t.local`,
    role: 'DRIVER',
  })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id,
    customerId: customer.id,
    fulfillment: 'DELIVERY',
    paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000,
    deliveryFeeCents: 500,
    totalCents: 2500,
    status: 'DELIVERED',
    idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [item] = await testDb.insert(orderItems).values({
    orderId: order!.id,
    nameSnapshot: 'Pedido',
    quantity: 1,
    unitPriceCents: 2000,
    totalCents: 2000,
  }).returning()
  const [deliveredTask] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id,
    storeId: store.id,
    customerId: customer.id,
    fulfillment: 'DELIVERY',
    origin: 'ORIGINAL',
    status: 'DELIVERED',
    closedAt: new Date(),
    claimWindowUntil: new Date(Date.now() + 60_000),
  }).returning()
  const [deliveredLine] = await testDb.insert(fulfillmentTaskItems).values({
    taskId: deliveredTask!.id,
    orderItemId: item!.id,
    quantity: 1,
    nameSnapshot: 'Pedido',
    unitValueCents: 2000,
  }).returning()
  return { store, customer, driver, order: order!, item: item!, deliveredTask: deliveredTask!, deliveredLine: deliveredLine! }
}

describe('customer incident draft', () => {
  it('has no operational effect until submit and permits a claim with zero photos', async () => {
    const f = await setup()
    const draft = await createCustomerClaimDraft(testDb, {
      orderId: f.order.id,
      taskId: f.deliveredTask.id,
      customerUserId: f.customer.id,
      type: 'ITEM_WRONG',
      preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: f.deliveredLine.id, quantity: 1 }],
      requestKey: crypto.randomUUID(),
      now: new Date(),
      ttlMinutes: 30,
    })
    expect(await testDb.select().from(fulfillmentIncidents)).toHaveLength(0)
    const [unchanged] = await testDb.select().from(fulfillmentTasks)
      .where(eq(fulfillmentTasks.id, f.deliveredTask.id))
    expect(unchanged!.status).toBe('DELIVERED')

    const submitted = await submitIncidentDraft(testDb, {
      draftId: draft.id,
      actorUserId: f.customer.id,
      actorRole: 'CUSTOMER',
      requestKey: crypto.randomUUID(),
      now: new Date(),
      storeResponseMinutes: 10,
    })
    expect(submitted.incidentId).toBeTruthy()
    const [row] = await testDb.select().from(incidentDrafts).where(eq(incidentDrafts.id, draft.id))
    expect(row).toMatchObject({ status: 'SUBMITTED', submittedIncidentId: submitted.incidentId })
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, submitted.incidentId))
    expect(incident).toMatchObject({ state: 'AWAITING_STORE', holdsStoreProceeds: true })
    expect(incident!.currentDeadlineId).toBeTruthy()
  })

  it('does not consume the one-open-incident slot and expires fail closed', async () => {
    const f = await setup()
    const first = await createCustomerClaimDraft(testDb, {
      orderId: f.order.id,
      taskId: f.deliveredTask.id,
      customerUserId: f.customer.id,
      type: 'ITEM_WRONG',
      preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: f.deliveredLine.id, quantity: 1 }],
      requestKey: crypto.randomUUID(),
      now: new Date(0),
      ttlMinutes: 5,
    })
    await createCustomerClaimDraft(testDb, {
      orderId: f.order.id,
      taskId: f.deliveredTask.id,
      customerUserId: f.customer.id,
      type: 'ITEM_DAMAGED',
      preference: 'REDELIVERY',
      components: [{ fulfillmentTaskItemId: f.deliveredLine.id, quantity: 1 }],
      requestKey: crypto.randomUUID(),
      now: new Date(),
      ttlMinutes: 30,
    })
    expect(await testDb.select().from(incidentDrafts)).toHaveLength(2)
    expect(await testDb.select().from(fulfillmentIncidents)).toHaveLength(0)
    await expect(submitIncidentDraft(testDb, {
      draftId: first.id,
      actorUserId: f.customer.id,
      actorRole: 'CUSTOMER',
      requestKey: crypto.randomUUID(),
      now: new Date(10 * 60_000),
    })).rejects.toMatchObject({ code: 'INCIDENT_WINDOW_CLOSED' })
  })

  it('rejects a non-canonical object key at the database boundary', async () => {
    const f = await setup()
    const draft = await createCustomerClaimDraft(testDb, {
      orderId: f.order.id,
      taskId: f.deliveredTask.id,
      customerUserId: f.customer.id,
      type: 'ITEM_DAMAGED',
      preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: f.deliveredLine.id, quantity: 1 }],
      requestKey: crypto.randomUUID(),
      now: new Date(),
      ttlMinutes: 30,
    })
    await expect(attachIncidentDraftEvidence(testDb, {
      draftId: draft.id,
      actorUserId: f.customer.id,
      actorRole: 'CUSTOMER',
      slot: 1,
      objectKey: 'untrusted/name.webp',
      contentType: 'image/webp',
      sizeBytes: 1000,
      privateQuotaBytes: 5_000_000,
      now: new Date(),
    })).rejects.toBeTruthy()
  })

  it('moves a silent Store decision to ADMIN through an owned deadline lease', async () => {
    const f = await setup()
    const now = new Date()
    const draft = await createCustomerClaimDraft(testDb, {
      orderId: f.order.id,
      taskId: f.deliveredTask.id,
      customerUserId: f.customer.id,
      type: 'ITEM_WRONG',
      preference: 'REFUND',
      components: [{ fulfillmentTaskItemId: f.deliveredLine.id, quantity: 1 }],
      requestKey: crypto.randomUUID(),
      now,
      ttlMinutes: 30,
    })
    const submitted = await submitIncidentDraft(testDb, {
      draftId: draft.id,
      actorUserId: f.customer.id,
      actorRole: 'CUSTOMER',
      requestKey: crypto.randomUUID(),
      now,
      storeResponseMinutes: 5,
    })
    const [deadline] = await testDb.select().from(workflowDeadlines)
    await expect(timeoutIncidentStoreResponse(testDb, {
      incidentId: submitted.incidentId,
      actor: {
        kind: 'SYSTEM_DEADLINE',
        deadlineId: deadline!.id,
        leaseOwner: 'forged',
      },
      now: new Date(now.getTime() + 5 * 60_000),
    })).rejects.toThrow('workflow deadline lease lost')

    const summary = await runWorkflowDeadlines(
      testDb,
      new Date(now.getTime() + 5 * 60_000),
      { leaseOwner: 'deadline-worker' },
    )
    expect(summary).toMatchObject({ claimed: 1, completed: 1 })
    const [incident] = await testDb.select().from(fulfillmentIncidents)
      .where(eq(fulfillmentIncidents.id, submitted.incidentId))
    expect(incident).toMatchObject({
      state: 'AWAITING_ADMIN',
      closedAt: null,
      outcome: null,
      currentDeadlineId: null,
      holdsStoreProceeds: true,
    })
  })
})

describe('driver cargo-damage draft', () => {
  it('requires evidence and applies incident plus return atomically only at submit', async () => {
    const f = await setup()
    const [task] = await testDb.insert(fulfillmentTasks).values({
      orderId: f.order.id,
      storeId: f.store.id,
      customerId: f.customer.id,
      fulfillment: 'DELIVERY',
      origin: 'ORIGINAL',
      status: 'ACTIVE',
    }).returning()
    await testDb.insert(fulfillmentTaskItems).values({
      taskId: task!.id,
      orderItemId: f.item.id,
      quantity: 1,
      nameSnapshot: 'Pedido',
      unitValueCents: 2000,
    })
    const [job] = await testDb.insert(deliveryJobs).values({
      storeId: f.store.id,
      status: 'IN_ROUTE',
    }).returning()
    await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id,
      driverUserId: f.driver.id,
      status: 'ACTIVE',
      assignmentMode: 'GENERAL_POOL',
      pickupConfirmationModeSnapshot: 'NONE',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({
      assignmentId: assignment!.id,
      taskId: task!.id,
      payCents: 500,
    })
    const draft = await createDriverCargoDamageDraft(testDb, {
      taskId: task!.id,
      driverUserId: f.driver.id,
      damageCategory: 'SPILLED',
      requestKey: crypto.randomUUID(),
      now: new Date(),
      ttlMinutes: 30,
    })
    await expect(submitIncidentDraft(testDb, {
      draftId: draft.id,
      actorUserId: f.driver.id,
      actorRole: 'DRIVER',
      requestKey: crypto.randomUUID(),
      now: new Date(),
    })).rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' })
    expect(await testDb.select().from(fulfillmentIncidents)).toHaveLength(0)

    const evidence = await attachIncidentDraftEvidence(testDb, {
      draftId: draft.id,
      actorUserId: f.driver.id,
      actorRole: 'DRIVER',
      slot: 1,
      objectKey: `incident-evidence/v1/${crypto.randomUUID()}.webp`,
      contentType: 'image/webp',
      sizeBytes: 1000,
      privateQuotaBytes: 5_000_000,
      now: new Date(),
    })
    const submitted = await submitIncidentDraft(testDb, {
      draftId: draft.id,
      actorUserId: f.driver.id,
      actorRole: 'DRIVER',
      requestKey: crypto.randomUUID(),
      now: new Date(),
    })
    const [linked] = await testDb.select().from(incidentEvidence)
      .where(eq(incidentEvidence.id, evidence.id))
    expect(linked!.incidentId).toBe(submitted.incidentId)
    const [returnRow] = await testDb.select().from(returnObligations)
      .where(eq(returnObligations.taskId, task!.id))
    expect(returnRow).toMatchObject({ status: 'OPEN', reason: 'CARGO_DAMAGED' })
  })
})
