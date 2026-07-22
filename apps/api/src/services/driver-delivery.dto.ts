import type { orders } from '../db/schema'
import type { ReturnEvidenceDescriptor } from './return.service'

type Order = typeof orders.$inferSelect
type DriverDetailRow = {
  order: Order
  storeName: string
  storeAddressText: string
  storeLat: number
  storeLng: number
  storePhone: string
  customerName: string
  customerPhone: string | null
}

export function toActiveDriverDelivery(
  row: DriverDetailRow,
  items: { nameSnapshot: string; quantity: number }[],
  returnEvidence: ReturnEvidenceDescriptor[] = [],
) {
  const { order } = row
  return {
    id: order.id,
    status: order.status,
    paymentMethod: order.paymentMethod,
    changeForCents: order.changeForCents,
    totalCents: order.totalCents,
    deliveryFeeCents: order.deliveryFeeCents,
    distanceKm: order.distanceKm,
    note: order.note,
    createdAt: order.createdAt,
    batchId: order.batchId,
    activeRecoveryRunId: order.activeRecoveryRunId,
    driverArrivedAt: order.driverArrivedAt,
    returnPendingAt: order.returnPendingAt,
    returnedAt: order.returnedAt,
    driverReturnedAt: order.driverReturnedAt,
    // SEC-MEDIA-01: só descritores seguros; contagem derivada mantida até o
    // app do driver migrar para returnEvidence (Task 5).
    returnEvidence,
    returnPhotoCount: returnEvidence.length,
    storeName: row.storeName,
    storeAddressText: row.storeAddressText,
    storeLat: row.storeLat,
    storeLng: row.storeLng,
    storePhone: row.storePhone,
    customerName: row.customerName,
    customerPhone: row.customerPhone,
    addressText: order.addressText,
    addressReference: order.addressReference,
    addressLat: order.addressLat,
    addressLng: order.addressLng,
    items,
  }
}

export function toDriverHistoryDelivery(row: Pick<DriverDetailRow, 'order' | 'storeName' | 'storeAddressText'>) {
  const { order } = row
  return {
    id: order.id,
    status: order.status,
    deliveryFeeCents: order.deliveryFeeCents,
    distanceKm: order.distanceKm,
    createdAt: order.createdAt,
    storeName: row.storeName,
    storeAddressText: row.storeAddressText,
  }
}

export function toDriverReturnDelivery(
  row: Pick<DriverDetailRow, 'order' | 'storeName' | 'storeAddressText'>,
  returnEvidence: ReturnEvidenceDescriptor[] = [],
) {
  const { order } = row
  return {
    id: order.id,
    status: order.status === 'CANCELLED' ? 'CANCELLED' as const : 'DELIVERY_FAILED' as const,
    returnReason: order.returnReason,
    storeName: row.storeName,
    storeAddressText: row.storeAddressText,
    returnPendingAt: order.returnPendingAt,
    driverReturnedAt: order.driverReturnedAt,
    // SEC-MEDIA-01: idem toActiveDriverDelivery.
    returnEvidence,
    returnPhotoCount: returnEvidence.length,
    totalPayCents: order.returnTotalPayCents ?? 0,
  }
}

export function toDriverActionResult(row: Pick<Order, 'id' | 'status'>) {
  return { id: row.id, status: row.status }
}
