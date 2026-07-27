import {
  check, doublePrecision, integer, pgEnum, pgTable, real, text, timestamp, uniqueIndex, uuid, index,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'
import { CANCELLATION_CODES, DRIVER_ASSIGNMENT_MODES, DRIVER_REQUEST_TARGETS, ORDER_STATUSES, RETURN_COMPENSATION_MODES, RETURN_REASONS } from '@delivery/shared/constants'
import { stores } from './stores'
import { users } from './users'
import { products } from './catalog'
import { pickupConfirmationMode } from './handoff-enums'

export const orderStatus = pgEnum('order_status', ORDER_STATUSES)
export const fulfillmentType = pgEnum('fulfillment_type', ['DELIVERY', 'PICKUP'])
export const paymentMethod = pgEnum('payment_method', ['CASH', 'CARD_MACHINE', 'PIX_ONLINE', 'CARD_ONLINE'])
export const driverRequestTarget = pgEnum('driver_request_target', DRIVER_REQUEST_TARGETS)
export const cancellationCode = pgEnum('cancellation_code', CANCELLATION_CODES)
export const driverAssignmentMode = pgEnum('driver_assignment_mode', DRIVER_ASSIGNMENT_MODES)
export const returnReason = pgEnum('return_reason', RETURN_REASONS)
export const returnCompensationMode = pgEnum('return_compensation_mode', RETURN_COMPENSATION_MODES)

export const customerAddresses = pgTable('customer_addresses', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  label: text('label'),
  addressText: text('address_text').notNull(),
  reference: text('reference'),
  lat: doublePrecision('lat').notNull(),
  lng: doublePrecision('lng').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})

export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'restrict' }),
    customerId: uuid('customer_id').notNull().references(() => users.id, { onDelete: 'restrict' }),
    status: orderStatus('status').notNull().default('PENDING'),
    storeAcceptanceDeadlineAt: timestamp('store_acceptance_deadline_at', { withTimezone: true }),
    storeAcceptedAt: timestamp('store_accepted_at', { withTimezone: true }),
    lateCancellationEligibleAt: timestamp('late_cancellation_eligible_at', { withTimezone: true }),
    fulfillment: fulfillmentType('fulfillment').notNull(),
    paymentMethod: paymentMethod('payment_method').notNull(),
    /** "troco para" — só CASH */
    changeForCents: integer('change_for_cents'),
    subtotalCents: integer('subtotal_cents').notNull(),
    /** null = retirada */
    deliveryFeeCents: integer('delivery_fee_cents'),
    totalCents: integer('total_cents').notNull(),
    note: text('note'),
    /** snapshot do endereço no momento do pedido (null = retirada) */
    addressText: text('address_text'),
    addressReference: text('address_reference'),
    addressLat: doublePrecision('address_lat'),
    addressLng: doublePrecision('address_lng'),
    distanceKm: real('distance_km'),
    /** CPF/CNPJ na nota (opcional, só dígitos) — exibido pra loja emitir NFC-e */
    taxId: text('tax_id'),
    cancelReason: text('cancel_reason'),
    cancelRequestedAt: timestamp('cancel_requested_at', { withTimezone: true }),
    cancelRequestNote: text('cancel_request_note'),
    cancellationCode: cancellationCode('cancellation_code'),
    cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
    /** Plano 6 */
    driverId: uuid('driver_id'),
    /** Plano ③: pacote de entregas (null = pedido avulso). */
    batchId: uuid('batch_id'),
    /** Turno do entregador próprio; null para freelance/entrega da loja. */
    shiftId: uuid('shift_id'),
    /** Snapshot imutável do modo e do valor de aceite. */
    driverAssignmentMode: driverAssignmentMode('driver_assignment_mode'),
    driverAssignmentPayCents: integer('driver_assignment_pay_cents'),
    /** loja solicitou entregador (broadcast ativo enquanto driverId null) */
    driverRequestedAt: timestamp('driver_requested_at', { withTimezone: true }),
    /** Separa de forma segura o pool geral do broadcast aos próprios. */
    driverRequestTarget: driverRequestTarget('driver_request_target'),
    /** Alvo individual quando driverRequestTarget = SPECIFIC. */
    requestedDriverId: uuid('requested_driver_id'),
    /** O alvo individual recusou; a loja precisa redirecionar explicitamente. */
    driverRequestRefusedAt: timestamp('driver_request_refused_at', { withTimezone: true }),
    driverAssignedAt: timestamp('driver_assigned_at', { withTimezone: true }),
    /** Chegada pré-coleta informada pelo entregador (GPS fica no evento). */
    driverArrivedAt: timestamp('driver_arrived_at', { withTimezone: true }),
    /** Devolução obrigatória após falha de entrega. */
    returnPendingAt: timestamp('return_pending_at', { withTimezone: true }),
    returnReason: returnReason('return_reason'),
    returnCompensationMode: returnCompensationMode('return_compensation_mode'),
    returnBasePayCents: integer('return_base_pay_cents'),
    returnBonusPercent: integer('return_bonus_percent'),
    returnBonusCents: integer('return_bonus_cents'),
    returnTotalPayCents: integer('return_total_pay_cents'),
    returnedAt: timestamp('returned_at', { withTimezone: true }),
    returnConfirmedBy: uuid('return_confirmed_by'),
    /** Declaração/evidência do entregador; pagamento continua dependendo da confirmação. */
    driverReturnedAt: timestamp('driver_returned_at', { withTimezone: true }),
    /** DELIVERY_FAILED: motivo (enum em shared) */
    failReason: text('fail_reason'),
    // ORDER-HANDOFF-02: pickup proof snapshot, frozen at driver assignment. Store/global
    // preference changes never rewrite these; release/reassignment obtains a new generation.
    pickupConfirmationModeSnapshot: pickupConfirmationMode('pickup_confirmation_mode_snapshot'),
    pickupAssignmentGeneration: uuid('pickup_assignment_generation'),
    // FLOW-COMMS-01: non-null exactly while a non-terminal current assignment uses Driver
    // communication. Set/cleared atomically with driverId in the assignment/release paths.
    // Distinct from pickupAssignmentGeneration, which may rotate for proof reasons unrelated to chat.
    communicationDriverGeneration: uuid('communication_driver_generation'),
    // ORDER-HANDOFF-02: set once when the first wrong receipt attempt unlocks Customer
    // self-confirmation; reason is a code-free marker (e.g. WRONG_CODE).
    customerHandoffConfirmAvailableAt: timestamp('customer_handoff_confirm_available_at', { withTimezone: true }),
    customerHandoffConfirmReason: text('customer_handoff_confirm_reason'),
    // OPS-EXCEPTIONS-01: post-delivery item-claim window, snapshotted when the order
    // reaches DELIVERED (effective Store-or-default value + absolute deadline).
    postDeliveryClaimDeadlineAt: timestamp('post_delivery_claim_deadline_at', { withTimezone: true }),
    postDeliveryClaimWindowMinutes: integer('post_delivery_claim_window_minutes'),
    // OPS-EXCEPTIONS-01: minimal recovery references. Non-null while an incident recovery
    // run holds/reroutes this order, so original dispatch/handoff cannot race it. Soft ref
    // (no FK) to avoid a schema import cycle with incident_fulfillment_runs.
    activeRecoveryRunId: uuid('active_recovery_run_id'),
    recoveryCustodyGeneration: uuid('recovery_custody_generation'),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('orders_idempotency_unique').on(t.customerId, t.idempotencyKey),
    index('orders_store_status_idx').on(t.storeId, t.status),
    index('orders_store_status_created_id_idx')
      .on(t.storeId, t.status, t.createdAt.desc(), t.id.desc()),
    index('orders_driver_status_created_idx')
      .on(t.driverId, t.status, t.createdAt.desc())
      .where(sql`${t.driverId} is not null`),
    index('orders_general_offer_created_idx')
      .on(t.createdAt.desc())
      .where(sql`${t.driverRequestedAt} is not null
        and ${t.driverRequestTarget} = 'GENERAL'
        and ${t.driverId} is null
        and ${t.batchId} is null
        and ${t.fulfillment} = 'DELIVERY'
        and ${t.status} in ('ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER')`),
    index('orders_customer_idx').on(t.customerId, t.createdAt),
    index('orders_customer_created_id_idx').on(t.customerId, t.createdAt.desc(), t.id.desc()),
    index('orders_batch_idx').on(t.batchId),
    index('orders_shift_idx').on(t.shiftId),
    index('orders_acceptance_deadline_idx').on(t.status, t.storeAcceptanceDeadlineAt),
    index('orders_late_cancel_idx').on(t.status, t.lateCancellationEligibleAt),
    check(
      'orders_pickup_snapshot_coherent',
      sql`(${t.pickupConfirmationModeSnapshot} is null) = (${t.pickupAssignmentGeneration} is null)`,
    ),
  ],
)

export const orderItems = pgTable('order_items', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  /** referência solta — produto pode ser apagado depois */
  productId: uuid('product_id').references(() => products.id, { onDelete: 'set null' }),
  nameSnapshot: text('name_snapshot').notNull(),
  quantity: integer('quantity').notNull(),
  unitPriceCents: integer('unit_price_cents').notNull(),
  totalCents: integer('total_cents').notNull(),
  note: text('note'),
  sortIndex: integer('sort_index').notNull().default(0),
})

export const orderItemOptions = pgTable('order_item_options', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderItemId: uuid('order_item_id').notNull().references(() => orderItems.id, { onDelete: 'cascade' }),
  /** ex: "Tamanho: G" | "Sabor: Calabresa" | "Extra: Borda" */
  label: text('label').notNull(),
  priceCents: integer('price_cents'),
})

export const orderEvents = pgTable('order_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull().references(() => orders.id, { onDelete: 'cascade' }),
  status: orderStatus('status').notNull(),
  /** CUSTOMER | STORE | SYSTEM */
  actorRole: text('actor_role').notNull(),
  actorId: uuid('actor_id'),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
})
