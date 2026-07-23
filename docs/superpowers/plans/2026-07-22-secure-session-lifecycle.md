# Secure Session Lifecycle Implementation Plan

> **For Claude/Codex:** REQUIRED SUB-SKILL: use `superpowers:executing-plans` and
> execute this plan inline, task by task. Repository policy forbids subagents: do
> not delegate, dispatch, parallelize through agents, or use a subagent workflow.
> Review every diff, run the focused tests, update `docs/tasks.md`, and commit each
> task before continuing.

**Canonical task:** `SEC-SESSIONS-01`

**Governing design:**
[`2026-07-22-secure-session-lifecycle-design.md`](../specs/2026-07-22-secure-session-lifecycle-design.md)

**Goal:** Replace script-readable browser refresh credentials with same-origin,
cookie-backed, first-class Web and Driver sessions that have fixed lifetime,
atomic caps, safe rotation/replay handling, session-bound Push, recent-auth
step-up, user-visible revocation, and bounded cleanup.

**Architecture:** Web and Driver serve `/api/*` through thin module Workers. Each
frontend Worker calls one private named API Service Binding entrypoint, which fixes
the trusted browser client kind. The API stores one `auth_sessions` row per refresh
family, stores only hashes of refresh/CSRF/step-up tokens, issues five-minute
memory-only access JWTs, and validates the live session on every authenticated
request. PostgreSQL remains the sole coordination system; no Queue, Durable Object,
cross-request cache, device fingerprinting, or second auth transport is introduced.

**Tech stack:** TypeScript 6, Hono 4, Vue 3, Pinia, Vite 8, Vitest 4, Drizzle,
PostgreSQL 17, Cloudflare Workers Static Assets and Service Bindings, existing
PostgreSQL email/Push outboxes.

---

## 0. Execution contract

### Isolation and authority

1. Start from the commit containing this plan on the latest `main`.
2. Use `superpowers:using-git-worktrees` to create an isolated worktree and branch
   named `feat/secure-session-lifecycle`.
3. Do not alter the user's active `main` worktree, ignored `.env*`, `.dev.vars`,
   HARs, Firebase service-account file, or any secret.
4. Do not reset any existing database. Migration-from-zero must use a separately
   named disposable local database.
5. Do not deploy, migrate staging, change a provider, merge, push, or remove an
   existing Worker binding. Those actions require a later explicit authorization.
6. If the current code differs materially from the file map below, stop and report
   the divergence before broadening scope. Do not silently redesign this plan.

### Baseline before edits

Run in the isolated worktree:

```bash
git status --short
pnpm --filter @delivery/shared test
pnpm --filter @delivery/api exec vitest run \
  test/tokens.test.ts \
  test/auth.service.test.ts \
  test/auth.routes.test.ts \
  test/security-session.service.test.ts \
  test/password-recovery.service.test.ts \
  test/push-devices.routes.test.ts \
  test/push-device-concurrency.test.ts \
  test/identity-audit.test.ts \
  test/identity-cleanup.test.ts
pnpm --filter @delivery/web exec vitest run \
  src/lib/api.test.ts \
  src/stores/auth.test.ts \
  src/router/guard.test.ts
pnpm --filter @delivery/driver exec vitest run \
  src/lib/api.test.ts \
  src/stores/auth.test.ts
```

Expected: clean worktree and all selected tests pass. Record counts in the
`SEC-SESSIONS-01` ledger entry before implementation begins. If a baseline test
fails, prove it on unchanged `main`, register a separate task, and do not hide it
inside this feature.

### Non-negotiable invariants

- A raw refresh token exists only transiently in API memory and one `HttpOnly`
  cookie; it is never JSON, a log field, browser storage, URL, header controlled by
  application JavaScript, service-worker cache, or database value.
- Access and step-up tokens are memory-only. Do not persist or print them.
- The browser client kind comes only from `WebBrowserApi`, `DriverBrowserApi`, or
  the exact local-only proxy exception. A public header is never trusted.
- A direct public API request in staging/production cannot create, refresh, revoke,
  list, or step up a browser session.
- Refresh rotation never moves `absoluteExpiresAt`.
- A consumed refresh inside the five-second collision window cannot mint a token,
  change a cookie, or revoke a family. Outside that window it revokes exactly that
  family.
- Session caps, cap eviction, new-session insertion, Push disablement, step-up
  invalidation, and security evidence are transactionally consistent.
- Cross-user IDs never disclose ownership or metadata.
- Revocation disables access, refresh, step-up, and Push for the affected session.
- Any missing/invalid security configuration fails closed outside the explicit
  local exception.

---

## 1. Frozen contracts

Implement these contracts exactly; do not invent aliases or legacy fallbacks.

### 1.1 Role policy

| Role       | Client       | Cap |     Idle | Absolute |
| ---------- | ------------ | --: | -------: | -------: |
| `CUSTOMER` | `WEB`        |   5 |   7 days |  30 days |
| `DRIVER`   | `DRIVER_WEB` |   1 |   7 days |  30 days |
| `STORE`    | `WEB`        |   3 | 72 hours |  14 days |
| `ADMIN`    | `WEB`        |   2 | 12 hours | 12 hours |

- Access TTL: five minutes for every role.
- Recent primary authentication: ten minutes.
- Step-up grant: five minutes, single-use, one explicit purpose.
- Concurrent consumed-token grace: five seconds.
- Refresh hash retention: until seven days after family absolute expiry.
- Closed-session retention: thirty days.
- Security-event retention: existing ninety days.

### 1.2 Cookie contract

| Client       | Refresh                          | CSRF                          |
| ------------ | -------------------------------- | ----------------------------- |
| `WEB`        | `__Host-delivery-web-refresh`    | `__Host-delivery-web-csrf`    |
| `DRIVER_WEB` | `__Host-delivery-driver-refresh` | `__Host-delivery-driver-csrf` |

Refresh: `Secure; HttpOnly; SameSite=Strict; Path=/`, no `Domain`. CSRF: same
attributes except it is intentionally readable by JavaScript. Both use the
remaining absolute session lifetime for `Expires` and `Max-Age`. Deletion repeats
the same path/security attributes and expires immediately.

### 1.3 Browser JSON contract

Successful login, Customer confirmation, refresh, and authenticated password change
return only:

```ts
type BrowserSessionResponse = {
  user: PublicSessionUser
  accessToken: string
  accessExpiresAt: string
}
```

The exact key `refreshToken` must not occur in a browser response schema or body.
Refresh accepts an exact empty JSON object; its credential comes only from the
expected cookie.

### 1.4 Stable session endpoints

All are available only through trusted browser transport:

| Method   | Path                        | Purpose                                                      |
| -------- | --------------------------- | ------------------------------------------------------------ |
| `POST`   | `/auth/login`               | create session and replace any valid cookie session          |
| `POST`   | `/auth/refresh`             | cookie rotation; exact `{}` body                             |
| `POST`   | `/auth/logout`              | revoke current family and clear cookies                      |
| `GET`    | `/auth/security`            | own active sessions + safe recent events + recent-auth state |
| `POST`   | `/auth/step-up`             | verify current password and mint scoped grant                |
| `DELETE` | `/auth/sessions/:sessionId` | revoke one other session                                     |
| `POST`   | `/auth/logout-all`          | revoke every session, including current                      |
| `POST`   | `/auth/password/change`     | verify and replace current family, revoke all others         |

Use `X-CSRF-Token` for cookie/session mutations and `X-Session-Step-Up` for a
required grant. A recent session may perform the scoped operation without a grant;
otherwise return `428 RECENT_AUTH_REQUIRED`. Grants have the exact purposes
`SESSION_REVOKE`, `SESSIONS_REVOKE_ALL`, `PASSWORD_CHANGE`, and
`SECURITY_SETTINGS_CHANGE`; this task exercises the first three.

### 1.5 Stable failure codes

Return generic Portuguese messages with these machine-readable codes:

- `BROWSER_TRANSPORT_REQUIRED` — `403`;
- `BROWSER_CLIENT_ROLE_MISMATCH` — `403`;
- `CSRF_INVALID` — `403`;
- `SESSION_INVALID` or `SESSION_EXPIRED` — `401`;
- `REFRESH_CONCURRENT` — `409`, no `Set-Cookie`;
- `RECENT_AUTH_REQUIRED` — `428`;
- `STEP_UP_INVALID` — `403`;
- `SESSION_REVOCATION_UNAVAILABLE` — `503`;
- existing password-policy warning/error codes remain unchanged.

Do not distinguish unknown, cross-user, and already-closed session IDs in the
revoke-one response. Successful/non-owned no-op returns `204` after authorization
and recent-auth validation.

---

## Task 1: Shared contracts and server policy

**Files:**

- Create: `packages/shared/src/session.schema.ts`
- Create: `packages/shared/src/session.schema.test.ts`
- Modify: `packages/shared/src/auth.schema.ts`
- Modify: `packages/shared/src/auth.schema.test.ts`
- Modify: `packages/shared/src/schemas.ts`
- Modify: `packages/shared/src/index.ts`
- Create: `apps/api/src/security/session-policy.ts`
- Create: `apps/api/src/security/session-device.ts`
- Create: `apps/api/test/session-policy.test.ts`
- Modify: `docs/tasks.md`

### Step 1: Write failing contract tests

Test strict parsing and rejection for:

- exact empty refresh input;
- session summaries with `id`, `current`, `clientKind`, bounded browser/OS/device
  labels, `authenticatedAt`, `createdAt`, `lastActivityAt`, and
  `absoluteExpiresAt`;
- the `/auth/security` snapshot and safe event projection;
- step-up/password-change inputs, grant response, and allowed purposes;
- no response schema containing `refreshToken`;
- rejection of extra keys, invalid UUIDs, invalid dates, oversized password/grant,
  and arbitrary purpose strings.

Run:

```bash
pnpm --filter @delivery/shared exec vitest run \
  src/session.schema.test.ts \
  src/auth.schema.test.ts
```

Expected: FAIL because the module does not exist.

### Step 2: Implement strict shared schemas

Export Zod schemas and inferred types for:

- `BrowserSessionUserSchema` (`id`, `name`, `role`, `status`, nullable `phone`,
  normalized `email`), replacing the currently duplicated API/Web/Driver response
  shape;
- `BrowserSessionResponseSchema`;
- `BrowserRefreshSchema` as `z.object({}).strict()`;
- `SessionSummarySchema`;
- `SecurityEventSummarySchema`;
- `SecuritySnapshotSchema`;
- `StepUpInputSchema` (`currentPassword`, `purpose`);
- `StepUpResponseSchema` (`stepUpToken`, `expiresAt`, `purpose`);
- `ChangePasswordSchema` (`currentPassword`, `newPassword`,
  `acceptPasswordRisk`);
- `SessionIdParamSchema`.

Reuse the existing role constants and password policy; do not duplicate password
rules. Replace the currently duplicated public session-user response types with the
new shared schema. Keep current registration/recovery schemas intact except replacing
the old refresh schema/export with the exact empty browser refresh schema.

### Step 3: Implement one explicit policy resolver

`apps/api/src/security/session-policy.ts` must export typed constants and:

```ts
export type BrowserClientKind = 'WEB' | 'DRIVER_WEB'
export type SessionRole = 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
export type SessionPolicy = {
  cap: number
  idleMs: number
  absoluteMs: number
}

export function sessionPolicy(role: SessionRole, client: BrowserClientKind): SessionPolicy
export function clientAllowsRole(client: BrowserClientKind, role: SessionRole): boolean
```

Reject impossible pairs. Do not read these security lifetimes from public runtime
environment variables in this task.

### Step 4: Normalize device display metadata

`normalizeSessionDevice(userAgent)` returns only allowlisted categorical values:

- browser: `CHROME`, `FIREFOX`, `SAFARI`, `EDGE`, `OPERA`, `OTHER`, `UNKNOWN`;
- OS: `ANDROID`, `IOS`, `WINDOWS`, `MACOS`, `LINUX`, `OTHER`, `UNKNOWN`;
- class: `MOBILE`, `TABLET`, `DESKTOP`, `UNKNOWN`.

Never return or store the raw User-Agent. Bound labels to 32 characters even though
the values are allowlisted. Tests cover missing, malformed, oversized, spoof-like,
and representative UA strings without adding a fingerprinting dependency.

### Step 5: Verify and commit

```bash
pnpm --filter @delivery/shared exec vitest run src/session.schema.test.ts
pnpm --filter @delivery/api exec vitest run test/session-policy.test.ts
pnpm --filter @delivery/shared typecheck
pnpm --filter @delivery/api typecheck
git diff --check
git status --short
```

Update `SEC-SESSIONS-01` to `IN_PROGRESS` with focused counts. Commit:

```bash
git add packages/shared/src/session.schema.ts \
  packages/shared/src/session.schema.test.ts \
  packages/shared/src/auth.schema.ts packages/shared/src/auth.schema.test.ts \
  packages/shared/src/schemas.ts packages/shared/src/index.ts \
  apps/api/src/security/session-policy.ts \
  apps/api/src/security/session-device.ts \
  apps/api/test/session-policy.test.ts docs/tasks.md
git commit -m "feat(auth): define browser session policy"
```

---

## Task 2: First-class persistence and destructive development migration

**Files:**

- Create: `apps/api/src/db/schema/auth-sessions.ts`
- Create: `apps/api/src/db/schema/session-step-up-grants.ts`
- Modify: `apps/api/src/db/schema/refresh-tokens.ts`
- Modify: `apps/api/src/db/schema/push.ts`
- Modify: `apps/api/src/db/schema/index.ts`
- Create: `apps/api/drizzle/0051_secure_session_lifecycle.sql`
- Modify: `apps/api/drizzle/meta/0051_snapshot.json`
- Modify: `apps/api/drizzle/meta/_journal.json`
- Create: `apps/api/test/session-schema.test.ts`
- Modify: `apps/api/test/helpers/test-db.ts`
- Modify session/Push fixtures in:
  `apps/api/test/auth.routes.test.ts`,
  `apps/api/test/auth.service.test.ts`,
  `apps/api/test/password-recovery.service.test.ts`,
  `apps/api/test/registration.service.test.ts`,
  `apps/api/test/security-session.service.test.ts`,
  `apps/api/test/customer-push-producers.test.ts`,
  `apps/api/test/handoff-completion.service.test.ts`,
  `apps/api/test/order-cancellation-locking.test.ts`,
  `apps/api/test/payment-operation.service.test.ts`,
  `apps/api/test/payment-reconciliation.test.ts`,
  `apps/api/test/push-device-concurrency.test.ts`,
  `apps/api/test/push-events.test.ts`,
  `apps/api/test/push-outbox-dispatch.test.ts`,
  `apps/api/test/push.service.test.ts`, and
  `apps/api/test/store.service.test.ts`
- Modify: `docs/tasks.md`

### Step 1: Write failing database invariant tests

Cover:

- valid session/token/grant/device insertion;
- invalid client/revocation/purpose values;
- revoked timestamp/reason pairing;
- `created <= authenticated <= lastActivity <= idle <= absolute` invariants;
- CSRF/refresh/step-up hash canonical length/format;
- non-negative generation and unique `(familyId, generation)`;
- refresh family FK and user/family consistency;
- Push device requires a matching session owned by the same user at the database
  boundary; focused service tests separately enforce Push client/role/session-client
  compatibility because that mapping spans application enums;
- cascade/cleanup behavior for dependent grants/tokens/devices;
- no legacy row can survive without a first-class session.

Run the new test and confirm it fails before schema implementation.

### Step 2: Add schema with database constraints

`auth_sessions` is the family source of truth. Include:

- UUID `id` PK and `userId` FK;
- `clientKind` enum/check (`WEB`, `DRIVER_WEB`);
- bounded categorical `browserFamily`, `osFamily`, `deviceClass`;
- `authenticatedAt`, `createdAt`, `lastActivityAt`, `idleExpiresAt`,
  `absoluteExpiresAt`, `updatedAt`;
- SHA-256 base64url `csrfTokenHash`;
- nullable `revokedAt` plus allowlisted `revocationReason`.

Allow revocation reasons at least:

`LOGOUT`, `LOGOUT_ALL`, `REAUTHENTICATED`, `SESSION_CAP`, `REFRESH_REPLAY`,
`PASSWORD_RESET`, `PASSWORD_CHANGED`, `ACCOUNT_BLOCKED`, `ROLE_CHANGED`,
`STORE_SECURITY_CHANGED`, `IDENTITY_CHANGED`, `EXPIRED`, `ADMIN_REVOKED`.

Indexes must support active-by-user cap ordering, family lookup, and cleanup. Add a
unique `(id, userId)` key so dependent composite foreign keys can prove ownership.

`refresh_tokens` keeps hashed opaque tokens and adds generation. Its family/user
composite FK must reference `auth_sessions(id,userId)`. Keep `expiresAt`, but make
the service always set it equal to the parent absolute expiry and cover that
invariant in service tests; do not add a per-row sliding expiry.

`session_step_up_grants` includes hash, user/session composite FK, purpose,
`tokenVersion`, `createdAt`, `expiresAt`, nullable `consumedAt`; unique token hash and
bounded cleanup indexes. It stores no password or raw grant.

`push_devices.sessionId` is non-null and uses a composite FK with `userId` to the
owning session. Existing user/installation and target uniqueness remain. The
registration service must additionally prove `auth.sessionId`, role, Push client,
and session client kind agree; do not add a cross-table trigger for this small
application.

### Step 3: Generate then harden the migration

```bash
pnpm --filter @delivery/api db:generate -- --name secure_session_lifecycle
```

Expected file: `apps/api/drizzle/0051_secure_session_lifecycle.sql`.

The repository is disposable and no backfill is allowed. Before adding non-null
session ownership/FKs, the migration must explicitly remove legacy rows in safe
dependency order:

1. delete existing `push_outbox` rows;
2. delete existing `push_devices` rows;
3. delete existing `refresh_tokens` rows.

Do not drop users, orders, stores, or other business data. Review generated SQL for
constraint order and ensure migration-from-zero remains valid. Never hand-edit
snapshot IDs or the journal except through Drizzle generation.

### Step 4: Adapt test factories, not production compatibility

Replace direct refresh-row setup with one helper that creates a valid first-class
test session and generation-zero token. Replace Push registration fixtures with an
authenticated session ID. Do not keep an overload accepting the legacy signature;
tests must exercise the new contract.

### Step 5: Prove migration from zero

Use a disposable database only:

```bash
docker compose exec -T postgres psql -U postgres -d postgres \
  -c 'drop database if exists delivery_session_migration_test with (force)'
docker compose exec -T postgres psql -U postgres -d postgres \
  -c 'create database delivery_session_migration_test'
DATABASE_URL=postgres://postgres:postgres@localhost:5432/delivery_session_migration_test \
  pnpm --filter @delivery/api db:migrate
DATABASE_URL=postgres://postgres:postgres@localhost:5432/delivery_session_migration_test \
  pnpm --filter @delivery/api exec vitest run test/session-schema.test.ts
docker compose exec -T postgres psql -U postgres -d postgres \
  -c 'drop database delivery_session_migration_test with (force)'
```

Expected: all migrations apply exactly once; invariant tests pass; disposable DB is
removed. Do not point `DATABASE_URL` at `delivery`, Neon, or staging.

### Step 6: Verify and commit

```bash
pnpm --filter @delivery/api exec vitest run \
  test/session-schema.test.ts \
  test/auth.service.test.ts \
  test/security-session.service.test.ts \
  test/push.service.test.ts \
  test/push-device-concurrency.test.ts
pnpm --filter @delivery/api typecheck
git diff --check
```

Record actual migration proof and counts, then commit:

```bash
git add apps/api/src/db/schema/auth-sessions.ts \
  apps/api/src/db/schema/session-step-up-grants.ts \
  apps/api/src/db/schema/refresh-tokens.ts apps/api/src/db/schema/push.ts \
  apps/api/src/db/schema/index.ts \
  apps/api/drizzle/0051_secure_session_lifecycle.sql \
  apps/api/drizzle/meta/0051_snapshot.json apps/api/drizzle/meta/_journal.json \
  apps/api/test/session-schema.test.ts apps/api/test/helpers/test-db.ts \
  apps/api/test/auth.routes.test.ts apps/api/test/auth.service.test.ts \
  apps/api/test/password-recovery.service.test.ts \
  apps/api/test/registration.service.test.ts \
  apps/api/test/security-session.service.test.ts \
  apps/api/test/customer-push-producers.test.ts \
  apps/api/test/handoff-completion.service.test.ts \
  apps/api/test/order-cancellation-locking.test.ts \
  apps/api/test/payment-operation.service.test.ts \
  apps/api/test/payment-reconciliation.test.ts \
  apps/api/test/push-device-concurrency.test.ts \
  apps/api/test/push-events.test.ts apps/api/test/push-outbox-dispatch.test.ts \
  apps/api/test/push.service.test.ts apps/api/test/store.service.test.ts \
  docs/tasks.md
git commit -m "feat(auth): persist secure sessions"
```

Before committing, inspect `git diff --cached --name-only` and unstage any unrelated
test file. The broad `apps/api/test` path is allowed only for fixtures genuinely
adapted to the new mandatory session contract.

---

## Task 3: Transactional session issuance, rotation, caps, replay, and step-up

**Files:**

- Modify: `apps/api/src/lib/tokens.ts`
- Rewrite session portions: `apps/api/src/services/auth.service.ts`
- Rewrite: `apps/api/src/services/security-session.service.ts`
- Create: `apps/api/src/services/session-lifecycle.service.ts`
- Create: `apps/api/src/services/session-step-up.service.ts`
- Modify: `apps/api/src/middleware/auth.ts`
- Modify: `apps/api/src/services/registration.service.ts`
- Modify: `apps/api/src/env.ts`
- Modify: `apps/api/test/tokens.test.ts`
- Modify: `apps/api/test/auth.service.test.ts`
- Modify: `apps/api/test/security-session.service.test.ts`
- Create: `apps/api/test/session-lifecycle.service.test.ts`
- Create: `apps/api/test/session-step-up.service.test.ts`
- Modify: `apps/api/test/registration.service.test.ts`
- Modify: `docs/tasks.md`

### Step 1: Add failing lifecycle tests

Test with controlled `now` and, for races, independent database clients:

- five-minute JWT expiry and `sid` equal to `auth_sessions.id`;
- role/client matrix rejection before insertion;
- exact role policies and fixed absolute expiry across several rotations;
- idle expiry advances on successful refresh but is capped by absolute expiry;
- Admin idle equals its 12-hour absolute expiry;
- successful login creates generation zero and one active session;
- a valid pre-existing cookie family is revoked as `REAUTHENTICATED` only after new
  credentials are proven and new session creation commits;
- failed login/session insertion does not revoke the prior family;
- deterministic least-active cap eviction and Push/grant disablement rollback if
  insertion fails;
- concurrent logins cannot exceed 5/1/3/2 by role;
- only one concurrent refresh claims a generation;
- consumed use at `usedAt + <=5s` returns `REFRESH_CONCURRENT` without mutation;
- consumed use after five seconds revokes exactly its family;
- lost response leaves no raw-token recovery path and the current unconsumed
  successor remains the only valid credential;
- absolute/idle/revoked/wrong-client/account/Store failures preserve generic errors
  and current error precedence;
- step-up hashes token, binds session/user/purpose/version, expires after five
  minutes, is single-use, and rejects cross-purpose/session/user use;
- recent-auth bypass works only for ten minutes.

### Step 2: Replace sliding token helpers

- Set access TTL to five minutes.
- Keep 32 random bytes for refresh and step-up raw values.
- Return `accessExpiresAt` from the exact signing timestamp, not by decoding a JWT.
- Remove `refreshExpiry(now)` as a sliding policy helper. Successors receive the
  parent `absoluteExpiresAt`.
- Keep SHA-256 base64url hashing and constant-time-equivalent comparisons where raw
  secret equality is required.

### Step 3: Implement one session creation primitive

`createBrowserSessionInTx` must receive an already authenticated/locked user,
trusted `clientKind`, normalized device metadata, JWT secret, request ID, and one
captured `now`. It must:

1. enforce role/client;
2. lock the user row;
3. calculate immutable absolute and current idle expiry;
4. generate session UUID, refresh, and CSRF values;
5. lock active sessions and evict only as many as required using the approved order;
6. disable evicted sessions' Push devices and grants;
7. append allowlisted evidence;
8. insert session and generation-zero refresh hash; and
9. sign the access token before return.

Return raw refresh/CSRF only to the route-level cookie writer; no general DTO type
may expose them as JSON.

### Step 4: Implement rotation as one transaction

Lock token and parent session. Validate user, client, role, Store, idle, absolute,
revocation, token version, generation, and CSRF hash before claiming. Capture `now`
once. Claim with compare-and-set, insert `generation + 1`, update activity/idle, and
sign access. On consumed-token collision, classify from persisted `usedAt`; do not
revoke inside the grace window. On replay outside it, call the central family
revocation primitive in the same transaction and append evidence.

Do not catch a uniqueness conflict and pretend rotation succeeded. Do not issue a
replacement before commit. Do not save raw replacement material for retries.

### Step 5: Make live principal session-first

`resolveLivePrincipal` must use one SQL statement to validate the user and exact
`auth_sessions` row identified by JWT `sid`, including client-compatible active,
idle, and absolute state. Preserve current precedence: missing user, account state,
role/version, Store security, then session validity. Return `sessionId`,
`clientKind`, `authenticatedAt`, and existing principal fields; remove dependence on
“any live refresh row”. No write occurs on an ordinary authenticated read.

### Step 6: Implement central revocation primitives

Provide transaction-aware operations for family, selected sessions, and all user
sessions. Every path sets a reason once, disables bound Push, invalidates grants,
and appends safe evidence. All-user revocation increments `users.tokenVersion` once.
Family-only revocation does not invalidate unrelated access JWTs.

### Step 7: Implement password step-up safely

Use the existing PBKDF2 verification/dummy behavior. Fetch a credential snapshot,
perform expensive verification outside a transaction, then lock and compare the
provider hash/session/user version before inserting a hashed grant. Never call HIBP
for step-up. Add an authenticated per-session/user failed-attempt rate limit using
the existing PostgreSQL rate limiter and `RATE_LIMIT_HMAC_SECRET`; return sanitized
`429` with `Retry-After`. Success must not reveal whether another provider exists.

### Step 8: Verify and commit

```bash
pnpm --filter @delivery/api exec vitest run \
  test/tokens.test.ts \
  test/auth.service.test.ts \
  test/security-session.service.test.ts \
  test/session-lifecycle.service.test.ts \
  test/session-step-up.service.test.ts \
  test/registration.service.test.ts
pnpm --filter @delivery/api typecheck
pnpm lint -- apps/api/src/lib/tokens.ts \
  apps/api/src/services/auth.service.ts \
  apps/api/src/services/security-session.service.ts \
  apps/api/src/services/session-lifecycle.service.ts \
  apps/api/src/services/session-step-up.service.ts
git diff --check
```

Commit:

```bash
git add apps/api/src/lib/tokens.ts \
  apps/api/src/services/auth.service.ts \
  apps/api/src/services/security-session.service.ts \
  apps/api/src/services/session-lifecycle.service.ts \
  apps/api/src/services/session-step-up.service.ts \
  apps/api/src/services/registration.service.ts \
  apps/api/src/middleware/auth.ts apps/api/src/env.ts \
  apps/api/test/tokens.test.ts apps/api/test/auth.service.test.ts \
  apps/api/test/security-session.service.test.ts \
  apps/api/test/session-lifecycle.service.test.ts \
  apps/api/test/session-step-up.service.test.ts \
  apps/api/test/registration.service.test.ts docs/tasks.md
git commit -m "feat(auth): enforce session lifecycle"
```

---

## Task 4: Cookie/CSRF boundary, private RPC entrypoints, and same-origin gateways

**Files:**

- Create: `apps/api/src/security/browser-session.ts`
- Create: `apps/api/src/security/session-cookie.ts`
- Create: `apps/api/src/browser-entrypoints.ts`
- Refactor: `apps/api/src/app.ts`
- Modify: `apps/api/src/index.ts`
- Modify: `apps/api/src/env.ts`
- Modify: `apps/api/src/routes/auth.ts`
- Modify: `apps/api/src/middleware/security-baseline.ts`
- Modify: `apps/api/src/security/auth-abuse.ts`
- Create: `apps/api/test/session-cookie.test.ts`
- Create: `apps/api/test/browser-session-boundary.test.ts`
- Create: `apps/api/test/browser-entrypoints.test.ts`
- Modify: `apps/api/test/auth.routes.test.ts`
- Create: `apps/web/src/worker.ts`
- Create: `apps/driver/src/worker.ts`
- Create: `apps/web/src/worker.test.ts`
- Create: `apps/driver/src/worker.test.ts`
- Modify: `apps/web/wrangler.jsonc`
- Modify: `apps/driver/wrangler.jsonc`
- Modify: `apps/web/vite.config.ts`
- Modify: `apps/web/.env.example`
- Modify: `apps/web/.env.staging.example`
- Modify: `apps/driver/vite.config.ts`
- Modify: `apps/driver/.env.example`
- Modify: `apps/driver/.env.staging.example`
- Modify: `apps/web/package.json`
- Modify: `apps/web/tsconfig.json`
- Modify: `apps/driver/package.json`
- Modify: `apps/driver/tsconfig.json`
- Create: `apps/web/worker-configuration.d.ts`
- Create: `apps/driver/worker-configuration.d.ts`
- Modify: `docs/tasks.md`

### Step 1: Write failing cookie and boundary tests

Cover:

- exact cookie names/flags, no `Domain`, bounded expiry, and deletion;
- Web and Driver cookies coexist on localhost and cannot substitute for each other;
- duplicate, malformed, decoded-noncanonical, oversized cookies fail closed;
- missing/mismatched CSRF, explicit cross-site Fetch Metadata, wrong Origin, invalid
  Referer fallback, and corrupt session CSRF never rotate;
- corrupt CSRF state with a valid family revokes that family and clears both cookies;
- login/registration/recovery require trusted transport and exact origin but do not
  require a pre-existing CSRF cookie;
- default public API and forged headers cannot create/refresh/manage a session in
  staging/production;
- local header works only with `APP_ENV=local`, exact `http://localhost:5173` Web or
  `http://localhost:5174` Driver Origin, and the matching fixed client kind;
- Web entrypoint refuses Driver session creation; Driver entrypoint refuses
  Customer/Store/Admin;
- gateway rewrites only `/api` paths, streams bodies, preserves multiple
  `Set-Cookie`, and sanitizes RPC failures;
- non-API assets use `ASSETS` and are not proxied to API.

### Step 2: Implement strict cookie/origin primitives

Centralize parsing, serialization, clear, CSRF hashing, exact origin/referer, and
Fetch Metadata validation. Capture all same-name cookies before choosing a value;
never use a first-match parser that ignores duplicates. Bound cookie/header sizes.
Use `crypto.subtle` hashing and compare hashes, never raw CSRF database values.

For browser session responses, append distinct `Set-Cookie` headers and
`Cache-Control: no-store`. For `REFRESH_CONCURRENT`, append no cookie header at all.
For a generic invalid/expired session, clear only the cookies belonging to the
trusted client kind.

### Step 3: Build three app instances from one route factory

Refactor `apps/api/src/app.ts` to export a factory that registers the existing
middleware/routes once per app instance and injects optional trusted
`browserClientKind` into Hono variables. Export:

- public `app` with no trusted browser kind;
- Web browser app fixed to `WEB`;
- Driver browser app fixed to `DRIVER_WEB`.

Named classes in `browser-entrypoints.ts` extend `WorkerEntrypoint<Env>` and call the
matching app. Export those named classes from `index.ts` while retaining the current
default `fetch` and `scheduled` export. Do not communicate trusted kind through an
HTTP header.

The local Vite exception may map one stripped local proxy header to a client kind
only after exact `APP_ENV` and Origin checks. Any such header in named RPC or
staging/production is discarded and ignored.

### Step 4: Convert auth routes to cookie transport

- Gate every `/auth/*` operation behind trusted browser context, including
  registration, verification, recovery, password setup, login, refresh, `/me`, and
  session management. The future native transport is not added here.
- Login and Customer verification set refresh+CSRF cookies and return only the
  frozen JSON contract.
- Driver verification remains pending approval and sets no session cookie.
- Refresh validates origin/Fetch Metadata/cookie/header, accepts exact `{}`, and
  rotates.
- Logout requires access auth plus the current cookie/CSRF, durably revokes, then
  clears cookies. A DB failure returns `503` without falsely clearing a confirmed
  server session.
- Rate-limit refresh by a hash derived internally from the raw cookie; never log or
  expose the cookie.
- Add `X-CSRF-Token` and `X-Session-Step-Up` to precise CORS header configuration;
  do not use wildcard credentialed CORS.

### Step 5: Add Web and Driver gateway Workers

Each `src/worker.ts` has a tiny `fetch`:

1. if the normalized path is `/api` or begins `/api/`, construct a relative API
   request with exactly one prefix removal and call `env.API.fetch`;
2. strip any inbound trusted/local transport headers before forwarding;
3. preserve method, cookies, request stream, response stream, status, headers, and
   all `Set-Cookie` values;
4. catch binding/unavailable errors and return generic no-store `502`/`503` JSON;
5. otherwise return `env.ASSETS.fetch(request)`.

Do not buffer upload bodies or accept absolute proxy targets.

Configure both Wrangler files with module `main`, `ASSETS`, selective
`run_worker_first: ["/api", "/api/*"]`, and non-inherited `services` repeated in
`env.staging`:

- Web base: service `delivery-api`, entrypoint `WebBrowserApi`;
- Web staging: service `delivery-api-staging`, entrypoint `WebBrowserApi`;
- Driver base: service `delivery-api`, entrypoint `DriverBrowserApi`;
- Driver staging: service `delivery-api-staging`, entrypoint `DriverBrowserApi`.

Keep exact Worker names and SPA fallback. Service Bindings have no separate shared
secret and no HMAC is added.

### Step 6: Add the local Vite proxy

Both Vite configs proxy `/api` to `http://localhost:8787`, preserve the browser's
original Origin, remove the `/api` prefix once, and add the fixed local client header
server-side. Web fixes `WEB`; Driver fixes `DRIVER_WEB`. Remove the staging build
requirement for `VITE_API_URL`; Driver keeps its unrelated `VITE_PUBLIC_WEB_URL`.
Remove `VITE_API_URL` only from the tracked example files. Do not edit the user's
tracked-but-dirty `.env.development` or ignored `.env.staging.local`; unused legacy
values there are harmless and remain user-owned.

Add `cf-typegen` scripts and generate frontend Worker binding types. Do not edit
ignored environment files. Include each generated `worker-configuration.d.ts` in
that app's `tsconfig.json` so module Worker code is typechecked without adding global
Worker types to browser-only source by accident.

### Step 7: Verify and commit

```bash
pnpm --filter @delivery/api exec vitest run \
  test/session-cookie.test.ts \
  test/browser-session-boundary.test.ts \
  test/browser-entrypoints.test.ts \
  test/auth.routes.test.ts
pnpm --filter @delivery/web exec vitest run src/worker.test.ts
pnpm --filter @delivery/driver exec vitest run src/worker.test.ts
pnpm --filter @delivery/api cf-typegen
pnpm --filter @delivery/web cf-typegen
pnpm --filter @delivery/driver cf-typegen
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/web typecheck
pnpm --filter @delivery/driver typecheck
pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
pnpm --dir apps/web exec wrangler deploy --env staging --dry-run
pnpm --dir apps/driver exec wrangler deploy --env staging --dry-run
git diff --check
```

Expected: named entrypoints and service bindings appear in dry-run output; existing
R2/Hyperdrive/Images bindings do not drift; no deploy occurs. Commit:

```bash
git add apps/api/src/security/browser-session.ts \
  apps/api/src/security/session-cookie.ts \
  apps/api/src/security/auth-abuse.ts \
  apps/api/src/browser-entrypoints.ts apps/api/src/app.ts apps/api/src/index.ts \
  apps/api/src/env.ts apps/api/src/routes/auth.ts \
  apps/api/src/middleware/security-baseline.ts \
  apps/api/test/session-cookie.test.ts \
  apps/api/test/browser-session-boundary.test.ts \
  apps/api/test/browser-entrypoints.test.ts apps/api/test/auth.routes.test.ts \
  apps/api/worker-configuration.d.ts \
  apps/web/src/worker.ts apps/web/src/worker.test.ts apps/web/wrangler.jsonc \
  apps/web/vite.config.ts apps/web/.env.example apps/web/.env.staging.example \
  apps/web/package.json apps/web/tsconfig.json \
  apps/web/worker-configuration.d.ts \
  apps/driver/src/worker.ts apps/driver/src/worker.test.ts apps/driver/wrangler.jsonc \
  apps/driver/vite.config.ts apps/driver/.env.example \
  apps/driver/.env.staging.example apps/driver/package.json apps/driver/tsconfig.json \
  apps/driver/worker-configuration.d.ts \
  docs/tasks.md
git commit -m "feat(auth): add same-origin session gateway"
```

Review the staged list and include only files changed by this task.

---

## Task 5: Session management, sensitive changes, Push ownership, alerts, cleanup

**Files:**

- Modify: `apps/api/src/routes/auth.ts`
- Create: `apps/api/src/services/session-management.service.ts`
- Create: `apps/api/src/services/session-alert.service.ts`
- Modify: `apps/api/src/services/password-recovery.service.ts`
- Modify: `apps/api/src/services/store.service.ts`
- Modify: `apps/api/src/services/security-session.service.ts`
- Modify relevant account status routes/services:
  `apps/api/src/routes/admin-drivers.ts`, `apps/api/src/routes/admin-stores.ts`
- Modify: `apps/api/src/routes/push.ts`
- Modify: `apps/api/src/push/device.service.ts`
- Modify: `apps/api/src/push/enqueue.service.ts`
- Modify: `apps/api/src/services/identity-audit.service.ts`
- Modify: `apps/api/src/services/identity-cleanup.service.ts`
- Modify: `apps/api/src/email/types.ts`
- Modify: `apps/api/src/email/templates.ts`
- Modify: `apps/api/src/email/outbox.service.ts`
- Modify: `packages/shared/src/push-events.ts`
- Modify: `packages/shared/src/push-events.test.ts`
- Modify: `apps/api/src/index.ts`
- Create: `apps/api/test/session-management.routes.test.ts`
- Create: `apps/api/test/session-alert.service.test.ts`
- Create: `apps/api/test/session-cleanup.test.ts`
- Modify existing password/status/Push/email/cron tests
- Modify: `docs/tasks.md`

### Step 1: Write failing operation and failure tests

Cover:

- security snapshot exposes only the caller's active sessions and allowlisted own
  events, marks current session, and contains no raw UA/IP/hash/token;
- stale auth receives `428`; valid purpose grant authorizes once; wrong/expired/
  consumed/cross-session grant fails;
- revoke-one is atomic, non-enumerating for unknown/cross-user/already-revoked, and
  cannot be used to bypass current-session logout semantics;
- logout-all includes current, increments version once, disables all Push, clears
  cookies only after commit, and handles DB failure honestly;
- authenticated password change verifies current password outside the lock, applies
  existing structural/HIBP warning policy to the new password, CAS-checks the
  credential, revokes all old families, increments version, inserts one replacement
  current session, and returns new cookies/access only after commit;
- password reset revokes all sessions and Push and requires login;
- Driver block, Store suspension/closure, role/security linkage changes use the
  central all-session primitive; ordinary phone/profile edits do not revoke;
- Push registration binds `auth.sessionId`; re-registration moves the same
  installation to the new current session safely; revoking one family cannot disable
  another family's device;
- replay/cap/sensitive change append durable safe event and enqueue generic security
  Push to remaining active devices plus best-effort email;
- email/Push failure never rolls back revocation and never claims delivery;
- cleanup respects 5-minute grants, refresh `absolute+7d`, closed sessions 30d,
  events 90d; live rows and dependencies survive; bounded stage failure does not
  block later cron stages.

### Step 2: Implement the security snapshot and mutations

`GET /auth/security` returns active sessions plus a bounded recent event list (50
maximum, newest first) and `recentAuthenticationUntil`. Device labels are already
normalized. Do not expose revocation internals for other sessions.

For revoke-one/all, validate CSRF first, then recent auth/grant, then perform the
mutation and consume the grant in the same transaction. Current session uses
`/auth/logout`; `DELETE` of current returns a generic conflict directing the client
to logout without changing state.

### Step 3: Add authenticated password change

Use `assertPasswordMayBeSet` and the same dismissible 409 warning contract from
`SEC-PASSWORD-01`. Current-password verification also satisfies the recent-auth
proof; do not require a second password prompt or HIBP for the current password.
Hash the new password outside the transaction. Under lock, compare the verified old
provider hash, update it, revoke all sessions/version, and create a replacement with
the same trusted client/device metadata. If any step fails, the old password and old
sessions remain coherent.

After success, the frontend must re-register the current Push installation under the
replacement session. It is acceptable for Push to be briefly disabled; it is not
acceptable to keep a device bound to a revoked session.

### Step 4: Centralize sensitive revocation call sites

Replace direct `refresh_tokens` updates in password recovery, Driver blocking, Store
security changes, and equivalent current call sites with the central primitive.
Do not revoke on Customer phone/name, Store catalog/profile presentation, or other
ordinary edits. Register future email/role/ownership mutations to call the same
primitive rather than adding speculative endpoints now.

### Step 5: Add safe alerts

- Extend the strict identity-event allowlist with session creation/revocation,
  cap eviction, replay, step-up outcome, and sensitive-change outcomes.
- Metadata is limited to categorical `clientKind`, `revocationReason`, `purpose`,
  and `failureClass`; update exact-field validation.
- Make `appendIdentityEvent` return the inserted event UUID (existing callers may
  ignore it). For a security alert, that durable UUID is the Push occurrence,
  `SECURITY_EVENT` reference, email dedupe subject, and safe UI cursor; do not use a
  raw token/session hash as an event key.
- Add `SECURITY_EVENT` to `PUSH_REFERENCE_KINDS`, `security` to refresh topics,
  `/seguranca` to allowed paths, and `SECURITY` to tag groups. Add one generic Push
  kind `ACCOUNT_SECURITY_ALERT` for
  `CUSTOMER_WEB`, `STORE_WEB`, `DRIVER_WEB`, and `ADMIN_WEB`, linking only to
  `/seguranca` and using a session/security-event UUID reference.
- Add `SECURITY_ALERT_NOTICE` email copy with no device, IP, location, raw reason, or
  provider detail. Deduplicate by durable security-event ID.
- Disable affected devices before enqueue so an alert is sent only to remaining
  active sessions.

### Step 6: Add bounded cleanup stage

Extend the existing isolated identity cleanup, or add one adjacent session cleanup
service if separation is clearer. Delete in dependency order and bounded batches;
use owner/age predicates in each delete, not an unguarded read-then-delete loop.
Integrate as one isolated cron try/catch and log aggregate counts only.

Because refresh rows retain a foreign key to their family, an early-revoked session
must not be deleted while refresh hashes are still inside the `absolute + 7 days`
forensic window. Session cleanup therefore requires both: at least 30 days since
revocation/expiry and no retained refresh child. This may retain an early-revoked
Customer session slightly longer than 30 days, which is the safe resolution of the
two approved retention guarantees.

### Step 7: Verify and commit

```bash
pnpm --filter @delivery/shared exec vitest run src/push-events.test.ts
pnpm --filter @delivery/api exec vitest run \
  test/session-management.routes.test.ts \
  test/session-alert.service.test.ts \
  test/session-cleanup.test.ts \
  test/password-recovery.service.test.ts \
  test/security-session.service.test.ts \
  test/push-devices.routes.test.ts \
  test/push-device-concurrency.test.ts \
  test/push-events.test.ts \
  test/identity-audit.test.ts \
  test/identity-cleanup.test.ts \
  test/email-outbox.test.ts \
  test/cron.test.ts \
  test/store.service.test.ts \
  test/admin-drivers.routes.test.ts \
  test/admin-stores.routes.test.ts
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/shared typecheck
git diff --check
```

```bash
git add apps/api/src/routes/auth.ts \
  apps/api/src/services/session-management.service.ts \
  apps/api/src/services/session-alert.service.ts \
  apps/api/src/services/password-recovery.service.ts \
  apps/api/src/services/store.service.ts \
  apps/api/src/services/security-session.service.ts \
  apps/api/src/routes/admin-drivers.ts apps/api/src/routes/admin-stores.ts \
  apps/api/src/routes/push.ts apps/api/src/push/device.service.ts \
  apps/api/src/push/enqueue.service.ts \
  apps/api/src/services/identity-audit.service.ts \
  apps/api/src/services/identity-cleanup.service.ts \
  apps/api/src/email/types.ts apps/api/src/email/templates.ts \
  apps/api/src/email/outbox.service.ts apps/api/src/index.ts \
  packages/shared/src/push-events.ts packages/shared/src/push-events.test.ts \
  apps/api/test/session-management.routes.test.ts \
  apps/api/test/session-alert.service.test.ts \
  apps/api/test/session-cleanup.test.ts \
  apps/api/test/password-recovery.service.test.ts \
  apps/api/test/security-session.service.test.ts \
  apps/api/test/push-devices.routes.test.ts \
  apps/api/test/push-device-concurrency.test.ts apps/api/test/push-events.test.ts \
  apps/api/test/identity-audit.test.ts apps/api/test/identity-cleanup.test.ts \
  apps/api/test/email-outbox.test.ts apps/api/test/email-templates.test.ts \
  apps/api/test/cron.test.ts apps/api/test/store.service.test.ts \
  apps/api/test/admin-drivers.routes.test.ts apps/api/test/admin-stores.routes.test.ts \
  docs/tasks.md
git commit -m "feat(auth): manage and revoke sessions"
```

Again inspect the staged file list; do not absorb unrelated application work.

---

## Task 6: Memory-only frontend transport and deterministic multi-tab refresh

**Files:**

- Create: `packages/shared/src/browser-session-coordinator.ts`
- Create: `packages/shared/src/browser-session-coordinator.test.ts`
- Modify: `packages/shared/src/index.ts`
- Modify: `apps/web/src/lib/api.ts`
- Modify: `apps/web/src/lib/api.test.ts`
- Modify: `apps/web/src/stores/auth.ts`
- Modify: `apps/web/src/stores/auth.test.ts`
- Modify: `apps/web/src/main.ts`
- Modify: `apps/web/src/lib/push.ts`
- Modify: `apps/web/src/lib/push.test.ts`
- Modify: `apps/web/src/router/guard.test.ts`
- Modify: `apps/web/src/views/CheckoutView.test.ts`
- Modify: `apps/web/src/views/LoginView.test.ts`
- Modify: `apps/web/src/views/VerifyEmailView.test.ts`
- Modify: `apps/driver/src/lib/api.ts`
- Modify: `apps/driver/src/lib/api.test.ts`
- Modify: `apps/driver/src/stores/auth.ts`
- Modify: `apps/driver/src/stores/auth.test.ts`
- Modify: `apps/driver/src/main.ts`
- Modify: `apps/driver/src/lib/push.ts`
- Modify: `apps/driver/src/lib/push.test.ts`
- Modify: `apps/driver/src/views/LoginView.test.ts`
- Modify: `docs/tasks.md`

### Step 1: Write failing browser-state tests

Test both apps and the shared coordinator for:

- unconditional removal of only `delivery.auth` and `delivery.driver.auth` on
  startup, even if malformed; no access/refresh/step-up is written to any storage;
- verification timing and Push installation IDs remain allowed and do not contain
  auth credentials;
- relative `/api` base with no `VITE_API_URL` fallback;
- startup refresh restores user/access before router guards run;
- missing cookie becomes anonymous without repeated refresh;
- one in-flight refresh per tab and one Web Lock refresh owner where available;
- `BroadcastChannel` uses separate Web/Driver channel names and propagates
  refreshed in-memory access state, login, logout, and revocation without storage;
- unsupported Web Locks/BroadcastChannel falls back to backend collision handling;
- `409 REFRESH_CONCURRENT` waits a bounded interval for another tab's success, then
  retries refresh exactly once; it does not clear state immediately;
- replay/expired/revoked/CSRF failures clear memory and broadcast logout without a
  loop;
- ordinary protected request retries exactly once after successful refresh;
- simultaneous protected 401s share one refresh;
- CSRF header is read from the correct readable cookie for session mutations;
- password-change success replaces memory state and causes Push re-registration.

### Step 2: Implement the shared coordinator

Build a small factory configured with:

- channel/lock names;
- callbacks to read/write in-memory session state;
- refresh request callback;
- bounded clock/timer dependencies for tests.

Use a per-tab promise. When available, acquire a Web Lock before refresh and recheck
whether another tab already broadcast newer session state. Broadcast only the
minimal session response and categorical state; never refresh/CSRF/step-up tokens.
Close the channel on teardown/test reset. Do not add leader election, IndexedDB, or a
background service worker refresh.

### Step 3: Rewrite API clients

- Base is exactly `/api` in browser code.
- Access JWT comes from memory and remains a bearer header.
- `credentials: include` remains so host cookies reach the gateway.
- Attach `X-CSRF-Token` only to relevant session/security mutations and obtain it
  from the client-specific cookie through a strict duplicate-aware frontend parser.
- Attach `X-Session-Step-Up` only for the intended operation and keep it in local
  component/store memory until consumed/expired.
- Preserve empty JSON normalization for mutation routes.
- Do not retry `/auth/*` automatically except the explicit bounded
  `REFRESH_CONCURRENT` flow.

### Step 4: Rewrite auth stores and startup

State contains user, access token, access expiry, restoration status, and existing
memory-only setup/recovery state; remove `refreshToken`, `Persisted`, `load`, and
`persist`. Login/confirmation set memory only. Refresh sends `{}`. Logout distinguishes
confirmed server revocation from an explicit local abandon action.

Initialize Pinia, erase legacy auth storage, wire API, await one restore attempt, then
install/resolve the router and mount. This prevents an authenticated reload from
briefly redirecting to login.

Driver store rejects any non-Driver session. Web store rejects Driver sessions.

### Step 5: Verify and commit

```bash
pnpm --filter @delivery/shared exec vitest run src/browser-session-coordinator.test.ts
pnpm --filter @delivery/web exec vitest run \
  src/lib/api.test.ts \
  src/stores/auth.test.ts \
  src/router/guard.test.ts \
  src/lib/push.test.ts \
  src/views/CheckoutView.test.ts \
  src/views/LoginView.test.ts \
  src/views/RegisterView.test.ts \
  src/views/VerifyEmailView.test.ts \
  src/views/RecoveryViews.test.ts \
  src/views/InitialPasswordSetupView.test.ts
pnpm --filter @delivery/driver exec vitest run \
  src/lib/api.test.ts \
  src/stores/auth.test.ts \
  src/lib/push.test.ts \
  src/views/LoginView.test.ts \
  src/views/RegisterView.test.ts \
  src/views/VerifyEmailView.test.ts
pnpm --filter @delivery/shared typecheck
pnpm --filter @delivery/web typecheck
pnpm --filter @delivery/driver typecheck
rg -n "refreshToken|delivery\.auth|delivery\.driver\.auth" \
  apps/web/src apps/driver/src packages/shared/src
git diff --check
```

Expected `rg`: only deliberate legacy-key removal/tests and backend/shared test
assertions; no browser session response/state containing `refreshToken`. Commit:

```bash
git add packages/shared/src/browser-session-coordinator.ts \
  packages/shared/src/browser-session-coordinator.test.ts packages/shared/src/index.ts \
  apps/web/src/lib/api.ts apps/web/src/lib/api.test.ts \
  apps/web/src/stores/auth.ts apps/web/src/stores/auth.test.ts \
  apps/web/src/main.ts apps/web/src/lib/push.ts apps/web/src/lib/push.test.ts \
  apps/web/src/router/guard.test.ts apps/web/src/views/CheckoutView.test.ts \
  apps/web/src/views/LoginView.test.ts apps/web/src/views/VerifyEmailView.test.ts \
  apps/driver/src/lib/api.ts apps/driver/src/lib/api.test.ts \
  apps/driver/src/stores/auth.ts apps/driver/src/stores/auth.test.ts \
  apps/driver/src/main.ts apps/driver/src/lib/push.ts apps/driver/src/lib/push.test.ts \
  apps/driver/src/views/LoginView.test.ts docs/tasks.md
git commit -m "feat(auth): keep browser sessions in memory"
```

---

## Task 7: Minimal accessible session/security UI

**Files:**

- Create: `apps/web/src/views/SecuritySessionsView.vue`
- Create: `apps/web/src/views/SecuritySessionsView.test.ts`
- Modify: `apps/web/src/router/index.ts`
- Modify: `apps/web/src/views/CustomerProfileView.vue`
- Modify: `apps/web/src/views/store/StoreLayout.vue`
- Modify: `apps/web/src/views/store/StoreLayout.test.ts`
- Modify: `apps/web/src/views/admin/AdminLayout.vue`
- Create: `apps/driver/src/views/SecuritySessionsView.vue`
- Create: `apps/driver/src/views/SecuritySessionsView.test.ts`
- Modify: `apps/driver/src/router/index.ts`
- Modify: `apps/driver/src/components/DriverLayout.vue`
- Modify: `apps/driver/src/components/DriverLayout.test.ts`
- Modify: `docs/tasks.md`

### Step 1: Write failing UI tests

Cover:

- authenticated route access and role guards;
- current device marker and safe categorical metadata;
- no revoke-other button on current row; current logout remains normal logout;
- revoke another session, logout-all, and change password;
- stale recent auth opens an accessible current-password prompt, obtains a
  purpose-bound grant, retries once, and clears the grant after use/edit/expiry;
- non-enumerating `204` updates the list without claiming another account existed;
- `409 REFRESH_CONCURRENT`, revoked/expired session, `503` durable revocation failure,
  and password risk warning have distinct actionable messages;
- password-risk warning offers “Escolher outra senha” and “Usar mesmo assim” and
  clears acceptance when the password changes;
- generic recent security alerts display no sensitive metadata;
- keyboard focus, labels, status text, disabled/loading states, and no double submit.

### Step 2: Implement one Web security page and one Driver page

Add Web `/seguranca` with `requiresAuth`, usable by Customer, Store, and Admin. Link
from Customer profile, Store layout, and Admin layout. Add Driver `/seguranca` under
the protected layout and link it from navigation.

Use plain existing styling. Do not add a design system, modal library, icons,
fingerprinting, geolocation, “trusted device”, or session rename. A native
`<dialog>` or inline form is acceptable if accessible in tests.

Security snapshot is loaded once on entry and refreshed after a mutation. Do not
poll it. Push/focus refresh may be added later through existing generic mechanisms,
but is not required here.

### Step 3: Verify and commit

```bash
pnpm --filter @delivery/web exec vitest run \
  src/views/SecuritySessionsView.test.ts \
  src/views/store/StoreLayout.test.ts \
  src/router/guard.test.ts
pnpm --filter @delivery/driver exec vitest run \
  src/views/SecuritySessionsView.test.ts \
  src/components/DriverLayout.test.ts
pnpm --filter @delivery/web typecheck
pnpm --filter @delivery/driver typecheck
pnpm --filter @delivery/web build
pnpm --filter @delivery/driver build
git diff --check
```

Commit:

```bash
git add apps/web/src/views/SecuritySessionsView.vue \
  apps/web/src/views/SecuritySessionsView.test.ts apps/web/src/router/index.ts \
  apps/web/src/views/CustomerProfileView.vue \
  apps/web/src/views/store/StoreLayout.vue \
  apps/web/src/views/store/StoreLayout.test.ts \
  apps/web/src/views/admin/AdminLayout.vue \
  apps/driver/src/views/SecuritySessionsView.vue \
  apps/driver/src/views/SecuritySessionsView.test.ts \
  apps/driver/src/router/index.ts apps/driver/src/components/DriverLayout.vue \
  apps/driver/src/components/DriverLayout.test.ts docs/tasks.md
git commit -m "feat(auth): add session security views"
```

---

## Task 8: Security review, complete verification, and ledger closure boundary

**Files:**

- Modify: `docs/tasks.md`
- Modify only if evidence finds a defect: files already named by Tasks 1–7

### Step 1: Run targeted adversarial review

Search the entire repository, not only changed files:

```bash
rg -n "refreshToken|localStorage|sessionStorage|IndexedDB|Set-Cookie|X-CSRF|X-Session-Step-Up" \
  apps packages
rg -n "console\.(log|error|warn)|logger" apps/api/src | rg -i "token|cookie|csrf|password|user.?agent|session"
rg -n "VITE_API_URL|http://localhost:8787" apps/web apps/driver
rg -n "X-Delivery-(Trusted|Local)-Client|browserClientKind" apps/api apps/web apps/driver
```

Manually prove:

- every remaining browser storage use is non-auth state or ephemeral verification
  timing;
- no raw secret is logged/serialized;
- public headers cannot set trusted client kind;
- all session mutations perform CSRF before state change;
- service failures do not produce false logout/revocation success;
- Push registration cannot omit/cross a session;
- every direct refresh insertion uses generation and fixed absolute expiry;
- all sensitive call sites use the central revocation primitive.

Add focused regressions for any discovered gap before changing implementation.

### Step 2: Re-run migration from zero

Repeat the disposable `delivery_session_migration_test` sequence from Task 2 after
all code is complete. Also run migrations a second time against the same disposable
DB and expect a no-op success before dropping it.

### Step 3: Run the complete local gate

Use `superpowers:verification-before-completion`, then run sequentially (not against
the same test DB in parallel):

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm --filter @delivery/web build:staging
pnpm --filter @delivery/driver build:staging
pnpm --filter @delivery/api cf-typegen
pnpm --filter @delivery/web cf-typegen
pnpm --filter @delivery/driver cf-typegen
pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
pnpm --dir apps/web exec wrangler deploy --env staging --dry-run
pnpm --dir apps/driver exec wrangler deploy --env staging --dry-run
git diff --check
git status --short
```

Expected: every command passes; only intentional ledger evidence remains before the
final documentation commit; dry-runs show the two named API entrypoints and correct
frontend Service Bindings without external mutation.

### Step 4: Run sanitized local browser smoke

With the disposable/local database migrated and demo seed applied, use Web and
Driver local origins. Do not record credentials/cookies/tokens in evidence.

1. Inspect Application Storage before login: legacy auth keys absent.
2. Login Customer on Web; response JSON has no refresh token; refresh cookie is
   HttpOnly/Strict/Secure; access exists only in memory.
3. Reload: session restores before guard redirect.
4. Open two tabs, wait/force access expiry, trigger simultaneous protected calls:
   one rotation succeeds, collision stays logged in, no family revocation.
5. List sessions, create up to/exceed Customer cap, verify deterministic oldest
   eviction and generic security alert.
6. Revoke another session after stale-auth prompt; target loses API access and Push.
7. Logout current and logout-all; verify durable state before UI claims success.
8. Change password: other sessions close, current family is replaced, old password
   fails, current Push can re-register.
9. Password recovery: every session closes and new login is required.
10. Login Driver in one browser, then another: first is evicted because cap is one.
11. Confirm Web and Driver localhost cookies are distinct despite ports.
12. Send direct auth requests to the public app test entrypoint with forged headers:
    all browser session operations are rejected.

Save only statuses, counts, cookie attribute names/flags, and categorical outcomes.
Never save cookie values, JWTs, grants, password values, emails, IPs, or provider
bodies.

### Step 5: Update the ledger honestly

Record:

- commit IDs for Tasks 1–7;
- migration-from-zero and second-run result;
- exact API/Shared/Web/Driver test counts;
- typecheck/lint/build/dry-run results;
- sanitized local smoke outcomes;
- remaining authorized staging evidence.

Set `SEC-SESSIONS-01` to `PARTIAL`, not `DONE`, because deploy/migration/staging
multi-browser smoke remain external and unauthorized. Mark it `DONE` only after a
later explicitly authorized staging rollout proves all acceptance criteria.

Commit documentation:

```bash
git add docs/tasks.md
git commit -m "docs(security): record session verification"
```

Then use `superpowers:requesting-code-review`. Correct only verified findings with a
failing regression test first, rerun the relevant focused gate and the full final
gate, and add a separate corrective commit. Do not merge or deploy; report the
branch, commits, evidence, and remaining external steps to the user.

---

## 2. Staging rollout (future, separately authorized)

This section is an execution boundary, not authorization.

When the user later authorizes staging mutation:

1. verify a clean reviewed branch and green current dry-runs;
2. reset/migrate disposable staging only as explicitly approved;
3. deploy API first so named entrypoints exist;
4. deploy Web and Driver gateways immediately afterward;
5. confirm public `/health`, catalog/media/webhooks remain reachable;
6. confirm direct public `/auth/login`, `/auth/refresh`, and session management are
   rejected;
7. smoke Web and Driver cookies/reload/multi-tab/replay/caps/password reset in
   Chromium and Firefox-class browsers;
8. verify revoked-session Push stops and other sessions continue;
9. review sanitized Worker logs and aggregate cleanup metrics;
10. only then mark `SEC-SESSIONS-01` `DONE` and consider local merge when the user
    selects it. Never push unless separately requested.

Rollback must revert frontend gateways and API as one coordinated release. It must
not re-enable JSON refresh tokens or persistent browser bearer storage. Because the
database is disposable and compatibility is explicitly rejected, the safe fallback
is maintenance/login unavailable until the secure triplet is restored, not the old
insecure transport.

---

## 3. Final self-review checklist for the implementing agent

Before claiming the branch ready:

- [ ] Every acceptance criterion in the governing design maps to an automated test
      or named manual/staging evidence item.
- [ ] No `TODO`, `FIXME`, placeholder secret, compatibility overload, or “similar to”
      implementation instruction remains.
- [ ] No new raw IP, location, full UA, fingerprint, token, hash, cookie, password,
      or provider body reaches logs/events/UI.
- [ ] Direct public browser session operations fail even with forged headers/origin.
- [ ] Cookies are host-only `__Host-*`, Web/Driver-distinct, Strict, Secure, and
      refresh is HttpOnly.
- [ ] The five-second collision path cannot mint, mutate cookie, or revoke.
- [ ] Replay revokes one family; password reset/logout-all revoke all.
- [ ] Driver can have exactly one active session under concurrent login.
- [ ] Push registration/revocation is session-bound.
- [ ] Migration from zero and idempotent second migration pass.
- [ ] Main worktree, ignored environments/HARs, staging, providers, and production
      were not mutated.
