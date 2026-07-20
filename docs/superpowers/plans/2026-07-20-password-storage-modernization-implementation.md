# Password Storage Modernization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> `superpowers:executing-plans` to implement this plan task-by-task, inline. Do
> not dispatch subagents. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** replace the development-only PBKDF2/100k password boundary with a
Workers-compatible, peppered, versioned PBKDF2 baseline; keep password creation
usable when HIBP is unavailable; and warn users before accepting a known-risk
password.

**Architecture:** password storage remains on Web Crypto, using PBKDF2-HMAC-SHA-256
at 600,000 iterations, a random per-password salt, and an HMAC-SHA-256 post-hash
pepper held only as `PASSWORD_PEPPER_V1`. A separate best-effort Pwned Passwords
adapter assesses new passwords through the HIBP range API; local/HIBP matches produce
an explicit, overridable warning and external failures fail open. All credential
creation paths share this boundary, while login performs one constant-work verify,
then a race-safe compare-and-set rehash when parameters are upgraded.

**Tech Stack:** TypeScript 6, Hono 4, Vue 3, Vitest 4, Web Crypto, Cloudflare
Workers/Wrangler, PostgreSQL/Drizzle, Have I Been Pwned Pwned Passwords range API.

## Global Constraints

- Work on an isolated worktree and branch such as `feat/password-modernization`.
  Do not push or deploy.
- Follow local TDD: write the focused failing test, prove RED for the intended
  reason, implement the minimum coherent change, review the diff, run the focused
  suite, then commit before the next task.
- Do not backfill, migrate, or accept the current `pbkdf2$100000$...` format. The
  disposable database will be reset before manual validation.
- Do not add a database migration: existing `password_hash text` columns can store
  the new format.
- Never commit or print a password, pepper, complete SHA-1, SHA-1 prefix/suffix,
  HIBP response, JWT, reset/setup ticket, verification code, email, or provider body.
- `PASSWORD_PEPPER_V1` is a secret, never a Wrangler `vars` value. It is a base64url
  encoding of exactly 32 random bytes. Missing/malformed pepper fails password
  hashing and verification closed with a sanitized `503` at HTTP boundaries.
- The stored format is exactly
  `pwd$v1$pbkdf2-sha256$<iterations>$p1$<saltB64url>$<macB64url>`.
- Production parameters are fixed in source: PBKDF2-HMAC-SHA-256, 600,000 current
  and minimum accepted iterations, 2,000,000 maximum accepted iterations, 16-byte
  random salt, 32-byte PBKDF2 output, and 32-byte HMAC-SHA-256 output.
- Apply Unicode NFC before length validation, HIBP assessment, hashing, and login
  verification. Never trim or case-fold the password used for hashing.
- Count password length by Unicode code points. CUSTOMER remains 8–128 code points;
  DRIVER, STORE, and ADMIN remain 15–128. Do not impose composition rules or
  periodic expiry.
- Local common-password and HIBP matches are warnings, not prohibitions. Length and
  malformed-input failures remain mandatory and cannot be acknowledged away.
- The acknowledgement is the explicit request boolean `acceptPasswordRisk`; absent
  means `false`. It is ephemeral and is never persisted with the password.
- HIBP uses only `GET https://api.pwnedpasswords.com/range/<first-five-SHA1-hex>`,
  `Add-Padding: true`, an honest `User-Agent`, a 3,000 ms deadline, no retry, and no
  API key. Only the normalized password's first five SHA-1 hex characters leave the
  Worker. SHA-1 is never used for password storage.
- Any HIBP transport, timeout, non-200, oversize, malformed, or parsing failure is
  `UNAVAILABLE` and fails open. Log only `{ provider: 'HIBP_PWNED_PASSWORDS',
  failureClass }`; never log status bodies or hash material.
- A valid HIBP suffix match with count greater than zero produces a warning. Do not
  expose or persist the count.
- Do not query HIBP during login. Existing-account availability must not depend on
  HIBP.
- The registration warning consumes the first Turnstile token. A retry after explicit
  acknowledgement must reset the widget and obtain a new token before submission.
- Test suites use an explicitly injected low-cost hash configuration. They must not
  weaken production constants. Dedicated primitive/benchmark coverage exercises the
  real 600,000-iteration configuration.
- Keep the task proportional to 5,000–10,000 monthly orders: no Queue, KV/cache,
  downloaded HIBP corpus, password-history table, breach-count storage, generic
  provider framework, background rehash job, or new identity architecture.
- Preserve ignored user env files. Add only safe templates and instructions; never
  invent or commit a real pepper.

## Current Behavior and Root Cause

- `apps/api/src/lib/password.ts` stores `pbkdf2$100000$...` with no pepper or
  explicit algorithm/pepper version.
- CUSTOMER registration and recovery allow eight characters; privileged roles use
  fifteen. The approved product decision keeps this distinction.
- `packages/shared/src/password-policy.ts` hard-blocks a very small local list. The
  approved behavior is instead a warning that the user may explicitly accept.
- No HIBP assessment exists.
- Login uses a fixed 100k dummy hash for unknown/missing providers, but it has no
  version-aware result or race-safe rehash.
- Password hashing is called directly by registration, recovery, Store activation,
  ADMIN bootstrap, demo seed, and test fixtures. Updating only login would create
  incompatible credentials.

## Approved Product and Security Decisions

1. Use a versioned `PASSWORD_PEPPER_V1`; no legacy/backfill compatibility is needed.
2. Use PBKDF2-HMAC-SHA-256/600k through native Workers Web Crypto. A benchmark must
   show the hash remains below the OWASP one-second general guideline; otherwise stop
   and report rather than silently lowering the work factor.
3. CUSTOMER remains at eight characters to reduce conversion/reset friction. All
   privileged roles remain at fifteen.
4. Use the free HIBP Pwned Passwords API with k-anonymity and padding.
5. HIBP is best-effort and fail-open. A third-party outage must not block account use.
6. Every valid local/HIBP risk match is an overridable warning, including count `> 0`.
7. Use a simple explicit boolean acknowledgement, not a signed acknowledgement token.

## External References

- NIST password verifier requirements and blocklist guidance:
  <https://pages.nist.gov/800-63-4/sp800-63b/authenticators/>
- OWASP password storage, peppering, work factors, and PBKDF2/600k:
  <https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html>
- Cloudflare Workers Web Crypto:
  <https://developers.cloudflare.com/workers/runtime-apis/web-crypto/>
- Cloudflare Workers CPU limits:
  <https://developers.cloudflare.com/workers/platform/limits/>
- HIBP Pwned Passwords range/padding contract:
  <https://haveibeenpwned.com/API/V3#PwnedPasswords>

## Public and Internal Interfaces

Implement these contracts exactly unless compilation reveals an existing naming
collision. If a collision exists, stop and report before choosing a different public
name.

```ts
// packages/shared/src/password-policy.ts
export type PasswordRole = 'CUSTOMER' | 'DRIVER' | 'STORE' | 'ADMIN'
export type PasswordStructureIssue =
  | 'PASSWORD_INVALID_UNICODE'
  | 'PASSWORD_TOO_SHORT'
  | 'PASSWORD_TOO_LONG'
export const PASSWORD_MAX_LENGTH = 128
export function normalizePassword(password: string): string
export function passwordCodePointLength(password: string): number
export function passwordMinLength(role: PasswordRole): 8 | 15
export function passwordStructureIssue(
  password: string,
  role: PasswordRole,
): PasswordStructureIssue | null
export function isLocallyKnownPassword(password: string): boolean
```

`normalizePassword` returns NFC and never trims. `isLocallyKnownPassword` compares an
NFKC/lowercase risk-only view against the existing versioned local set; it does not
change the value that is hashed. Reject unpaired UTF-16 surrogates as
`PASSWORD_INVALID_UNICODE` before normalization/encoding so different malformed JS
strings cannot collapse to the same UTF-8 replacement character.

```ts
// apps/api/src/security/password-config.ts
export type PasswordHashConfig = Readonly<{
  pepperVersion: 'p1'
  pepper: Uint8Array
  currentIterations: number
  minimumAcceptedIterations: number
  maximumAcceptedIterations: number
}>

export class PasswordConfigurationError extends Error {}
export function resolvePasswordHashConfig(value: string | undefined): PasswordHashConfig
```

Tests construct a typed low-cost `PasswordHashConfig` only in
`apps/api/test/helpers/test-db.ts`; no test-config factory ships in production code.
Production iteration values are not env-tunable.

```ts
// apps/api/src/lib/password.ts
export type PasswordVerification = Readonly<{
  valid: boolean
  needsRehash: boolean
}>

export function hashPassword(
  password: string,
  config: PasswordHashConfig,
): Promise<string>

export function verifyPassword(
  password: string,
  stored: string,
  config: PasswordHashConfig,
): Promise<PasswordVerification>

export function performDummyPasswordVerification(
  password: string,
  config: PasswordHashConfig,
): Promise<void>
```

The primitive derives PBKDF2 from NFC UTF-8 password bytes and the random salt, then
stores `HMAC-SHA-256(pepper, pbkdf2Output)`. Verification uses Web Crypto HMAC
verification against the stored MAC. A malformed/unsupported hash performs the dummy
PBKDF2 path before returning `{ valid: false, needsRehash: false }` so malformed rows
do not create a cheap timing path. `needsRehash` is true only for a valid supported
hash whose iteration count is below `config.currentIterations`; never downgrade a
higher valid count.

```ts
// apps/api/src/security/pwned-passwords.ts
export type PasswordRisk = 'NONE' | 'KNOWN_LOCAL' | 'PWNED' | 'UNAVAILABLE'
export type PasswordRiskFailureClass =
  | 'TIMEOUT'
  | 'NETWORK'
  | 'HTTP'
  | 'OVERSIZE'
  | 'MALFORMED'

export interface PasswordRiskChecker {
  assess(password: string): Promise<PasswordRisk>
}

export class PwnedPasswordsChecker implements PasswordRiskChecker {
  constructor(options?: { fetch?: typeof fetch; timeoutMs?: number })
  assess(password: string): Promise<PasswordRisk>
}

export type PasswordSecurityContext = Readonly<{
  hash: PasswordHashConfig
  riskChecker: PasswordRiskChecker
}>

export class PasswordPolicyError extends Error {
  readonly code: 'PASSWORD_POLICY_REJECTED' | 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED'
}

export function assertPasswordMayBeSet(input: {
  password: string
  role: PasswordRole
  acceptPasswordRisk: boolean
  checker: PasswordRiskChecker
}): Promise<{ normalizedPassword: string; acknowledgedRisk: boolean }>
```

`assertPasswordMayBeSet` validates mandatory structure first. When acknowledgement is
already true, it returns the NFC password without another HIBP call. Otherwise, an
exact local or valid HIBP match throws `PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED`.
`UNAVAILABLE` proceeds. This intentionally allows API clients to acknowledge on their
first request: acknowledgement is a product warning, not an authorization boundary.

All password-establishment schemas add:

```ts
acceptPasswordRisk: z.boolean().optional().default(false)
```

HTTP warning contract:

```json
{
  "error": "Esta senha já apareceu em listas de senhas conhecidas. Recomendamos escolher outra.",
  "code": "PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED"
}
```

Use HTTP `409`. Never return the source (`LOCAL`/`HIBP`) or breach count.
Missing/malformed pepper uses HTTP `503`, code `PASSWORD_SECURITY_UNAVAILABLE`, and
the fixed copy `Serviço de senha temporariamente indisponível.`

## Failure Matrix

| Condition | Result | Mutation/external side effect |
|---|---|---|
| Missing/malformed pepper | sanitized `503 PASSWORD_SECURITY_UNAVAILABLE` | no hash, DB mutation, email, or session |
| Too short/long | `400 PASSWORD_POLICY_REJECTED` | no HIBP/hash/DB/email |
| Local/HIBP risk, not acknowledged | `409 PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED` | no credential/pending-registration/outbox/email/session mutation; abuse counters may advance and registration Turnstile was consumed |
| Risk acknowledged | continue | no second HIBP request |
| HIBP timeout/network/non-200 | continue, sanitized warning log | no retry; ordinary hash/mutation continues |
| HIBP oversize/malformed body | continue, sanitized warning log | response body discarded |
| Unknown/missing PASSWORD login | generic `401` after one real dummy derivation | no session |
| Unsupported old `pbkdf2$100000$...` | generic `401` after dummy work | no compatibility path |
| Valid current hash | login normally | no password update |
| Valid supported lower-cost new-format hash | compute current hash, CAS update | issue session only if credential snapshot still matches |
| Concurrent reset during login | generic `401`; stale login loses | never overwrite reset; no session from old password |

---

### Task 1: Versioned peppered password primitive and benchmark

**Files:**
- Create: `apps/api/src/security/password-config.ts`
- Create: `apps/api/scripts/benchmark-password.ts`
- Modify: `apps/api/src/lib/password.ts`
- Modify: `apps/api/src/env.ts`
- Modify: `apps/api/.dev.vars.example`
- Modify: `apps/api/.env.example`
- Modify: `apps/api/package.json`
- Modify: `apps/api/test/password.test.ts`

**Interfaces:** produces `PasswordHashConfig`, `resolvePasswordHashConfig`,
`hashPassword`, `verifyPassword`, and `performDummyPasswordVerification` exactly as
defined above. Later tasks must not bypass them.

- [ ] **Step 1: Add failing configuration and primitive tests.** Cover exact 32-byte
  base64url pepper acceptance; missing, padded, malformed, 31-byte, and 33-byte
  rejection; exact stored format; 16-byte salt; random salt uniqueness; correct/wrong
  password; NFC-equivalent login; spaces preserved; malformed field count/alphabet/
  length; iteration below minimum/above maximum; unknown algorithm/version/pepper;
  `needsRehash`; no downgrade; and a spy proving malformed hashes still execute one
  derivation-equivalent dummy path.

- [ ] **Step 2: Run RED.**

  ```bash
  pnpm --filter @delivery/api test -- password.test.ts
  ```

  Expected: fail because the new config module, signatures, format, and result type do
  not exist. Do not accept failures caused only by a broken test database.

- [ ] **Step 3: Implement the config and primitive.** Use only Web Crypto and
  `crypto.getRandomValues`; do not add a hashing dependency. Parsing must reject extra
  fields, non-canonical base64url, wrong decoded lengths, non-integer/exponential/
  signed iterations, and unsupported identifiers before selecting safe bounded
  parameters. Invalid stored input still executes `performDummyPasswordVerification`.

- [ ] **Step 4: Add the secret contract.** Add `PASSWORD_PEPPER_V1: string` to `Env`;
  add blank/documented placeholders to templates only. Do not add it to Wrangler
  `vars`, generated public configuration, frontend env, or an actual tracked value.

- [ ] **Step 5: Add and run a non-CI benchmark script.** Add
  `"benchmark:password": "tsx scripts/benchmark-password.ts"`. The script uses an
  ephemeral random pepper, warms up twice, measures 10 sequential real-parameter
  hashes and 10 verifies, and prints only sample count plus median/p95 milliseconds.
  It must exit nonzero when either p95 is `>= 1000 ms`. It must never print the pepper,
  password, salt, hash, or individual samples.

  ```bash
  pnpm --filter @delivery/api benchmark:password
  ```

  Expected: `password_benchmark=PASS iterations=600000 ...`, with hash and verify p95
  below 1,000 ms. If it fails, stop the task and report; do not lower 600,000.

- [ ] **Step 6: Run focused verification and review the diff.**

  ```bash
  pnpm --filter @delivery/api test -- password.test.ts
  pnpm --filter @delivery/api typecheck
  git diff --check
  ```

- [x] **Step 7: Commit.**

  ```bash
  git add apps/api/src/security/password-config.ts apps/api/src/lib/password.ts \
    apps/api/scripts/benchmark-password.ts apps/api/src/env.ts \
    apps/api/.dev.vars.example apps/api/.env.example apps/api/package.json \
    apps/api/test/password.test.ts
  git commit -m "feat(security): modernize password hashing"
  ```

### Task 2: Best-effort HIBP assessment and explicit warning contract

**Files:**
- Create: `apps/api/src/security/pwned-passwords.ts`
- Create: `apps/api/test/pwned-passwords.test.ts`
- Modify: `packages/shared/src/password-policy.ts`
- Modify: `packages/shared/src/password-policy.test.ts`
- Modify: `packages/shared/src/auth.schema.ts`
- Modify: `packages/shared/src/auth.schema.test.ts`
- Modify: `apps/api/src/security/http.ts`
- Modify: `apps/api/test/auth.routes.test.ts`

**Interfaces:** produces `PasswordRiskChecker`, `PwnedPasswordsChecker`,
`PasswordSecurityContext`, `PasswordPolicyError`, and `assertPasswordMayBeSet` exactly
as defined above. Produces schema output field `acceptPasswordRisk: boolean` with
default `false` for registration, recovery reset, and initial Store password setup.

- [ ] **Step 1: Rewrite shared policy tests RED.** Preserve the approved role minima,
  enforce code-point counting after NFC, accept spaces/well-formed Unicode, reject
  unpaired surrogates and mandatory length structurally, and classify the existing common list with
  `isLocallyKnownPassword` rather than `passwordStructureIssue`. Add schemas tests for
  absent→false, explicit true/false, and rejection of non-boolean values.

- [ ] **Step 2: Add HIBP adapter tests RED.** Use only injected fetch. Assert the
  SHA-1 of the NFC UTF-8 password is computed locally; URL contains exactly five
  uppercase hex characters; headers include `Add-Padding: true` and an honest fixed
  `User-Agent`; a matching 35-hex suffix with count `>0` is `PWNED`; count `0` and no
  match are `NONE`; CRLF is supported. Assert timeout, thrown fetch, non-200, body over
  128 KiB, more than 1,200 lines, invalid suffix/count, duplicate conflicting suffix,
  or malformed line become `UNAVAILABLE` with one sanitized log and no throw.

- [ ] **Step 3: Add policy orchestration tests RED.** Assert mandatory length performs
  no HIBP call; local/HIBP risk without acknowledgement throws the warning code;
  `acceptPasswordRisk: true` skips the external call and succeeds; `UNAVAILABLE`
  succeeds; returned password is NFC but never trimmed; and neither errors nor logs
  contain raw/hash/prefix/provider body.

- [ ] **Step 4: Run RED.**

  ```bash
  pnpm --filter @delivery/shared test -- password-policy.test.ts auth.schema.test.ts
  pnpm --filter @delivery/api test -- pwned-passwords.test.ts auth.routes.test.ts
  ```

- [ ] **Step 5: Implement the bounded adapter and policy.** Use `AbortController` plus
  `clearTimeout` in `finally`. Read the body with an explicit byte cap before parsing.
  Do not cache prefixes or add retries. Use a dedicated `console.warn` call with only
  provider/failureClass. Add `PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED` (`409`) and
  `PASSWORD_SECURITY_UNAVAILABLE` (`503`) with the exact fixed copies above to the
  centralized HTTP error taxonomy.

- [ ] **Step 6: Expose the warning in OpenAPI route contracts without disclosing
  source/count.** Tests must assert the exact generic body and that the password is
  absent from serialized errors.

- [ ] **Step 7: Run focused verification and commit.**

  ```bash
  pnpm --filter @delivery/shared test -- password-policy.test.ts auth.schema.test.ts
  pnpm --filter @delivery/api test -- pwned-passwords.test.ts auth.routes.test.ts
  pnpm --filter @delivery/shared typecheck
  pnpm --filter @delivery/api typecheck
  git diff --check
  git add packages/shared/src/password-policy.ts packages/shared/src/password-policy.test.ts \
    packages/shared/src/auth.schema.ts packages/shared/src/auth.schema.test.ts \
    apps/api/src/security/pwned-passwords.ts apps/api/src/security/http.ts \
    apps/api/test/pwned-passwords.test.ts apps/api/test/auth.routes.test.ts
  git commit -m "feat(security): warn on compromised passwords"
  ```

### Task 3: Integrate every credential lifecycle and race-safe login rehash

**Files:**
- Modify: `apps/api/src/routes/auth.ts`
- Modify: `apps/api/src/services/auth.service.ts`
- Modify: `apps/api/src/services/registration.service.ts`
- Modify: `apps/api/src/services/password-recovery.service.ts`
- Modify: `apps/api/src/services/account-activation.service.ts`
- Modify: `apps/api/src/services/admin-bootstrap.service.ts`
- Modify: `apps/api/src/db/seed.ts`
- Modify: `apps/api/src/db/demo-seed.ts`
- Modify: `apps/api/test/helpers/test-db.ts`
- Modify: `apps/api/test/auth.service.test.ts`
- Modify: `apps/api/test/registration.service.test.ts`
- Modify: `apps/api/test/password-recovery.service.test.ts`
- Modify: `apps/api/test/account-activation.service.test.ts`
- Modify: `apps/api/test/admin-bootstrap.test.ts`
- Modify: `apps/api/test/admin-drivers.routes.test.ts`
- Modify: `apps/api/test/auth.routes.test.ts`

**Interfaces:** all password creation services consume `PasswordSecurityContext`;
`loginUser` consumes `PasswordHashConfig` separately and never receives the HIBP
checker. Routes resolve the pepper before any account-dependent response.

- [ ] **Step 1: Add lifecycle tests RED.** For registration, recovery reset, Store
  initial setup, and first ADMIN bootstrap, assert: structural rejection before hash;
  warning causes no DB/email/session mutation; acknowledgement succeeds; HIBP
  unavailable succeeds; normalized password verifies; and missing pepper maps to the
  generic 503. Assert registration keeps equivalent behavior for existing/new emails.

- [ ] **Step 2: Add login tests RED.** Assert unknown user, missing PASSWORD provider,
  malformed hash, wrong password, and unsupported old format each execute one bounded
  derivation and return the same generic 401. Assert current hashes do not update.
  Inject a safe test config whose desired iterations exceed the stored new-format
  value and assert successful login performs one CAS rehash. Simulate a concurrent
  reset between verification and credential lock: stale login must return generic 401,
  issue no tokens, and never overwrite the newer hash.

- [ ] **Step 3: Run RED.**

  ```bash
  pnpm --filter @delivery/api test -- auth.service.test.ts registration.service.test.ts \
    password-recovery.service.test.ts account-activation.service.test.ts \
    admin-bootstrap.test.ts auth.routes.test.ts
  ```

- [ ] **Step 4: Thread `PasswordSecurityContext` through creation flows.** The order is
  always: resolve config → validate structure → assess/acknowledge risk → hash outside
  a DB transaction → enter the existing transaction → revalidate role/ticket/state →
  mutate. Never hold a PostgreSQL row lock during PBKDF2 or HIBP I/O. Preserve current
  ticket single-use, session revocation, enumeration resistance, outbox dedupe, and
  transaction behavior.

- [ ] **Step 5: Make login race-safe.** Resolve pepper before querying credentials.
  Verify outside a transaction. For a valid credential, compute a replacement outside
  the transaction only when `needsRehash`. Then transactionally lock the user and
  PASSWORD provider, require the provider ID and hash to equal the verified snapshot,
  re-run account/store eligibility on locked state, apply the replacement only when
  still needed, and issue tokens from the locked `tokenVersion`. A mismatch loses to
  reset/change and returns generic 401. Never verify a password while holding the lock.

- [ ] **Step 6: Handle ADMIN and demo seed deliberately.** `db:seed` requires
  `PASSWORD_PEPPER_V1` and supports `ADMIN_ACCEPT_PASSWORD_RISK=true` only as the
  explicit bootstrap acknowledgement; missing/false receives the sanitized warning
  code. `db:seed:demo` remains local-only and may bypass HIBP/warning because its
  ignored fixture is operator-controlled, but it must require the pepper and use the
  same hash primitive. No production service receives a bypass.

- [ ] **Step 7: Centralize fast test config.** Put one deterministic low-iteration
  `TEST_PASSWORD_HASH_CONFIG`/context in `apps/api/test/helpers/test-db.ts` and update
  test fixtures mechanically. At least `password.test.ts` and the benchmark retain
  real production-parameter coverage. Do not expose test iteration settings through
  runtime env.

- [ ] **Step 8: Run API suites and inspect runtime logs.**

  ```bash
  pnpm --filter @delivery/api test -- auth.service.test.ts registration.service.test.ts \
    password-recovery.service.test.ts account-activation.service.test.ts \
    admin-bootstrap.test.ts auth.routes.test.ts
  pnpm --filter @delivery/api test
  pnpm --filter @delivery/api typecheck
  git diff --check
  ```

  Expected: all pass; no test output contains a password, pepper, SHA-1 material, or
  HIBP response.

- [ ] **Step 9: Commit.** Stage only files intentionally changed by this task.

  ```bash
  git add apps/api/src/routes/auth.ts apps/api/src/services/auth.service.ts \
    apps/api/src/services/registration.service.ts \
    apps/api/src/services/password-recovery.service.ts \
    apps/api/src/services/account-activation.service.ts \
    apps/api/src/services/admin-bootstrap.service.ts apps/api/src/db/seed.ts \
    apps/api/src/db/demo-seed.ts apps/api/test/helpers/test-db.ts \
    apps/api/test/auth.service.test.ts apps/api/test/registration.service.test.ts \
    apps/api/test/password-recovery.service.test.ts \
    apps/api/test/account-activation.service.test.ts \
    apps/api/test/admin-bootstrap.test.ts apps/api/test/admin-drivers.routes.test.ts \
    apps/api/test/auth.routes.test.ts
  git commit -m "fix(auth): secure password lifecycle"
  ```

### Task 4: Add accessible warning UX, finish docs, and run the final gate

**Files:**
- Modify: `apps/web/src/views/RegisterView.vue`
- Modify: `apps/web/src/views/RegisterView.test.ts`
- Modify: `apps/driver/src/views/RegisterView.vue`
- Modify: `apps/driver/src/views/RegisterView.test.ts`
- Modify: `apps/web/src/views/RecoveryResetView.vue`
- Modify: `apps/web/src/views/RecoveryResetView.test.ts`
- Modify: `apps/web/src/views/InitialPasswordSetupView.vue`
- Modify: `apps/web/src/views/InitialPasswordSetupView.test.ts`
- Modify: `apps/web/src/stores/auth.ts`
- Modify: `apps/web/src/stores/auth.test.ts`
- Modify: `apps/web/src/stores/recovery.ts`
- Modify: `apps/web/src/stores/recovery.test.ts`
- Modify: `apps/driver/src/stores/auth.ts`
- Modify: `apps/driver/src/stores/auth.test.ts`
- Modify: `docs/carry-forwards.md`
- Modify: `docs/tasks.md`

**Interfaces:** UI sends `acceptPasswordRisk: false` normally and `true` only after
the explicit warning action. No acceptance state survives navigation/reload.

- [x] **Step 1: Add frontend tests RED.** In each flow, mock the first request as
  `409/PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED`; assert an accessible warning appears
  with “Escolher outra senha” as primary and “Usar mesmo assim” as secondary; ordinary
  navigation/submit does not auto-accept; editing either password field clears the
  acknowledgement; confirmation resubmits the same current password with `true`.
  Registration tests additionally assert Turnstile `reset()` is called, the token is
  cleared, the confirm action remains disabled until a new token arrives, and the
  retry uses that new token. Recovery/setup tickets remain memory-only and unchanged
  across the warning.

- [x] **Step 2: Run RED.**

  ```bash
  pnpm --filter @delivery/web test -- RegisterView.test.ts RecoveryResetView.test.ts \
    InitialPasswordSetupView.test.ts src/stores/auth.test.ts src/stores/recovery.test.ts
  pnpm --filter @delivery/driver test -- RegisterView.test.ts src/stores/auth.test.ts
  ```

- [x] **Step 3: Implement the minimal inline warning UI.** Do not create a generic
  modal framework. Use an `aria-live="polite"` status region, native buttons, keyboard
  focus, and clear copy. Update copy from “senhas comuns não são aceitas” to explain
  that a known-risk password is discouraged but may be used after confirmation.
  Preserve CUSTOMER 8 and privileged 15 minima in both DOM attributes and client
  guards by importing and using shared `normalizePassword` and
  `passwordCodePointLength`. Registration views hold a typed component ref and call
  the already-exposed `TurnstileWidget.reset()`; do not modify the widget component.

- [x] **Step 4: Update security history and ledger.** Mark the old PBKDF2/100k
  carry-forward as superseded by this implementation. Update `SEC-PASSWORD-01` in
  `docs/tasks.md` in the same commit: status `PARTIAL` after automated implementation,
  source commits, benchmark aggregate, tests/gates, and exact remaining manual evidence.
  Do not mark `DONE` until the disposable reset and manual local smoke below pass.

- [x] **Step 5: Run focused frontend suites.**

  ```bash
  pnpm --filter @delivery/web test -- RegisterView.test.ts RecoveryResetView.test.ts \
    InitialPasswordSetupView.test.ts src/stores/auth.test.ts src/stores/recovery.test.ts
  pnpm --filter @delivery/driver test -- RegisterView.test.ts src/stores/auth.test.ts
  ```

- [x] **Step 6: Run the complete gate.** Run serially where suites share PostgreSQL.

  ```bash
  pnpm typecheck
  pnpm lint
  pnpm test
  pnpm build
  pnpm --filter @delivery/api cf-typegen
  pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
  git diff --check
  git status --short
  ```

  Expected: all pass; type generation has no unintended drift; dry-run never prints a
  pepper value; only intentional task files plus pre-existing ignored/user-owned files
  are present.

- [ ] **Step 7: Commit.**

  ```bash
  git add apps/web apps/driver docs/carry-forwards.md docs/tasks.md
  git commit -m "feat(auth): warn before risky passwords"
  ```

## Separately Authorized Local Completion Smoke

Do not run this during implementation without explicit destructive-reset approval.
No real password, email, token, hash, HIBP prefix, or provider body may be recorded.

1. Generate an independent 32-byte base64url pepper into the ignored local API env;
   never paste it into a command argument, tracked file, or evidence.
2. Reset the disposable local DB and reseed using the new pepper.
3. Confirm ordinary CUSTOMER registration (8+), DRIVER registration (15+), Store
   initial setup (15+), ADMIN bootstrap (15+), login, and recovery reset.
4. Use a known compromised test password: confirm the first attempt warns and makes no
   mutation/email; choose another password and succeed.
5. Repeat with a known compromised password and choose “Usar mesmo assim”; for
   registration, verify a new Turnstile token is required and the flow then succeeds.
6. Temporarily simulate HIBP timeout/unavailable through an approved local adapter/test
   mechanism, not DNS/hosts mutation; confirm password creation proceeds and only a
   sanitized failure class is logged.
7. Remove/invalidly format the local pepper and confirm login and password creation fail
   with generic 503 and no account-specific distinction; restore it afterward.
8. Inspect only aggregate DB evidence: every PASSWORD provider uses prefix
   `pwd$v1$pbkdf2-sha256$600000$p1$`; zero rows use `pbkdf2$100000$`; no plaintext or
   risk acknowledgement column exists.
9. Re-run the complete gate and record only PASS/FAIL plus aggregate counts.

After this smoke, update `SEC-PASSWORD-01` to `DONE` in a documentation-only commit.
Staging secret registration/deploy/smoke remains part of `STAGING-REFRESH-01` and does
not block closing the local code task.

## Acceptance Criteria

- [ ] Every non-demo credential is stored only in the exact new peppered/versioned
  format; no old format is accepted.
- [ ] Missing/malformed pepper fails closed before account-dependent behavior.
- [ ] Correct, wrong, unknown, missing-provider, malformed-hash, and unsupported-format
  verification execute bounded constant-work behavior and preserve generic 401s.
- [ ] Login rehash is compare-and-set and cannot overwrite or authenticate through a
  concurrent reset/change.
- [ ] CUSTOMER remains 8–128 code points; DRIVER/STORE/ADMIN remain 15–128; NFC,
  Unicode, spaces, full input, and no-composition behavior are consistent everywhere.
- [ ] Local/HIBP risks warn without mutating; explicit acknowledgement proceeds;
  editing the password clears UI acknowledgement.
- [ ] HIBP sends only the five-character SHA-1 prefix with padding, bounded timeout and
  body; it never participates in login and every failure fails open with sanitized logs.
- [ ] Registration warning cannot reuse a consumed Turnstile token.
- [ ] Registration, recovery, Store setup, ADMIN bootstrap, demo seed, login, and all
  API test fixtures use the intended password boundary.
- [ ] Production constants stay fixed at 600k while tests use explicit fast config;
  focused real-parameter tests and the sanitized benchmark pass.
- [ ] No password, pepper, hash material, HIBP response, or risk count appears in API
  responses, logs, docs, or committed files.
- [ ] Focused suites, full workspace gates, type generation, staging dry-run, and
  `git diff --check` pass; local destructive smoke is separately authorized.

## Explicit Non-Scope

- MFA/passkeys (`SEC-MFA-01`), OAuth, session storage (`SEC-SESSIONS-01`), password
  history, forced periodic rotation, compromised-account detection, email-domain work,
  production/staging deploy, provider infrastructure, and user data backfill.
- Argon2/scrypt/bcrypt/WASM, a downloaded HIBP corpus, HIBP email lookup, API keys,
  caching, Queue/KV, circuit-breaker infrastructure, or background rehash jobs.
- Any change to refresh-token/JWT storage or authorization behavior beyond the targeted
  login credential race.
