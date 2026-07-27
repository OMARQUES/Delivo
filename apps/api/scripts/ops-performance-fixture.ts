/**
 * OPS-EXCEPTIONS-01 bounded-query evidence.
 *
 * Creates one fixed-name LOCAL disposable database, migrates from zero, loads 50k orders plus
 * proportional fulfillment work, verifies the hot page queries use their intended indexes, rolls
 * back all fixture rows, then drops the database. No URL or database name is accepted from input.
 */
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import postgres from 'postgres'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'

const ADMIN_URL = 'postgres://postgres:postgres@localhost:5432/postgres'
const DISPOSABLE_DB = 'delivery_ops_perftest'
const DISPOSABLE_URL = `postgres://postgres:postgres@localhost:5432/${DISPOSABLE_DB}`
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../drizzle')

const OWNER_ID = '00000000-0000-4000-8000-000000000001'
const CUSTOMER_ID = '00000000-0000-4000-8000-000000000002'
const DRIVER_ID = '00000000-0000-4000-8000-000000000003'
const STORE_ID = '00000000-0000-4000-8000-000000000004'
const SECOND_OWNER_ID = '00000000-0000-4000-8000-000000000005'
const SECOND_STORE_ID = '00000000-0000-4000-8000-000000000006'

type PlanCheck = {
  name: string
  expectedIndex: string
  query: string
}

const CHECKS: PlanCheck[] = [
  {
    name: 'customer order history',
    expectedIndex: 'orders_customer_created_id_idx',
    query: `select id from orders
      where customer_id = '${CUSTOMER_ID}'
      order by created_at desc, id desc limit 50`,
  },
  {
    name: 'store order status page',
    expectedIndex: 'orders_store_status_created_id_idx',
    query: `select id from orders
      where store_id = '${SECOND_STORE_ID}' and status = 'READY'
      order by created_at desc, id desc limit 50`,
  },
  {
    name: 'store fulfillment task page',
    expectedIndex: 'fulfillment_tasks_store_status_created_id_idx',
    query: `select id from fulfillment_tasks
      where store_id = '${SECOND_STORE_ID}' and status = 'READY'
      order by created_at, id limit 50`,
  },
  {
    name: 'store open returns',
    expectedIndex: 'return_obligations_open_store_created_id_idx',
    query: `select id from return_obligations
      where store_id = '${STORE_ID}' and closed_at is null
      order by created_at desc, id desc limit 50`,
  },
  {
    name: 'driver open returns',
    expectedIndex: 'return_obligations_open_driver_created_id_idx',
    query: `select id from return_obligations
      where driver_user_id = '${DRIVER_ID}' and closed_at is null
      order by created_at desc, id desc limit 50`,
  },
  {
    name: 'store open incidents',
    expectedIndex: 'fulfillment_incidents_open_store_created_id_idx',
    query: `select id from fulfillment_incidents
      where store_id = '${STORE_ID}' and closed_at is null
      order by created_at desc, id desc limit 50`,
  },
  {
    name: 'admin open incidents',
    expectedIndex: 'fulfillment_incidents_open_created_id_idx',
    query: `select id from fulfillment_incidents
      where closed_at is null
      order by created_at desc, id desc limit 50`,
  },
]

async function recreateDisposableDatabase() {
  const admin = postgres(ADMIN_URL, { max: 1, fetch_types: false })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DISPOSABLE_DB} WITH (FORCE)`)
    await admin.unsafe(`CREATE DATABASE ${DISPOSABLE_DB}`)
  } finally {
    await admin.end()
  }
}

async function dropDisposableDatabase() {
  const admin = postgres(ADMIN_URL, { max: 1, fetch_types: false })
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DISPOSABLE_DB} WITH (FORCE)`)
  } finally {
    await admin.end()
  }
}

async function loadFixture(client: postgres.Sql) {
  await client.unsafe(`
    insert into users (id, role, status, name, email, email_verified_at)
    values
      ('${OWNER_ID}', 'STORE', 'ACTIVE', 'Performance Owner', 'perf-owner@test.invalid', now()),
      ('${CUSTOMER_ID}', 'CUSTOMER', 'ACTIVE', 'Performance Customer', 'perf-customer@test.invalid', now()),
      ('${DRIVER_ID}', 'DRIVER', 'ACTIVE', 'Performance Driver', 'perf-driver@test.invalid', now()),
      ('${SECOND_OWNER_ID}', 'STORE', 'ACTIVE', 'Performance Owner 2', 'perf-owner-2@test.invalid', now());

    insert into stores (
      id, owner_user_id, name, slug, category, phone, city, address_text, lat, lng
    ) values (
      '${STORE_ID}', '${OWNER_ID}', 'Performance Store', 'performance-store',
      'RESTAURANTE', '00000000000', 'Test', 'Test', 0, 0
    ), (
      '${SECOND_STORE_ID}', '${SECOND_OWNER_ID}', 'Performance Store 2', 'performance-store-2',
      'RESTAURANTE', '00000000000', 'Test', 'Test', 0, 0
    );

    insert into orders (
      id, store_id, customer_id, status, fulfillment, payment_method,
      subtotal_cents, delivery_fee_cents, total_cents, idempotency_key, created_at, updated_at
    )
    select
      md5('order-' || gs)::uuid,
      case when gs % 10 = 0 then '${STORE_ID}'::uuid else '${SECOND_STORE_ID}'::uuid end,
      '${CUSTOMER_ID}',
      case when gs % 10 = 0 then 'FULFILLING'::order_status else 'READY'::order_status end,
      'DELIVERY',
      'PIX_ONLINE',
      2000,
      500,
      2500,
      'perf-' || gs,
      now() - ((gs / 10)::integer * interval '1 second'),
      now()
    from generate_series(1, 50000) as gs;

    insert into fulfillment_tasks (
      id, order_id, store_id, customer_id, status, origin, fulfillment,
      dest_address_text, created_at, updated_at
    )
    select
      md5('task-' || gs)::uuid,
      md5('order-' || gs)::uuid,
      case when gs % 10 = 0 then '${STORE_ID}'::uuid else '${SECOND_STORE_ID}'::uuid end,
      '${CUSTOMER_ID}',
      case when gs % 10 = 0
        then 'AWAITING_RETURN'::fulfillment_task_status
        else 'READY'::fulfillment_task_status
      end,
      'ORIGINAL',
      'DELIVERY',
      'Test',
      now() - ((gs / 10)::integer * interval '1 second'),
      now()
    from generate_series(1, 50000) as gs;

    insert into delivery_jobs (
      id, store_id, status, pickup_source, target, created_at, updated_at
    )
    select
      md5('job-' || (gs * 10))::uuid,
      '${STORE_ID}',
      'IN_ROUTE',
      'STORE',
      'GENERAL',
      now() - ((gs / 10)::integer * interval '1 second'),
      now()
    from generate_series(1, 5000) as gs;

    insert into delivery_job_tasks (job_id, task_id, route_sequence, created_at)
    select md5('job-' || (gs * 10))::uuid, md5('task-' || (gs * 10))::uuid, 1, now()
    from generate_series(1, 5000) as gs;

    insert into delivery_assignments (
      id, job_id, driver_user_id, status, assignment_mode,
      pickup_confirmation_mode_snapshot, created_at, updated_at
    )
    select
      md5('assignment-' || (gs * 10))::uuid,
      md5('job-' || (gs * 10))::uuid,
      '${DRIVER_ID}',
      'ACTIVE',
      'GENERAL_POOL',
      'CLICK',
      now() - ((gs / 10)::integer * interval '1 second'),
      now()
    from generate_series(1, 5000) as gs;

    insert into delivery_assignment_tasks (assignment_id, task_id, pay_cents, created_at)
    select md5('assignment-' || (gs * 10))::uuid, md5('task-' || (gs * 10))::uuid, 500, now()
    from generate_series(1, 5000) as gs;

    insert into return_obligations (
      id, task_id, order_id, store_id, driver_user_id, assignment_id, status, reason,
      post_return_task_status, compensation_policy, compensation_mode, base_pay_cents,
      bonus_percent, bonus_cents, total_pay_cents, business_key, created_at, updated_at
    )
    select
      md5('return-' || (gs * 10))::uuid,
      md5('task-' || (gs * 10))::uuid,
      md5('order-' || (gs * 10))::uuid,
      '${STORE_ID}',
      '${DRIVER_ID}',
      md5('assignment-' || (gs * 10))::uuid,
      'OPEN',
      'CUSTOMER_UNAVAILABLE',
      'FAILED',
      'STANDARD',
      'GENERAL_POOL',
      300,
      0,
      0,
      300,
      'perf-return-' || gs,
      now() - ((gs / 10)::integer * interval '1 second'),
      now()
    from generate_series(1, 5000) as gs;

    insert into fulfillment_incidents (
      id, order_id, affected_task_id, store_id, customer_id, family, type,
      origin_role, origin_user_id, visibility, conflict_key, created_at, updated_at
    )
    select
      md5('incident-' || gs)::uuid,
      md5('order-' || gs)::uuid,
      md5('task-' || gs)::uuid,
      case when gs % 10 = 0 then '${STORE_ID}'::uuid else '${SECOND_STORE_ID}'::uuid end,
      '${CUSTOMER_ID}',
      'CARGO_DAMAGE',
      'GOODS_DAMAGED_IN_TRANSIT',
      'DRIVER',
      '${DRIVER_ID}',
      'INTERNAL',
      'perf-incident-' || gs,
      now() - ((gs / 10)::integer * interval '1 second'),
      now()
    from generate_series(1, 50000) as gs;

    analyze orders;
    analyze fulfillment_tasks;
    analyze return_obligations;
    analyze fulfillment_incidents;
  `)
}

async function verifyPlans(client: postgres.Sql) {
  for (const check of CHECKS) {
    const rows = await client.unsafe(`explain (analyze, buffers, format json) ${check.query}`)
    const plan = JSON.stringify(rows)
    if (!plan.includes(check.expectedIndex)) {
      throw new Error(`${check.name}: expected ${check.expectedIndex}; plan=${plan}`)
    }
    const execution = plan.match(/"Execution Time":([0-9.]+)/)?.[1] ?? 'unknown'
    console.log(`PASS ${check.name}: ${check.expectedIndex}; execution_ms=${execution}`)
  }
}

async function main() {
  await recreateDisposableDatabase()
  const client = postgres(DISPOSABLE_URL, { max: 1, fetch_types: false })
  let transactionOpen = false
  try {
    await migrate(drizzle(client), { migrationsFolder })
    await client.unsafe('begin')
    transactionOpen = true
    await loadFixture(client)
    await verifyPlans(client)
    console.log('PASS fixture: 50000 orders; all operational pages bounded to 50 rows.')
  } finally {
    if (transactionOpen) await client.unsafe('rollback').catch(() => undefined)
    await client.end()
    await dropDisposableDatabase()
  }
}

main().catch((error) => {
  console.error('ops performance fixture FAILED:', error)
  process.exit(1)
})
