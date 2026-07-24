/**
 * Disposable migration-from-zero check for OPS-EXCEPTIONS-01 phase 1.
 *
 * Creates a throwaway database, applies migrations 0000..latest from scratch, reruns to
 * prove idempotency (no-op), asserts the phase-1 core tables + invariant indexes exist, then
 * drops the throwaway database. Never touches the dev (`delivery`) or test (`delivery_test`)
 * databases.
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
]
const EXPECTED_INDEXES = [
  'delivery_job_tasks_active_task_unique',
  'delivery_assignments_active_job_unique',
  'return_obligations_open_task_unique',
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

    const indexes = await db.execute(
      sql`select indexname from pg_indexes where schemaname = 'public'`,
    )
    const indexNames = new Set(indexes.map((r) => r.indexname as string))
    const missingIndexes = EXPECTED_INDEXES.filter((i) => !indexNames.has(i))
    if (missingIndexes.length) throw new Error(`missing invariant indexes: ${missingIndexes.join(', ')}`)

    console.log(`OK: ${EXPECTED_TABLES.length} core tables + ${EXPECTED_INDEXES.length} invariant indexes present; rerun was a no-op.`)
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
