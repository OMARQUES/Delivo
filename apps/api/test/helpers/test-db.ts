import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import postgres from 'postgres'
import * as schema from '../../src/db/schema'
import { authProviders, users } from '../../src/db/schema'
import type { UserRole, UserStatus } from '../../src/db/schema'
import type { Db } from '../../src/db/client'
import { browserClientForRole } from '../../src/security/session-policy'
import { UNKNOWN_SESSION_DEVICE } from '../../src/security/session-device'
import { createBrowserSessionInTx } from '../../src/services/session-lifecycle.service'
import { registerPushDevice, type RegisterPushDeviceInput } from '../../src/push/device.service'
import { hashPassword } from '../../src/lib/password'

type FixtureRole = 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
const FIXTURE_SESSION_SECRET = 'test-session-fixture-secret'
import type { PasswordHashConfig } from '../../src/security/password-config'
import type { PasswordRiskChecker, PasswordSecurityContext } from '../../src/security/pwned-passwords'
import { issueSessionTokens, toPublicUser } from '../../src/services/auth.service'
import type { StoreCreateInput } from '@delivery/shared/schemas'

/**
 * SEC-PASSWORD-01: config de hash determinística e de baixo custo, SÓ para testes.
 * Não enfraquece produção (constantes fixas em src). Pepper fixo de 32 bytes.
 */
export const TEST_PASSWORD_HASH_CONFIG: PasswordHashConfig = {
  pepperVersion: 'p1',
  pepper: new Uint8Array(32).fill(11),
  currentIterations: 1000,
  minimumAcceptedIterations: 1000,
  maximumAcceptedIterations: 2_000_000,
}

/** Checker de risco no-op para testes (nunca chama HIBP). */
export const TEST_PASSWORD_RISK_CHECKER: PasswordRiskChecker = { assess: async () => 'NONE' }

export const TEST_PASSWORD_SECURITY: PasswordSecurityContext = {
  hash: TEST_PASSWORD_HASH_CONFIG,
  riskChecker: TEST_PASSWORD_RISK_CHECKER,
}

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/delivery_test'

// Resolvido relativo a este arquivo (não ao CWD): funciona tanto local
// (`pnpm --filter`, cwd=apps/api) quanto em CI (`pnpm test` recursivo, cwd=repo root).
const migrationsFolder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../drizzle')

const client = postgres(TEST_DATABASE_URL, { max: 2, fetch_types: false })
export const testDb = drizzle(client, { schema })

/** Aplica migrations (idempotente). Chamar em beforeAll. */
export async function migrateTestDb() {
  await migrate(testDb, { migrationsFolder })
}

/** Limpa dados entre testes preservando schema. */
export async function truncateAll() {
  await testDb.execute(sql`TRUNCATE TABLE incident_evidence_audit, incident_evidence, delivery_location_proofs, rescue_transfer_challenges, incident_fulfillment_items, incident_fulfillment_orders, incident_fulfillment_runs, incident_route_change_proposals, incident_claim_components, order_incident_events, order_incidents, order_conversation_reads, order_support_escalations, order_messages, order_conversations, order_handoff_events, handoff_code_attempts, pickup_handoff_challenges, store_setting_events, upload_orphan_scan_state, push_outbox, push_devices, platform_setting_events, platform_settings, payment_operations, payment_webhook_inbox, payments, email_outbox, auth_action_tickets, auth_challenges, pending_registrations, identity_security_events, rate_limit_buckets, shift_term_proposals, shift_start_authorizations, offer_acceptances, driver_offers, driver_payout_items, store_payout_items, store_invoice_items, driver_payouts, store_payouts, store_invoices, ledger_entries, return_evidence_audit, return_evidence, order_amendment_items, order_amendments, order_events, order_item_options, order_items, orders, delivery_batches, driver_shifts, store_drivers, customer_addresses, drivers, option_variation_prices, options, option_groups, products, product_categories, session_step_up_grants, refresh_tokens, auth_sessions, auth_providers, stores, users CASCADE`)
}

/** Fecha a conexão. Chamar em afterAll do último suite. */
export async function closeTestDb() {
  await client.end()
}

function collectTextValues(value: unknown, output: string[]) {
  if (typeof value === 'string') {
    output.push(value)
    return
  }
  if (value instanceof Date || value === null || value === undefined) return
  if (Array.isArray(value)) {
    for (const item of value) collectTextValues(item, output)
    return
  }
  if (typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      output.push(key)
      collectTextValues(nested, output)
    }
  }
}

/** All persisted identity text/JSON values, for raw-secret regression scans. */
export async function identityPersistenceTextValues(): Promise<string[]> {
  const rowSets = await Promise.all([
    testDb.select().from(schema.users),
    testDb.select().from(schema.authProviders),
    testDb.select().from(schema.pendingRegistrations),
    testDb.select().from(schema.authChallenges),
    testDb.select().from(schema.authActionTickets),
    testDb.select().from(schema.emailOutbox),
    testDb.select().from(schema.identitySecurityEvents),
    testDb.select().from(schema.rateLimitBuckets),
    testDb.select().from(schema.refreshTokens),
    testDb.select().from(schema.stores),
  ])
  const values: string[] = []
  collectTextValues(rowSets, values)
  return values
}

/**
 * Create a valid first-class session (auth_sessions row + generation-zero refresh) and
 * return its access token. This is the only supported way for tests to obtain an
 * authenticated principal; there is no legacy bare-refresh-row shortcut.
 */
export async function createTestSessionContext(
  principal: { sub: string; role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'; name: string },
  secret: string,
): Promise<{ accessToken: string; sessionId: string; refreshToken: string }> {
  let [user] = await testDb.select().from(users).where(sql`${users.id} = ${principal.sub}`).limit(1)
  if (!user) {
    [user] = await testDb.insert(users).values({
      id: principal.sub,
      name: principal.name,
      role: principal.role,
      status: 'ACTIVE',
      email: `${principal.sub}@test.local`,
      emailVerifiedAt: new Date(),
    }).returning()
  }
  if (!user) throw new Error('test session user was not created')
  const created = await testDb.transaction((tx) => createBrowserSessionInTx(tx, {
    user: { id: user.id, role: user.role, name: user.name },
    tokenVersion: user.tokenVersion,
    clientKind: browserClientForRole(user.role),
    device: UNKNOWN_SESSION_DEVICE,
    secret,
    now: new Date(),
  }))
  return { accessToken: created.accessToken, sessionId: created.sessionId, refreshToken: created.refreshToken }
}

export async function createTestSession(
  principal: { sub: string; role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'; name: string },
  secret: string,
): Promise<string> {
  const { accessToken } = await createTestSessionContext(principal, secret)
  return accessToken
}

/** Reuse the newest active session for a user, or create one if none exists. */
export async function ensureTestSessionId(db: Db, userId: string, role: FixtureRole): Promise<string> {
  const [existing] = await db
    .select({ id: schema.authSessions.id })
    .from(schema.authSessions)
    .where(and(eq(schema.authSessions.userId, userId), isNull(schema.authSessions.revokedAt)))
    .orderBy(desc(schema.authSessions.createdAt))
    .limit(1)
  if (existing) return existing.id
  const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1)
  const created = await db.transaction((tx) => createBrowserSessionInTx(tx, {
    user: { id: userId, role, name: u?.name ?? 'Fixture User' },
    tokenVersion: u?.tokenVersion ?? 0,
    clientKind: browserClientForRole(role),
    device: UNKNOWN_SESSION_DEVICE,
    secret: FIXTURE_SESSION_SECRET,
    now: new Date(),
  }))
  return created.sessionId
}

/**
 * Register a push device for a user, first ensuring the user has an owning session.
 * Session-bound registration is now mandatory, so this replaces every direct
 * `registerPushDevice(db, userId, role, input)` fixture call.
 */
export async function registerTestPushDevice(
  db: Db,
  userId: string,
  role: FixtureRole,
  input: RegisterPushDeviceInput,
) {
  const sessionId = await ensureTestSessionId(db, userId, role)
  return registerPushDevice(db, userId, role, sessionId, browserClientForRole(role), input)
}

type VerifiedUserInput = {
  name: string
  email: string
  phone?: string | null
  role?: UserRole
  status?: UserStatus
  password?: string
}

async function insertVerifiedTestUser(db: typeof testDb, input: VerifiedUserInput) {
  const email = input.email.trim().toLowerCase()
  if (!email) throw new Error('verified test user email is required')
  if (input.status === 'PENDING_EMAIL') throw new Error('verified test user cannot be PENDING_EMAIL')
  const role = input.role ?? 'CUSTOMER'
  const status = input.status ?? (role === 'DRIVER' ? 'PENDING_APPROVAL' : 'ACTIVE')
  const now = new Date()
  return db.transaction(async (tx) => {
    const [user] = await tx.insert(users).values({
      name: input.name,
      email,
      phone: input.phone ?? null,
      role,
      status,
      emailVerifiedAt: now,
      termsAcceptedAt: now,
      registrationSource: 'SELF_SERVICE',
      createdAt: now,
      updatedAt: now,
    }).returning()
    if (!user) throw new Error('verified test user was not created')
    if (input.password !== undefined) {
      await tx.insert(authProviders).values({
        userId: user.id,
        provider: 'PASSWORD',
        passwordHash: await hashPassword(input.password, TEST_PASSWORD_HASH_CONFIG),
        createdAt: now,
        updatedAt: now,
      })
    }
    return user
  })
}

export async function createVerifiedTestUser(input: VerifiedUserInput): Promise<typeof users.$inferSelect> {
  return insertVerifiedTestUser(testDb, input)
}

export type StoreFixtureInput = Omit<StoreCreateInput, 'owner'> & {
  owner: StoreCreateInput['owner'] & { password?: string }
}

const storeFixturePasswordHashes = new Map<string, Promise<string>>()

function storeFixturePasswordHash(password: string): Promise<string> {
  let hash = storeFixturePasswordHashes.get(password)
  if (!hash) {
    hash = hashPassword(password, TEST_PASSWORD_HASH_CONFIG)
    storeFixturePasswordHashes.set(password, hash)
  }
  return hash
}

/** Test-only bypass: creates an already verified/active store without exercising activation email. */
export async function createActiveStoreTestFixture(
  input: StoreFixtureInput,
): Promise<typeof schema.stores.$inferSelect> {
  const { password = 'active-store-test-password', ...ownerInput } = input.owner
  const parsed = {
    ...input,
    phone: input.phone.replace(/\D/g, ''),
    owner: { ...ownerInput, email: ownerInput.email.trim().toLowerCase() },
  }
  // Reusing hashes is acceptable only in this test fixture and keeps the suite fast.
  const passwordHash = await storeFixturePasswordHash(password)
  const now = new Date()

  return testDb.transaction(async (tx) => {
    const [owner] = await tx.insert(schema.users).values({
      name: parsed.owner.name,
      email: parsed.owner.email,
      role: 'STORE',
      status: 'ACTIVE',
      emailVerifiedAt: now,
      termsAcceptedAt: now,
      registrationSource: 'ADMIN_PROVISIONED',
      createdAt: now,
      updatedAt: now,
    }).returning()
    if (!owner) throw new Error('active store fixture owner was not created')

    await tx.insert(schema.authProviders).values({
      userId: owner.id,
      provider: 'PASSWORD',
      passwordHash,
      createdAt: now,
      updatedAt: now,
    })
    const [store] = await tx.insert(schema.stores).values({
      ownerUserId: owner.id,
      name: parsed.name,
      slug: parsed.slug,
      category: parsed.category,
      phone: parsed.phone,
      city: parsed.city,
      addressText: parsed.addressText,
      lat: parsed.lat,
      lng: parsed.lng,
      securityStatus: 'ACTIVE',
      createdAt: now,
      updatedAt: now,
    }).returning()
    if (!store) throw new Error('active store fixture was not created')
    return store
  })
}

type LegacyVerifiedAccountInput = {
  name: string
  email?: string
  phone?: string | null
  role?: 'CUSTOMER' | 'DRIVER'
  password: string
  acceptedTerms?: true
}

/** Compatibility helper while legacy tests migrate off the removed production createVerifiedTestAccount bypass. */
export async function createVerifiedTestAccount(
  db: typeof testDb,
  input: LegacyVerifiedAccountInput,
  jwtSecret: string,
) {
  const role = input.role ?? 'CUSTOMER'
  const user = await insertVerifiedTestUser(db, {
    name: input.name,
    email: input.email ?? `test-${crypto.randomUUID()}@test.local`,
    phone: input.phone,
    role,
    status: role === 'DRIVER' ? 'PENDING_APPROVAL' : 'ACTIVE',
    password: input.password,
  })
  const publicUser = toPublicUser(user)
  if (user.status !== 'ACTIVE') return { user: publicUser, accessToken: null, refreshToken: null }
  const tokens = await db.transaction((tx) => issueSessionTokens(
    tx,
    publicUser,
    user.tokenVersion,
    jwtSecret,
  ))
  return { user: publicUser, ...tokens }
}

/** Agenda semanal cuja janela começou agora e termina em uma hora (fuso SP). */
export function scheduleForNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Sao_Paulo', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date())
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? ''
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'))
  const startMinutes = (Number(get('hour')) % 24) * 60 + Number(get('minute'))
  const endMinutes = (startMinutes + 60) % 1440
  const time = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
  return [{ dow, start: time(startMinutes), end: time(endMinutes) }]
}
