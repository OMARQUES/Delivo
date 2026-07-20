import { sql } from 'drizzle-orm'
import { check, index, pgEnum, pgTable, timestamp, uuid } from 'drizzle-orm/pg-core'
import { BATCH_STATUSES } from '@delivery/shared/constants'
import { stores } from './stores'
import { driverRequestTarget } from './orders'
import { pickupConfirmationMode } from './handoff-enums'

export const batchStatus = pgEnum('batch_status', BATCH_STATUSES)

export const deliveryBatches = pgTable(
  'delivery_batches',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    storeId: uuid('store_id').notNull().references(() => stores.id, { onDelete: 'cascade' }),
    /** Entregador que aceitou o pacote (null enquanto OPEN/PENDING). */
    driverId: uuid('driver_id'),
    status: batchStatus('status').notNull().default('OPEN'),
    /** Destino do pacote: pool, próprios em turno ou um próprio específico. */
    target: driverRequestTarget('target').notNull().default('GENERAL'),
    requestedDriverId: uuid('requested_driver_id'),
    refusedAt: timestamp('refused_at', { withTimezone: true }),
    // ORDER-HANDOFF-02: batch is the authoritative pickup resource — one generation,
    // one PIN/QR for every member. Snapshot frozen when the batch is accepted.
    pickupConfirmationModeSnapshot: pickupConfirmationMode('pickup_confirmation_mode_snapshot'),
    pickupAssignmentGeneration: uuid('pickup_assignment_generation'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  },
  (t) => [
    index('delivery_batches_store_status_idx').on(t.storeId, t.status),
    index('delivery_batches_status_idx').on(t.status),
    check(
      'delivery_batches_pickup_snapshot_coherent',
      sql`(${t.pickupConfirmationModeSnapshot} is null) = (${t.pickupAssignmentGeneration} is null)`,
    ),
  ],
)
