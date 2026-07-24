/**
 * Diagnose drift in the disposable `delivery_test` database, then (optionally) reset it
 * from zero so it matches committed migrations. Never touches the dev `delivery` database.
 *
 *   pnpm exec tsx scripts/ops-inspect-and-reset-test-db.ts          # inspect only
 *   pnpm exec tsx scripts/ops-inspect-and-reset-test-db.ts --reset  # drop + recreate + migrate
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { sql } from 'drizzle-orm'

const ADMIN_URL = 'postgres://postgres:postgres@localhost:5432/postgres'
const TEST_DB = 'delivery_test'
const TEST_URL = `postgres://postgres:postgres@localhost:5432/${TEST_DB}`
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../drizzle')
const doReset = process.argv.includes('--reset')

async function inspect() {
  const client = postgres(TEST_URL, { max: 1, fetch_types: false })
  try {
    const cols = await client.unsafe(
      `select column_name, is_nullable from information_schema.columns
       where table_schema='public' and table_name='push_devices' order by ordinal_position`,
    )
    console.log('push_devices columns in delivery_test:')
    for (const c of cols) console.log(`  ${c.column_name} (nullable=${c.is_nullable})`)
    const hasSession = cols.some((c) => c.column_name === 'session_id')
    console.log(`\nstray session_id present: ${hasSession}`)
  } finally {
    await client.end()
  }
}

async function reset() {
  const admin = postgres(ADMIN_URL, { max: 1, fetch_types: false })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${TEST_DB}`)
  } finally {
    await admin.end()
  }
  const client = postgres(TEST_URL, { max: 1, fetch_types: false })
  try {
    await migrate(drizzle(client), { migrationsFolder })
    const check = await client.unsafe(
      `select 1 from information_schema.columns
       where table_schema='public' and table_name='push_devices' and column_name='session_id'`,
    )
    console.log(`\nreset done; session_id after clean migrate: ${check.length > 0}`)
  } finally {
    await client.end()
  }
}

async function main() {
  if (doReset) {
    await reset()
  } else {
    await inspect()
  }
}

main().catch((err) => { console.error('FAILED:', err); process.exit(1) })
