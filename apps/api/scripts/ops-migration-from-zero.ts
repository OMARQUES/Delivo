/**
 * Disposable migration-from-zero check for the canonical OPS-EXCEPTIONS-01 cutover.
 *
 * Creates a throwaway database, applies migrations 0000..latest from scratch, reruns to
 * prove idempotency (no-op), asserts the canonical schema and destructive legacy removal,
 * then drops the throwaway database. Never touches the dev (`delivery`) or test
 * (`delivery_test`) databases.
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { sql } from 'drizzle-orm'

const ADMIN_URL = 'postgres://postgres:postgres@localhost:5432/postgres'
const DISPOSABLE_DB = 'delivery_ops_migtest'
const DISPOSABLE_URL = `postgres://postgres:postgres@localhost:5432/${DISPOSABLE_DB}`
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../drizzle')

const EXPECTED_TABLES = [
  'fulfillment_tasks', 'fulfillment_task_items', 'delivery_jobs', 'delivery_job_tasks',
  'delivery_assignments', 'delivery_assignment_tasks', 'delivery_job_refusals',
  'fulfillment_events', 'custody_handoffs', 'return_obligations', 'workflow_deadlines',
  'fulfillment_command_receipts', 'fulfillment_incidents', 'fulfillment_incident_events',
  'incident_drafts', 'incident_evidence', 'incident_refund_remedies', 'incident_remedies',
  'rescue_transfers',
]
const EXPECTED_INDEXES = [
  'delivery_job_tasks_active_task_unique',
  'delivery_assignments_active_job_unique',
  'return_obligations_open_task_unique',
  'fulfillment_incidents_order_open_unique',
  'fulfillment_command_receipts_scope_unique',
  'workflow_deadlines_due_idx',
  'rescue_transfers_active_source_unique',
]
const FORBIDDEN_TABLES = [
  'delivery_batches',
  'order_incidents',
  'order_incident_events',
  'incident_claim_components',
  'incident_fulfillment_items',
  'incident_fulfillment_orders',
  'incident_fulfillment_run_refusals',
  'incident_fulfillment_runs',
  'incident_route_change_proposals',
  'return_evidence',
  'return_evidence_audit',
]
const FORBIDDEN_ORDER_COLUMNS = [
  'driver_id',
  'batch_id',
  'shift_id',
  'driver_assignment_mode',
  'return_pending_at',
  'return_reason',
  'communication_driver_generation',
  'active_recovery_run_id',
]
const EXPECTED_ORDER_STATUSES = [
  'AWAITING_PAYMENT',
  'PENDING',
  'ACCEPTED',
  'PREPARING',
  'READY',
  'FULFILLING',
  'DELIVERED',
  'NOT_FULFILLED',
  'CANCELLED',
]

async function main() {
  const admin = postgres(ADMIN_URL, { max: 1, fetch_types: false })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DISPOSABLE_DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${DISPOSABLE_DB}`)
  } finally {
    await admin.end()
  }

  const client = postgres(DISPOSABLE_URL, { max: 1, fetch_types: false })
  const db = drizzle(client)
  try {
    console.log('applying migrations from zero...')
    await migrate(db, { migrationsFolder })
    console.log('rerunning migrations (expect no-op)...')
    await migrate(db, { migrationsFolder })

    const tables = await db.execute(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    )
    const tableNames = new Set(tables.map((r) => r.table_name as string))
    const missingTables = EXPECTED_TABLES.filter((t) => !tableNames.has(t))
    if (missingTables.length) throw new Error(`missing tables: ${missingTables.join(', ')}`)
    const remainingLegacyTables = FORBIDDEN_TABLES.filter((t) => tableNames.has(t))
    if (remainingLegacyTables.length) {
      throw new Error(`legacy tables remain: ${remainingLegacyTables.join(', ')}`)
    }

    const indexes = await db.execute(
      sql`select indexname from pg_indexes where schemaname = 'public'`,
    )
    const indexNames = new Set(indexes.map((r) => r.indexname as string))
    const missingIndexes = EXPECTED_INDEXES.filter((i) => !indexNames.has(i))
    if (missingIndexes.length) throw new Error(`missing invariant indexes: ${missingIndexes.join(', ')}`)

    const orderColumns = await db.execute(
      sql`select column_name from information_schema.columns
          where table_schema = 'public' and table_name = 'orders'`,
    )
    const orderColumnNames = new Set(orderColumns.map((r) => r.column_name as string))
    const remainingLegacyColumns = FORBIDDEN_ORDER_COLUMNS.filter((c) => orderColumnNames.has(c))
    if (remainingLegacyColumns.length) {
      throw new Error(`legacy orders columns remain: ${remainingLegacyColumns.join(', ')}`)
    }

    const orderStatuses = await db.execute(
      sql`select enumlabel
          from pg_enum
          join pg_type on pg_type.oid = pg_enum.enumtypid
          where pg_type.typname = 'order_status'
          order by pg_enum.enumsortorder`,
    )
    const actualOrderStatuses = orderStatuses.map((r) => r.enumlabel as string)
    if (actualOrderStatuses.join(',') !== EXPECTED_ORDER_STATUSES.join(',')) {
      throw new Error(`unexpected order_status values: ${actualOrderStatuses.join(', ')}`)
    }

    console.log(
      `OK: ${EXPECTED_TABLES.length} canonical tables + ${EXPECTED_INDEXES.length} invariant indexes; `
      + `${FORBIDDEN_TABLES.length} legacy tables and ${FORBIDDEN_ORDER_COLUMNS.length} legacy order columns absent; `
      + 'commercial enum exact; rerun was a no-op.',
    )
  } finally {
    await client.end()
  }

  const cleanup = postgres(ADMIN_URL, { max: 1, fetch_types: false })
  try {
    await cleanup.unsafe(`DROP DATABASE IF EXISTS ${DISPOSABLE_DB} WITH (FORCE)`)
    console.log(`dropped disposable database ${DISPOSABLE_DB}.`)
  } finally {
    await cleanup.end()
  }
}

main().catch((err) => {
  console.error('migration-from-zero FAILED:', err)
  process.exit(1)
})
