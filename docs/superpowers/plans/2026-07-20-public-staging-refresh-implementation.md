# Public test staging refresh implementation plan

> **Task:** `STAGING-REFRESH-01` in `docs/tasks.md` is authoritative.
> Execute inline in the isolated `feat/public-staging-refresh` worktree. No push.

## Goal

Promote current `main` to the three existing staging Workers, replace the old
Cloudflare Access boundary with explicitly public test access, rebuild the
disposable Neon database through the current migration, and align ignored staging
configuration with the already working local test configuration.

## Boundaries and invariants

- This is public **test staging**, not production or a public beta claim.
- Exact Worker names/hostnames and disabled preview URLs remain unchanged.
- Secret values enter only ignored files, hidden stdin, provider dashboards, or
  secret bindings. They are never printed, committed, or recorded as evidence.
- Use Mercado Pago sandbox/test credentials. The first smoke may use only cash.
- Preserve exact credentialed CORS for the Web and Driver staging origins.
- Keep Turnstile, application JWT/RBAC, upload validation, webhook authentication,
  rate limits, and tenant authorization enabled. Removing Access removes only the
  outer Cloudflare identity prompt.
- The staging database and demo data are disposable. Production remains blocked.
- Reapply the least-privilege runtime grants after all migrations; the Worker must
  connect through Hyperdrive as `delivo_app_staging`, never the owner.
- Do not modify or commit user-owned `.env.development`, `.dev.vars`, HAR files,
  provider credentials, or local service-account JSON.

## Task 1 — Repository and ignored staging configuration

1. Remove the empty base `EMAIL_ALLOWED_RECIPIENTS` Wrangler var so a staging
   secret of the same name cannot be shadowed and the dry-run warning disappears.
2. Fill the ignored Web and Driver `.env.staging.local` files from their working
   local-development counterparts, retaining exact staging URLs and setting
   `VITE_DISABLE_POLLING=false`.
3. Fill non-secret staging API vars from current local test configuration:
   Firebase project ID and Mercado Pago sandbox public/application/account IDs,
   with `MP_LIVE_MODE=false`. Do not place credentials under `vars`.
4. Run frontend staging builds, API type generation/typecheck, all three Wrangler
   dry-runs, and `git diff --check`.

## Task 2 — Disposable Neon refresh and least privilege

1. Obtain/use only the current direct owner connection (never a pooler URL).
2. Destructively recreate the disposable `neondb` schema/database state, migrate
   from `0000` through the current repository migration, and seed demo data.
3. Recreate or reset `delivo_app_staging` with an independent random credential,
   force `NOINHERIT` and safe role attributes, then run
   `grant-staging-runtime.sql` and `verify-staging-runtime.sql` as the owner.
4. Update Hyperdrive only if the runtime credential changed. Verify direct host,
   runtime user, TLS required, limit five, and cache disabled without printing a
   password.

## Task 3 — Secret synchronization and public Cloudflare boundary

1. Copy every required local test secret to API staging through Wrangler hidden
   stdin: JWT/rate-limit/auth/handoff/password secrets, Resend, Turnstile,
   Firebase service account, Mercado Pago token/webhook secret/test payer, and the
   owner-only email allowlist. Record names only.
2. Remove the `delivery-staging` Access application/routes covering the three
   exact staging hostnames. Do not create a Bypass policy: the intended result is
   no Access application on these hosts.
3. Verify unauthenticated requests reach the Workers instead of returning an
   Access redirect/challenge. API `/health` should be public; protected API routes
   must still require application authentication.

## Task 4 — Deploy, seed, and proportional smoke

1. Run repository `typecheck`, `lint`, `test`, `build`, both staging frontend
   builds, all three staging dry-runs, and diff checks.
2. Deploy API first, then Web and Driver, all with `--env staging`. Record source
   commit and Worker version IDs only.
3. Seed fixed demo identities only after the current schema and API secrets are
   ready. Never record the demo emails/passwords in tracked evidence.
4. Smoke public landing pages, health, unknown-origin CORS denial, login/RBAC,
   cash order lifecycle, store/driver/customer push fallback, cancellation,
   handoff, canonical image upload/R2 retrieval, cron, and sanitized logs.
5. Keep Mercado Pago sandbox webhook/payment smoke as follow-up if cash-only smoke
   is chosen for this deployment.

## Verification and closure

Update `docs/tasks.md` and the staging runbook with sanitized PASS/FAIL evidence.
`DONE` requires current migrations, least privilege, public reachability, exact
CORS, three current Worker versions, and the proportional smoke. If provider or
dashboard actions remain, mark `PARTIAL`; never claim production readiness.
