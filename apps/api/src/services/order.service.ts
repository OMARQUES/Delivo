import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import type { CheckoutInput } from '@delivery/shared/schemas'
import {
  calcDeliveryFee,
  calcItemPrice,
  haversineKm,
  isOpenNow,
  type MenuProduct,
  type Selection,
} from '@delivery/shared/constants'
import type { Db } from '../db/client'
import {
  deliveryAssignments,
  deliveryJobTasks,
  fulfillmentTasks,
  orderEvents,
  orderItemOptions,
  orderItems,
  orders,
  paymentOperations,
  stores,
  users,
} from '../db/schema'
import { type PaymentProvider } from '../payments/provider'
import { getAddress } from './address.service'
import { getMenuProductsByIds } from './catalog.service'
import { getPendingAmendment } from './amendment.service'
import { getOrderPayment } from './payment.service'
import { resolveCustomerOrderHandoff } from './customer-handoff.service'
import { createOnlinePayment, createPaymentAttempt, CheckoutError } from '../payments/checkout.service'
import { ONLINE_PAYMENT_EXPIRATION_MS } from '../payments/constants'
import { getPlatformSettings } from './platform-settings.service'
import { resolveCustomerCancellationPolicy } from './order-cancellation-policy'
import { addEvent } from './order-events'
import { createOriginalFulfillmentTask } from './fulfillment-task.service'
import { getOrderProgress } from './order-progress.service'
import { ensureCustomerStoreConversation, unreadCountsByOrder } from './order-communication.service'
import { listReturnEvidenceDescriptors } from './return.service'
import { enqueueStoreOrderAvailable } from '../push/enqueue.service'
import {
  boundedPageLimit,
  decodeCompositeTimestampCursor,
  encodeCompositeTimestampCursor,
} from './keyset-pagination'

export class OrderError extends Error {
  constructor(
    message: string,
    public status: 400 | 403 | 404 | 409 | 503 = 400,
  ) {
    super(message)
  }
}

function isUniqueViolation(e: unknown): boolean {
  const code = (e as { code?: string })?.code
  const causeCode = (e as { cause?: { code?: string } })?.cause?.code
  return code === '23505' || causeCode === '23505'
}

type QuotedItem = {
  productId: string
  name: string
  quantity: number
  unitPriceCents: number
  totalCents: number
  note: string | null
  optionLabels: { label: string; priceCents: number | null }[]
}

export type Quote = {
  storeId: string
  items: QuotedItem[]
  subtotalCents: number
  deliveryFeeCents: number | null
  totalCents: number
  distanceKm: number | null
  address: { text: string; reference: string | null; lat: number; lng: number } | null
  problems: string[]
}

function optionLabelsFor(product: MenuProduct, selections: Selection[]) {
  const labels: { label: string; priceCents: number | null }[] = []
  for (const sel of selections) {
    const group = product.groups.find((g) => g.id === sel.groupId)
    if (!group) continue
    for (const oid of sel.optionIds) {
      const opt = group.options.find((o) => o.id === oid)
      if (opt) labels.push({ label: `${group.name}: ${opt.name}`, priceCents: opt.priceCents })
    }
  }
  return labels
}

export async function quoteOrder(db: Db, customerId: string, input: CheckoutInput): Promise<Quote> {
  const problems: string[] = []
  const [store] = await db
    .select()
    .from(stores)
    .where(sql`lower(${stores.slug}) = ${input.storeSlug.toLowerCase()} and ${stores.securityStatus} = 'ACTIVE'`)
    .limit(1)
  if (!store) throw new OrderError('Loja não encontrada', 404)
  if (store.isPaused || !isOpenNow(store.openingHours)) problems.push('Loja fechada/pausada no momento')

  const productIds = [...new Set(input.items.map((i) => i.productId))]
  const menuProducts = await getMenuProductsByIds(db, store.id, productIds)
  const byId = new Map(menuProducts.map((p) => [p.id, p]))

  const items: QuotedItem[] = []
  let subtotalCents = 0
  for (const item of input.items) {
    const product = byId.get(item.productId)
    if (!product) {
      problems.push('Produto não encontrado no cardápio')
      continue
    }
    const menuProduct = product as MenuProduct
    const priced = calcItemPrice(menuProduct, item.selections)
    if (!priced.ok) {
      problems.push(`${product.name}: ${priced.error}`)
      continue
    }
    const totalCents = priced.totalCents * item.quantity
    subtotalCents += totalCents
    items.push({
      productId: product.id,
      name: product.name,
      quantity: item.quantity,
      unitPriceCents: priced.totalCents,
      totalCents,
      note: item.note ?? null,
      optionLabels: optionLabelsFor(menuProduct, item.selections),
    })
  }

  if (store.minOrderCents != null && subtotalCents < store.minOrderCents) {
    const min = (store.minOrderCents / 100).toFixed(2).replace('.', ',')
    problems.push(`Pedido mínimo não atingido (mínimo R$ ${min})`)
  }

  let deliveryFeeCents: number | null = null
  let distanceKm: number | null = null
  let address: Quote['address'] = null
  if (input.fulfillment === 'DELIVERY') {
    const addr = input.addressId ? await getAddress(db, customerId, input.addressId) : null
    if (!addr) {
      problems.push('Endereço não encontrado')
    } else {
      address = { text: addr.addressText, reference: addr.reference, lat: addr.lat, lng: addr.lng }
      distanceKm = haversineKm({ lat: store.lat, lng: store.lng }, { lat: addr.lat, lng: addr.lng })
      deliveryFeeCents = calcDeliveryFee(store, distanceKm)
      if (deliveryFeeCents == null) {
        const configured = store.deliveryFeeMode === 'FIXED'
          ? store.deliveryFixedFeeCents != null
          : store.deliveryPerKmCents != null
        problems.push(configured
          ? 'Endereço fora do raio de entrega — só retirada'
          : 'A loja ainda não configurou a taxa de entrega — escolha retirada ou fale com a loja')
      }
    }
  }

  const totalCents = subtotalCents + (deliveryFeeCents ?? 0)
  return { storeId: store.id, items, subtotalCents, deliveryFeeCents, totalCents, distanceKm, address, problems }
}

async function findByIdempotency(db: Db, customerId: string, key: string) {
  const [row] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.customerId, customerId), eq(orders.idempotencyKey, key)))
    .limit(1)
  return row ?? null
}

export type CreateOrderResult = {
  order: typeof orders.$inferSelect
  /** presente só em PIX_ONLINE — dados pra tela de pagamento */
  payment: { qrCode: string; qrCodeBase64: string | null; expiresAt: string } | null
}

async function resultFromExisting(db: Db, order: typeof orders.$inferSelect): Promise<CreateOrderResult> {
  const payment = await getOrderPayment(db, order.id)
  if (!payment) return { order, payment: null }
  if (payment.status === 'REJECTED' || payment.status === 'CANCELLED' || payment.status === 'EXPIRED') {
    throw new CheckoutError('PAYMENT_REJECTED', 402)
  }
  if (payment.reconciliationState === 'REVIEW_REQUIRED') {
    throw new CheckoutError('PAYMENT_REVIEW_REQUIRED', 503)
  }
  if (payment.status === 'PENDING' && payment.providerOrderId === null) {
    throw new CheckoutError('PAYMENT_UNCERTAIN', 503)
  }
  if (payment.method === 'PIX' && payment.qrCode) {
    return {
      order,
      payment: {
        qrCode: payment.qrCode,
        qrCodeBase64: payment.qrCodeBase64,
        expiresAt: (payment.expiresAt ?? new Date()).toISOString(),
      },
    }
  }
  return { order, payment: null }
}

export async function createOrder(
  db: Db,
  customerId: string,
  input: CheckoutInput,
  paymentCtx?: { provider: PaymentProvider | null; payerEmail: string; applicationId: string; accountId: string; liveMode: boolean },
): Promise<CreateOrderResult> {
  const isOnline = input.paymentMethod === 'PIX_ONLINE' || input.paymentMethod === 'CARD_ONLINE'
  if (isOnline && !paymentCtx?.provider) {
    throw new OrderError('Pagamento online indisponível no momento — use dinheiro ou maquininha', 503)
  }

  const existing = await findByIdempotency(db, customerId, input.idempotencyKey)
  if (existing) return resultFromExisting(db, existing)

  const quote = await quoteOrder(db, customerId, input)
  if (quote.problems.length > 0) throw new OrderError(quote.problems.join('; '), 409)
  if (quote.items.length === 0) throw new OrderError('Nenhum item válido', 400)

  let order: typeof orders.$inferSelect
  let paymentAttempt: Awaited<ReturnType<typeof createPaymentAttempt>> | null = null
  try {
    order = await db.transaction(async (tx) => {
      const initialStatus = isOnline ? 'AWAITING_PAYMENT' : 'PENDING'
      const now = new Date()
      const platform = isOnline ? null : await getPlatformSettings(tx)
      const [order] = await tx
        .insert(orders)
        .values({
          storeId: quote.storeId,
          customerId,
          status: initialStatus,
          storeAcceptanceDeadlineAt: platform ? new Date(now.getTime() + platform.storeAcceptanceTimeoutMinutes * 60_000) : null,
          fulfillment: input.fulfillment,
          paymentMethod: input.paymentMethod,
          changeForCents: input.paymentMethod === 'CASH' ? (input.changeForCents ?? null) : null,
          subtotalCents: quote.subtotalCents,
          deliveryFeeCents: quote.deliveryFeeCents,
          totalCents: quote.totalCents,
          note: input.note ?? null,
          taxId: input.taxId ?? null,
          addressText: quote.address?.text ?? null,
          addressReference: quote.address?.reference ?? null,
          addressLat: quote.address?.lat ?? null,
          addressLng: quote.address?.lng ?? null,
          distanceKm: quote.distanceKm,
          idempotencyKey: input.idempotencyKey,
          createdAt: now,
          updatedAt: now,
        })
        .returning()
      if (!order) throw new OrderError('Falha ao criar pedido', 400)

      for (const [i, item] of quote.items.entries()) {
        const [row] = await tx
          .insert(orderItems)
          .values({
            orderId: order.id,
            productId: item.productId,
            nameSnapshot: item.name,
            quantity: item.quantity,
            unitPriceCents: item.unitPriceCents,
            totalCents: item.totalCents,
            note: item.note,
            sortIndex: i,
          })
          .returning()
        if (!row) throw new OrderError('Falha ao criar item do pedido', 400)
        if (item.optionLabels.length > 0) {
          await tx.insert(orderItemOptions).values(
            item.optionLabels.map((o) => ({ orderItemId: row.id, label: o.label, priceCents: o.priceCents })),
          )
        }
      }

      // OPS-EXCEPTIONS-01: the original fulfillment task is created (PLANNED) in the same
      // transaction as the order and references the order snapshot. Its manifest is frozen
      // at commercial READY, after amendments (only allowed while ACCEPTED/PREPARING) settle.
      await createOriginalFulfillmentTask(tx, order)

      const occurrenceId = await addEvent(tx, order.id, initialStatus, 'CUSTOMER', customerId)
      if (!isOnline) {
        // Offline orders are Store-visible on creation → open the Customer↔Store channel atomically.
        await ensureCustomerStoreConversation(tx, order.id)
      }
      if (!isOnline && order.storeAcceptanceDeadlineAt) {
        await enqueueStoreOrderAvailable(tx, {
          orderId: order.id, occurrenceId, visibleAt: now, deadlineAt: order.storeAcceptanceDeadlineAt,
        })
      }
      if (isOnline) {
        const paymentNow = new Date()
        paymentAttempt = await createPaymentAttempt(tx, {
          orderId: order.id,
          method: input.paymentMethod === 'PIX_ONLINE' ? 'PIX' : 'CARD',
          amountCents: order.totalCents,
          applicationId: paymentCtx!.applicationId,
          accountId: paymentCtx!.accountId,
          liveMode: paymentCtx!.liveMode,
          expiresAt: new Date(paymentNow.getTime() + ONLINE_PAYMENT_EXPIRATION_MS),
          now: paymentNow,
        })
      }
      return order
    })
  } catch (e) {
    if (isUniqueViolation(e)) {
      const raced = await findByIdempotency(db, customerId, input.idempotencyKey)
      if (raced) return resultFromExisting(db, raced)
    }
    throw e
  }

  if (!isOnline) return { order, payment: null }

  try {
    const paymentResult = await createOnlinePayment(db, paymentCtx!.provider!, {
      paymentId: paymentAttempt!.id,
      payerEmail: paymentCtx!.payerEmail,
      card: input.paymentMethod === 'CARD_ONLINE' ? { token: input.cardToken!, methodId: input.cardPaymentMethodId! } : undefined,
    })
    const [updatedOrder] = await db.select().from(orders).where(eq(orders.id, order.id))
    return { order: updatedOrder!, payment: paymentResult.kind === 'PIX' ? paymentResult : null }
  } catch (e) {
    if (e instanceof CheckoutError) throw e
    throw e
  }

  return { order, payment: null }
}

type PageQuery = { cursor?: string; limit?: number }

function orderCursorCondition(cursor: { at: Date; id: string } | null | undefined) {
  if (cursor === undefined) return undefined
  if (cursor === null) return sql`false`
  return or(
    lt(orders.createdAt, cursor.at),
    and(eq(orders.createdAt, cursor.at), lt(orders.id, cursor.id)),
  )
}

export async function listCustomerOrders(db: Db, customerId: string, query: PageQuery = {}) {
  const limit = boundedPageLimit(query.limit)
  const cursor = query.cursor
    ? decodeCompositeTimestampCursor(query.cursor, ['orders']).orders
    : undefined
  const rows = await db.select().from(orders)
    .where(and(eq(orders.customerId, customerId), orderCursorCondition(cursor)))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit + 1)
  const hasMore = rows.length > limit
  const page = rows.slice(0, limit)
  const unread = await unreadCountsByOrder(db, { userId: customerId, role: 'CUSTOMER', storeId: null }, page.map((row) => row.id), new Date())
  const items = page.map((row) => ({ ...row, conversationUnreadCount: unread[row.id] ?? 0 }))
  const last = page.at(-1)
  return {
    items,
    nextCursor: hasMore && last
      ? encodeCompositeTimestampCursor({ orders: { at: last.createdAt, id: last.id } })
      : null,
  }
}

/**
 * Resolve the Driver from the live fulfillment generation, never from the legacy
 * commercial-order shortcut. Reassignment immediately changes this projection.
 */
async function activeOrderDriver(db: Db, orderId: string) {
  const [driver] = await db
    .select({ name: users.name, phone: users.phone })
    .from(deliveryAssignments)
    .innerJoin(deliveryJobTasks, and(
      eq(deliveryJobTasks.jobId, deliveryAssignments.jobId),
      isNull(deliveryJobTasks.endedAt),
    ))
    .innerJoin(fulfillmentTasks, and(
      eq(fulfillmentTasks.id, deliveryJobTasks.taskId),
      eq(fulfillmentTasks.orderId, orderId),
    ))
    .innerJoin(users, eq(users.id, deliveryAssignments.driverUserId))
    .where(eq(deliveryAssignments.status, 'ACTIVE'))
    .orderBy(desc(deliveryAssignments.createdAt))
    .limit(1)
  return driver ?? null
}

export async function getCustomerOrder(
  db: Db,
  customerId: string,
  orderId: string,
  handoffSecret?: Uint8Array,
) {
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.customerId, customerId)))
    .limit(1)
  if (!order) return null
  // After the owning order is authorized, the store, optional driver, detail,
  // payment, amendment, and handoff reads are independent — run them concurrently.
  // The latest payment operation depends on the payment and follows it.
  const [detail, storeRow, driverRow, payment, amendment, handoff, unread, fulfillmentProgress] = await Promise.all([
    withDetail(db, order),
    db.select({ name: stores.name, phone: stores.phone, slug: stores.slug })
      .from(stores).where(eq(stores.id, order.storeId)).limit(1),
    activeOrderDriver(db, order.id),
    getOrderPayment(db, order.id),
    getPendingAmendment(db, order.id),
    // ORDER-HANDOFF-02: the applicable Customer code (derived, never stored). Present
    // only for the owning Customer, in visible statuses, and when the secret is set.
    handoffSecret ? resolveCustomerOrderHandoff(db, customerId, order, handoffSecret) : Promise.resolve(null),
    unreadCountsByOrder(db, { userId: customerId, role: 'CUSTOMER', storeId: null }, [order.id], new Date()),
    // OPS-EXCEPTIONS-01 phase 10: task-derived commercial progress (generic; no internal state).
    getOrderProgress(db, order.id),
  ])
  const store = storeRow[0]
  const driverName = driverRow?.name.split(' ')[0] ?? null
  const [latestPaymentOperation] = payment
    ? await db.select({ status: paymentOperations.status, resultCode: paymentOperations.resultCode, type: paymentOperations.type })
      .from(paymentOperations)
      .where(eq(paymentOperations.paymentId, payment.id))
      .orderBy(desc(paymentOperations.createdAt))
      .limit(1)
    : []
  const paymentResolution = payment && order.status === 'CANCELLED' && order.paymentMethod.endsWith('_ONLINE')
    ? payment.reconciliationState === 'REVIEW_REQUIRED' || latestPaymentOperation?.status === 'REVIEW_REQUIRED'
      ? 'REVIEW_REQUIRED' as const
      : payment.status === 'REFUNDED' || latestPaymentOperation?.resultCode === 'REFUNDED'
        ? 'REFUNDED' as const
        : payment.status === 'REJECTED' || payment.status === 'EXPIRED' || latestPaymentOperation?.resultCode === 'CANCELLED' || latestPaymentOperation?.resultCode === 'NOT_CHARGED' || (order.status === 'CANCELLED' && payment.providerOrderId === null)
          ? 'NOT_CHARGED' as const
          : latestPaymentOperation?.status === 'PENDING' || latestPaymentOperation?.status === 'PROCESSING'
            ? 'PROCESSING' as const
            : null
    : null
  return {
    ...detail,
    storeName: store?.name ?? '',
    storePhone: store?.phone ?? null,
    storeSlug: store?.slug ?? '',
    driverName,
    amendment,
    paymentResolution,
    handoff,
    fulfillmentProgress,
    conversationUnreadCount: unread[order.id] ?? 0,
    cancellationPolicy: resolveCustomerCancellationPolicy(order),
    payment: payment && order.status === 'AWAITING_PAYMENT'
      ? {
        qrCode: payment.method === 'PIX' ? payment.qrCode : null,
        qrCodeBase64: payment.method === 'PIX' ? payment.qrCodeBase64 : null,
        expiresAt: payment.expiresAt?.toISOString() ?? null,
      }
      : null,
  }
}

const ACTIVE_STATUSES = ['PENDING', 'ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER', 'OUT_FOR_DELIVERY'] as const

export async function listStoreOrders(
  db: Db,
  storeId: string,
  scope: 'active' | 'done' | 'returns',
  viewerUserId?: string,
  query: PageQuery = {},
) {
  const limit = boundedPageLimit(query.limit)
  const cursor = query.cursor
    ? decodeCompositeTimestampCursor(query.cursor, ['orders']).orders
    : undefined
  const rows = await db
    .select({
      order: orders,
      customerName: users.name,
      customerPhone: users.phone,
    })
    .from(orders)
    .innerJoin(users, eq(orders.customerId, users.id))
    .where(and(
      eq(orders.storeId, storeId),
      scope === 'active'
        ? inArray(orders.status, [...ACTIVE_STATUSES])
        : scope === 'done'
          ? inArray(orders.status, ['DELIVERED', 'DELIVERY_FAILED', 'CANCELLED'])
          : and(inArray(orders.status, ['DELIVERY_FAILED', 'CANCELLED']), isNotNull(orders.returnPendingAt), isNull(orders.returnedAt)),
      orderCursorCondition(cursor),
    ))
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit + 1)

  const hasMore = rows.length > limit
  const page = rows.slice(0, limit)

  // SEC-MEDIA-01: só descritores seguros de evidência, em uma query (sem N+1).
  const orderIds = page.map((r) => r.order.id)
  const [evidence, unread] = await Promise.all([
    listReturnEvidenceDescriptors(db, orderIds),
    viewerUserId
      ? unreadCountsByOrder(db, { userId: viewerUserId, role: 'STORE', storeId }, orderIds, new Date())
      : Promise.resolve({} as Record<string, number>),
  ])

  // isFirstOrder set-wise: one bulk query for the earliest non-cancelled order per
  // customer (platform-wide, matching the prior per-row lookup). An order is the
  // customer's first when no strictly-earlier non-cancelled order exists — i.e. the
  // earliest non-cancelled timestamp is not before this order's createdAt.
  const customerIds = [...new Set(page.map((r) => r.order.customerId))]
  const firstByCustomer = new Map<string, number>()
  if (customerIds.length > 0) {
    const firsts = await db
      .select({ customerId: orders.customerId, firstAt: sql<Date>`min(${orders.createdAt})` })
      .from(orders)
      .where(and(inArray(orders.customerId, customerIds), ne(orders.status, 'CANCELLED')))
      .groupBy(orders.customerId)
    for (const f of firsts) {
      if (f.firstAt) firstByCustomer.set(f.customerId, new Date(f.firstAt).getTime())
    }
  }

  const items = page.map((r) => {
    const firstAt = firstByCustomer.get(r.order.customerId)
    const isFirstOrder = firstAt === undefined || firstAt >= r.order.createdAt.getTime()
    return {
      ...r.order,
      customerName: r.customerName,
      customerPhone: r.customerPhone,
      isFirstOrder,
      returnEvidence: evidence.get(r.order.id) ?? [],
      conversationUnreadCount: unread[r.order.id] ?? 0,
    }
  })
  const last = page.at(-1)?.order
  return {
    items,
    nextCursor: hasMore && last
      ? encodeCompositeTimestampCursor({ orders: { at: last.createdAt, id: last.id } })
      : null,
  }
}

export async function getStoreOrder(db: Db, storeId: string, orderId: string, viewerUserId?: string) {
  const [order] = await db
    .select()
    .from(orders)
    .where(and(eq(orders.id, orderId), eq(orders.storeId, storeId)))
    .limit(1)
  if (!order) return null
  // Customer, detail, optional driver, and amendment reads are independent once the
  // owning order is authorized — run them concurrently.
  const [customerRow, detail, driverRow, amendment, unread] = await Promise.all([
    db.select({ name: users.name, phone: users.phone }).from(users).where(eq(users.id, order.customerId)).limit(1),
    withDetail(db, order),
    activeOrderDriver(db, order.id),
    getPendingAmendment(db, order.id),
    viewerUserId
      ? unreadCountsByOrder(db, { userId: viewerUserId, role: 'STORE', storeId }, [order.id], new Date())
      : Promise.resolve({} as Record<string, number>),
  ])
  const customer = customerRow[0]
  const driver = driverRow
  return {
    ...detail,
    customerName: customer?.name ?? '',
    customerPhone: customer?.phone ?? null,
    driverName: driver?.name ?? null,
    driverPhone: driver?.phone ?? null,
    amendment,
    conversationUnreadCount: unread[order.id] ?? 0,
  }
}

export async function withDetail(db: Db, order: typeof orders.$inferSelect) {
  // Items and events are independent — read them concurrently. Item options depend
  // on the item IDs, so they follow only once those exist.
  const [items, events] = await Promise.all([
    db.select().from(orderItems).where(eq(orderItems.orderId, order.id)).orderBy(orderItems.sortIndex),
    db.select().from(orderEvents).where(eq(orderEvents.orderId, order.id)).orderBy(orderEvents.createdAt),
  ])
  const optionRows = items.length
    ? await db.select().from(orderItemOptions).where(inArray(orderItemOptions.orderItemId, items.map((i) => i.id)))
    : []
  return {
    ...order,
    items: items.map((i) => ({ ...i, options: optionRows.filter((o) => o.orderItemId === i.id) })),
    events,
  }
}
