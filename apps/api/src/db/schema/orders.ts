import {
  doublePrecision, integer, pgEnum, pgTable, real, text, timestamp, uniqueIndex, uuid, index,
} from 'drizzle-orm/pg-core'
import { CANCELLATION_CODES, ORDER_STATUSES } from '@delivery/shared/constants'
import { stores } from './stores'
import { users } from './users'
import { products } from './catalog'

export const orderStatus = pgEnum('order_status', ORDER_STATUSES)
export const fulfillmentType = pgEnum('fulfillment_type', ['DELIVERY', 'PICKUP'])
export const paymentMethod = pgEnum('payment_method', ['CASH', 'CARD_MACHINE', 'PIX_ONLINE', 'CARD_ONLINE'])
export const cancellationCode = pgEnum('cancellation_code', CANCELLATION_CODES)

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
    // OPS-EXCEPTIONS-01: post-delivery item-claim window, snapshotted when the order
    // reaches DELIVERED (effective Store-or-default value + absolute deadline).
    postDeliveryClaimDeadlineAt: timestamp('post_delivery_claim_deadline_at', { withTimezone: true }),
    postDeliveryClaimWindowMinutes: integer('post_delivery_claim_window_minutes'),
    idempotencyKey: text('idempotency_key').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('orders_idempotency_unique').on(t.customerId, t.idempotencyKey),
    index('orders_store_status_idx').on(t.storeId, t.status),
    index('orders_store_status_created_id_idx')
      .on(t.storeId, t.status, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    index('orders_customer_idx').on(t.customerId, t.createdAt),
    index('orders_customer_created_id_idx')
      .on(t.customerId, t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    index('orders_acceptance_deadline_idx').on(t.status, t.storeAcceptanceDeadlineAt),
    index('orders_late_cancel_idx').on(t.status, t.lateCancellationEligibleAt),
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
