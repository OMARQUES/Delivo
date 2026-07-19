# Private Return Evidence Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use
> `superpowers:executing-plans` to implement this plan task-by-task. Use
> `superpowers:test-driven-development` for each behavior change and
> `superpowers:verification-before-completion` before any completion claim. Do not
> create remote resources, deploy, reset a database, or copy/delete legacy objects
> without separate explicit authorization.

**Ledger task:** `SEC-MEDIA-01` in `docs/tasks.md`

**Plan status:** `IMPLEMENTED LOCALLY` — automated gates pass; authorized remote
staging smoke remains pending

**Goal:** move return photos out of the public media trust boundary and provide an
immutable, tenant-authorized, audited, expiring evidence lifecycle.

**Architecture:** public logos/products remain in `BUCKET`. Return evidence moves to a
dedicated private `EVIDENCE_BUCKET` and receives a normalized PostgreSQL record. The
Worker accepts uploads only from the assigned Driver, returns only opaque logical IDs,
and streams bytes after checking the current role, tenant, order state, and expiry.
PostgreSQL stores read/delete audit records and drives a small leased cron cleanup;
there are no presigned URLs, queues, new services, or client-side R2 credentials.

**Tech stack:** TypeScript, Hono, Drizzle/PostgreSQL, Cloudflare Workers/R2 scheduled
handler, Vue 3, Vitest.

## Problem and current behavior

The emergency security control in `apps/api/src/routes/media.ts` correctly rejects
`returns/*`, so return photos are no longer publicly readable. The incomplete parts are:

- `PUT /driver/orders/:id/return-photo` still writes `returns/*` into public `BUCKET`;
- `orders.return_photo_keys` stores raw R2 keys in a JSONB array;
- Driver, Store, and Admin DTOs leak or consume those keys;
- Store/Admin templates construct public `/media/<key>` links that now cannot work;
- there is no role/state-aware evidence read endpoint, access audit, expiry, physical
  deletion retry, or post-deletion audit lifecycle.

This task replaces that incomplete flow. It does not weaken the existing public-media
deny rule while the migration is being implemented.

## Approved product and security decisions

1. Use a separate private R2 binding named `EVIDENCE_BUCKET`.
   - local/base bucket: `delivo-private-evidence`;
   - staging bucket: `delivo-private-evidence-staging`;
   - `BUCKET` remains public-media-only.
2. Deliver bytes only through `GET /return-evidence/:evidenceId` with application
   authentication. Never expose object keys, S3 credentials, presigned URLs, or direct
   R2 URLs.
3. Authorization matrix:
   - assigned `DRIVER`: only while `returnPendingAt != null && returnedAt == null`;
   - owning `STORE`: until the evidence expires or is deleted;
   - active `ADMIN`: any evidence until it expires or is deleted;
   - Customer, anonymous, unrelated Store/Driver, expired, deleted, and unknown IDs:
     generic `404` without revealing whether the evidence exists.
4. Evidence is immutable. There are two lifetime upload slots per return. A mistaken
   upload consumes a slot; users cannot replace or delete evidence.
5. `RETURN_EVIDENCE_RETENTION_DAYS` is configurable, defaults to `90`, and accepts
   only an integer in `[1, 365]`. Invalid configuration fails closed.
   - on upload: `expiresAt = createdAt + retention`;
   - on return confirmation: `expiresAt = returnedAt + retention`;
   - unconfirmed evidence therefore expires after the upload-based period;
   - a future dispute feature may extend expiry to `disputeClosedAt + retention`.
6. No legal hold is needed now because a dispute is expected to resolve in at most 30
   days. Do not build dispute workflow in this task.
7. Audit is separate from business `order_events`. It stores no object key, image
   bytes, IP address, token, request/response payload, or unrelated PII. Audit and the
   evidence tombstone remain for 90 days after physical deletion and are then purged.
8. No backfill or object copy. The database will be reset before validation. Legacy
   public `returns/*` objects remain inaccessible and may be removed only in a later,
   controlled cleanup after the new flow is proven.

## Scope boundaries

### In scope

- schema/migration, bindings, configuration, generated Worker types;
- private upload, normalized safe DTOs, atomic two-slot enforcement;
- authenticated streaming and exact role/state authorization;
- data-minimized read/delete audit;
- leased, idempotent, retrying expiry cleanup and later audit/tombstone purge;
- authenticated thumbnail loading in Driver, Store, and Admin frontends;
- local automated verification and documented staging completion gate.

### Out of scope

- `SEC-UPLOAD-01`: magic-byte inspection, decoder-based validation/re-encoding,
  per-tenant storage quota, and generalized orphan scan;
- changes to public logo/product upload or `/media/logos|products` behavior;
- legal holds, disputes, manual evidence edit/delete, or retention administration UI;
- direct browser-to-R2 upload, AWS SDK, signed URLs, CDN/cache of private evidence;
- legacy JSONB/object backfill or automatic deletion of legacy public objects;
- remote bucket creation, secrets, deploy, staging DB reset, or destructive provider
  actions during implementation;
- unrelated session/auth, privacy DTO, push, or payment refactors.

## Non-negotiable invariants

- Raw R2 keys never cross the service boundary or appear in logs/audit/API DTOs.
- The public media route continues rejecting every `returns/*` path.
- Expiry is enforced on reads immediately; cleanup delay cannot extend access.
- Authorization is evaluated from live database state, not a client claim or cached
  frontend response.
- Unknown and unauthorized evidence are indistinguishable to the caller.
- An audit write failure fails the private read closed.
- A failed physical deletion never removes the DB reference needed to retry.
- R2 deletion is idempotent; a crash after R2 deletion but before DB commit is safe.
- Concurrent uploads cannot exceed two lifetime evidence rows for the same return.
- Cleanup logs contain aggregate counts and bounded failure classes only.
- Existing user-owned ignored environment files and HAR files must not be staged,
  overwritten, printed, or committed.

## Target data model

Create `apps/api/src/db/schema/return-evidence.ts` and export it from the schema index.
Use repository naming and Drizzle conventions; do not invent a generic media framework.

### `return_evidence`

| Column | Contract |
|---|---|
| `id` | UUID primary key, generated by the application or PostgreSQL |
| `order_id` | UUID FK to `orders`, `ON DELETE RESTRICT`, indexed |
| `object_key` | nullable text; unique while non-null; set null only after confirmed deletion |
| `content_type` | allowlisted `image/jpeg`, `image/png`, or `image/webp` |
| `size_bytes` | integer in `1..5 MiB` |
| `created_at` | timezone timestamp, immutable |
| `expires_at` | timezone timestamp, indexed cleanup deadline |
| `deleted_at` | nullable timezone timestamp |
| `delete_attempt_count` | non-negative integer, default `0` |
| `next_delete_attempt_at` | nullable timezone timestamp |
| `delete_lease_owner` | nullable opaque text/UUID |
| `delete_leased_until` | nullable timezone timestamp |
| `last_delete_failure` | nullable bounded failure-class text, never an exception message |

Constraints must distinguish an active row (`object_key` non-null and `deleted_at`
null) from a tombstone (`object_key` null and `deleted_at` non-null). Add indexes for
order projection and due/expired lease claims. Count all rows, including tombstones,
when enforcing the two lifetime upload slots.

### `return_evidence_audit`

| Column | Contract |
|---|---|
| `id` | UUID primary key |
| `evidence_id` | nullable FK to `return_evidence`; used when a record exists |
| `requested_evidence_id` | nullable requested UUID, retained for syntactically valid generic not-found attempts |
| `order_id` | nullable FK to `orders`; use `ON DELETE SET NULL` |
| `actor_user_id` | nullable FK to `users`; use `ON DELETE SET NULL` |
| `actor_role` | `CUSTOMER`, `STORE`, `DRIVER`, `ADMIN`, or `SYSTEM` |
| `action` | `READ` or `DELETE` |
| `result` | `SERVED`, `DENIED`, `NOT_FOUND`, `READ_FAILED`, `DELETED`, `DELETE_FAILED` |
| `request_id` | opaque request correlation UUID/string; not an Access/JWT token |
| `created_at` | timezone timestamp |
| `purge_at` | nullable timestamp; set after object deletion, or immediately for no-record attempts |

Index by evidence, order, and `purge_at`. An authenticated request containing an
invalid UUID still produces a `NOT_FOUND` audit row, but leaves both evidence ID fields
null; never preserve arbitrary attacker-controlled path text. Audit rows linked to a
live object have no purge deadline until deletion. On successful deletion, set existing
linked audits to `deletedAt + 90 days` and insert `DELETED` with that same deadline in
the transaction that creates the tombstone. Purge audit rows before their tombstone.

Do not add a separate table for configurable retention or a queue. Configuration is a
Worker variable and cleanup uses existing PostgreSQL/cron patterns.

## API contracts

Define and reuse a safe descriptor:

```ts
type ReturnEvidenceDescriptor = {
  id: string
  contentType: 'image/jpeg' | 'image/png' | 'image/webp'
  createdAt: string
}
```

The upload response and relevant Driver/Store/Admin order DTOs expose descriptors
under `returnEvidence`; remove `returnPhotoKeys` from schema, services, DTOs, tests,
and UI types. Do not expose `expiresAt`, deletion internals, audit data, or object key.

`GET /return-evidence/:evidenceId` returns the R2 body as a stream with:

- stored allowlisted `Content-Type`;
- `Content-Length` from validated metadata/object size;
- `Content-Disposition: inline` with a fixed safe filename;
- `Cache-Control: private, no-store`;
- `X-Content-Type-Options: nosniff`.

Do not support Range requests in this task; objects are capped at 5 MiB. Error bodies
must follow existing generic API error conventions and must not disclose role, order,
expiry, deletion, or object existence.

## Cleanup algorithm

Use a dedicated `return-evidence-cleanup.service.ts` with the existing PostgreSQL
claim/lease style:

1. Claim at most 50 active rows where `expiresAt <= now`, or where an expired/missing
   deletion lease is recoverable, using `FOR UPDATE SKIP LOCKED`.
2. Before external I/O, persist the attempt increment and a 5-minute lease owned by an
   opaque run ID.
3. Delete the R2 key sequentially (50 maximum is proportional to current volume).
4. Treat R2 delete success, including an already-missing key, as success.
5. In one DB transaction: make the row a tombstone, clear lease/failure fields, update
   linked audit `purgeAt`, and insert the `DELETED` audit result.
6. On failure: retain the key, clear/release the lease, store only a bounded failure
   class, insert `DELETE_FAILED`, and schedule the next attempt using fixed delays
   `1m, 5m, 15m, 1h, 6h`; keep retrying every 6h thereafter.
7. Purge audit rows whose `purgeAt <= now`, then purge tombstones older than the same
   post-deletion 90-day period and no longer referenced by audit.

If the process dies after R2 deletion but before the DB transaction, lease recovery
repeats deletion safely. Never mark deleted before the R2 call succeeds.

## Implementation tasks

### Task 1: Add normalized schema, private binding, and fail-closed configuration

**Files:**

- Create: `apps/api/src/db/schema/return-evidence.ts`
- Create: `apps/api/src/services/return-evidence-config.ts`
- Create: `apps/api/test/return-evidence-config.test.ts`
- Modify: `apps/api/src/db/schema/index.ts`
- Modify: `apps/api/src/db/schema/orders.ts`
- Modify: `apps/api/src/env.ts`
- Modify: `apps/api/wrangler.jsonc`
- Modify: `apps/api/tsconfig.json` only if type generation requires it
- Generate: `apps/api/worker-configuration.d.ts`
- Generate: next Drizzle migration and metadata (expected sequence `0037`)
- Modify: `apps/api/test/helpers/test-db.ts`
- Modify: `docs/tasks.md`

- [ ] **Step 1 — isolated execution preflight.** Use
      `superpowers:using-git-worktrees`; create a feature branch such as
      `feat/private-return-evidence`. Record but do not touch existing ignored env/HAR
      files. Install with frozen lockfile and run the baseline relevant tests.
- [ ] **Step 2 — ledger transition.** In the same commit that begins implementation,
      change `SEC-MEDIA-01` from `READY` to `IN_PROGRESS`, retain the approved decisions,
      and record branch/baseline evidence. This is required by `AGENTS.md`.
- [ ] **Step 3 — write RED config/schema contract tests.** Test the default `90`, valid
      bounds `1` and `365`, whitespace-normalized integer input, and rejection of zero,
      negative, decimal, over-bound, empty-explicit, and nonnumeric values. Test schema
      constraints/unique indexes and that the old JSONB column is absent after migration.
- [ ] **Step 4 — implement the pure resolver.** Keep retention computation in one pure
      function and capture a single `now` per operation. An absent env value defaults to
      90; a present invalid value throws a sanitized configuration error.
- [ ] **Step 5 — add tables and remove `orders.return_photo_keys`.** Implement exactly
      the target model above. Update explicit test cleanup order so audit/evidence are
      truncated before orders/users. No backfill SQL is needed or allowed.
- [ ] **Step 6 — generate, inspect, and test migration.** Run:

      ```bash
      pnpm --dir apps/api exec drizzle-kit generate --name private_return_evidence
      ```

      Inspect the generated SQL and metadata. It must create the new tables/indexes and
      drop only `orders.return_photo_keys`; it must not rewrite unrelated tables or
      attempt to copy legacy keys.
- [ ] **Step 7 — add bindings.** Base/local config binds `EVIDENCE_BUCKET` to
      `delivo-private-evidence`; `env.staging` binds it to
      `delivo-private-evidence-staging`. Add `RETURN_EVIDENCE_RETENTION_DAYS: "90"` to
      base and staging vars. Extend `PlatformBindings`, regenerate types with
      `pnpm --filter @delivery/api cf-typegen`, and never add a production credential.
- [ ] **Step 8 — verify migration from an empty disposable local database.** Run the
      following against the repository's local Docker PostgreSQL. The database name is
      fixed and disposable; verify it is not the active application database before
      executing. This must not reset `delivery`:

      ```bash
      VERIFY_DB=delivery_sec_media_verify
      docker compose exec -T postgres psql -U postgres -d postgres \
        -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS $VERIFY_DB WITH (FORCE)"
      docker compose exec -T postgres psql -U postgres -d postgres \
        -v ON_ERROR_STOP=1 -c "CREATE DATABASE $VERIFY_DB"
      DATABASE_URL="postgresql://postgres:postgres@localhost:5432/$VERIFY_DB" \
        pnpm --filter @delivery/api db:migrate
      docker compose exec -T postgres psql -U postgres -d "$VERIFY_DB" \
        -v ON_ERROR_STOP=1 -c '\\d+ return_evidence'
      docker compose exec -T postgres psql -U postgres -d "$VERIFY_DB" \
        -v ON_ERROR_STOP=1 -c '\\d+ return_evidence_audit'
      docker compose exec -T postgres psql -U postgres -d "$VERIFY_DB" \
        -v ON_ERROR_STOP=1 -Atc \
        "select count(*) from information_schema.columns where table_name='orders' and column_name='return_photo_keys'"
      docker compose exec -T postgres psql -U postgres -d postgres \
        -v ON_ERROR_STOP=1 -c "DROP DATABASE $VERIFY_DB WITH (FORCE)"
      unset VERIFY_DB
      ```

      Expected final column count is `0`. If an earlier command fails, clean up only
      `delivery_sec_media_verify` manually. Do not reset the user's main local DB.
- [ ] **Step 9 — run focused tests/typecheck and commit.** Expected commit:
      `build(security): add private evidence storage`.

### Task 2: Move uploads and projections to immutable private evidence

**Files:**

- Modify: `apps/api/src/routes/driver.ts`
- Modify: `apps/api/src/services/return.service.ts`
- Modify: `apps/api/src/services/driver-delivery.dto.ts`
- Modify: `apps/api/src/services/order.service.ts`
- Modify: any explicit Store/Admin projection that still spreads the legacy field
- Modify: `apps/api/test/returns.routes.test.ts`
- Modify: `apps/api/test/authorization-matrix.routes.test.ts`
- Modify: affected service/DTO tests

- [ ] **Step 1 — write RED upload/projection tests.** Cover successful upload into only
      `EVIDENCE_BUCKET`; raw-key absence; safe descriptor shape; wrong Driver; nonpending
      return; third lifetime photo; two concurrent uploads competing for the last slot;
      DB attach failure cleanup; bucket failure; and public `BUCKET` never called.
- [ ] **Step 2 — preserve cheap checks.** Authentication, role, assignment, pending
      return state, rate limit, declared MIME allowlist, and the 5 MiB streaming/body
      limit remain before expensive storage work according to existing route patterns.
      Do not claim `SEC-UPLOAD-01` content validation is solved.
- [ ] **Step 3 — write privately.** Generate a logical evidence UUID and internal key
      `returns/<evidence-id>.<validated-extension>`. Put bytes only in
      `EVIDENCE_BUCKET`; attach stored `contentType`, `sizeBytes`, and upload-derived
      expiry. Return only the descriptor.
- [ ] **Step 4 — enforce atomic lifetime slots.** In one transaction, lock the order,
      recheck assigned Driver and pending-return state, count all evidence records for
      that order, and insert only when count is below two. This must serialize the
      race; a simple pre-count outside the transaction is not acceptable.
- [ ] **Step 5 — compensate failed attachment.** If the insert/transaction loses after
      R2 put, delete that new object best-effort and return the existing sanitized error.
      Never log its key. A process crash orphan remains explicitly under
      `SEC-UPLOAD-01`.
- [ ] **Step 6 — update return confirmation.** In the same transaction that first sets
      `returnedAt`, set active evidence `expiresAt = returnedAt + configured retention`.
      An idempotent repeat must not keep extending expiry.
- [ ] **Step 7 — replace projections.** Remove raw keys and row spreads that leak
      evidence internals. Driver, Store, and Admin receive only descriptor arrays. Derive
      counts from normalized rows. Avoid N+1 queries by loading descriptors for the
      returned order IDs in one query and grouping in memory.
- [ ] **Step 8 — focused tests and commit.** Run return, authorization, DTO, order, and
      driver route suites. Expected commit:
      `fix(security): privatize return evidence uploads`.

### Task 3: Add authenticated streaming and data-minimized access audit

**Files:**

- Create: `apps/api/src/routes/return-evidence.ts`
- Create: `apps/api/src/services/return-evidence.service.ts`
- Create: `apps/api/test/return-evidence.routes.test.ts`
- Modify: `apps/api/src/app.ts`
- Modify: `apps/api/test/media.test.ts`
- Modify: `apps/api/test/authorization-matrix.routes.test.ts`

- [ ] **Step 1 — write the complete RED matrix.** Test assigned pending Driver,
      unrelated Driver, Driver after confirmation, owning Store, unrelated Store,
      active Admin, Customer, anonymous, invalid UUID, unknown UUID, expired row,
      tombstone, missing R2 object, R2 exception, and audit insert failure. Assert the
      negative external response is indistinguishable and no negative case reads R2.
- [ ] **Step 2 — resolve live authorization.** Query evidence plus only the order fields
      required for authorization (`driverId`, `storeId`, `returnPendingAt`, `returnedAt`).
      Use the middleware's live principal. Do not accept order/store/driver identifiers
      from query parameters or the client.
- [ ] **Step 3 — audit before release.** For every authenticated attempt insert exactly
      one READ result. If no record exists, record only requested logical ID, actor,
      request ID, `NOT_FOUND`, and `purgeAt = now + 90 days`. If authorization fails,
      record `DENIED`. An audit-write failure returns a generic service error and does
      not call/read/stream R2.
- [ ] **Step 4 — stream without buffering.** After authorization and successful R2 get,
      record `SERVED` and return `R2ObjectBody.body` with the headers defined above.
      Do not load the whole image into memory and do not forward R2 custom metadata,
      ETag, key, or public URL.
- [ ] **Step 5 — classify failures safely.** Missing object records `NOT_FOUND`, returns
      generic `404`, and emits only a bounded sanitized log class. R2 read exception
      records `READ_FAILED` and returns generic `503`. Never log provider response,
      object key, actor email, or evidence content.
- [ ] **Step 6 — preserve public denial.** Add regression tests proving public
      `/media/returns/...` stays `404` and `BUCKET.get` is not called for that prefix.
- [ ] **Step 7 — focused tests and commit.** Expected commit:
      `feat(security): authorize return evidence reads`.

### Task 4: Expire, delete, retry, audit, and purge through cron

**Files:**

- Create: `apps/api/src/services/return-evidence-cleanup.service.ts`
- Create: `apps/api/test/return-evidence-cleanup.test.ts`
- Modify: `apps/api/src/index.ts`
- Modify: `apps/api/test/cron.test.ts`
- Modify: operational documentation/query only if it can remain aggregate-only

- [ ] **Step 1 — write deterministic RED service tests.** Freeze `Date` only where
      needed; do not fake PostgreSQL timers. Cover not-due, due, batch limit, active
      lease, expired lease, missing lease component, successful delete, already-missing
      object, external failure/backoff, repeated failure capped at 6h, crash after
      deletion before DB commit, audit deadlines, audit-first purge, and two workers
      claiming concurrently without duplicate ownership.
- [ ] **Step 2 — implement claim/lease algorithm exactly as specified.** Persist attempt
      and lease before R2 I/O. A recovered lease gets a new attempt. Keep failures
      retryable forever; privacy cleanup must not enter a terminal dead-letter state.
- [ ] **Step 3 — transactional tombstone/audit update.** Do not clear `objectKey` until
      deletion succeeds. On success, atomically tombstone and schedule linked audit
      purge. On failure retain everything necessary for retry and store only a failure
      class such as `R2_DELETE_FAILED` or `UNEXPECTED`.
- [ ] **Step 4 — integrate a separate cron stage.** Resolve retention before cleanup,
      invoke the service with `EVIDENCE_BUCKET`, and catch/log its failure separately so
      email, identity, cancellation, payment, push, and other cron stages still run.
      Log only nonzero aggregate summary fields.
- [ ] **Step 5 — assert immediate read expiry.** Route tests must continue returning
      `404` after logical expiry even if the scheduled handler has not yet run.
- [ ] **Step 6 — focused tests and commit.** Expected commit:
      `chore(security): expire private evidence`.

### Task 5: Load private thumbnails safely in Web and Driver

**Files:**

- Modify: `apps/web/src/lib/api.ts`
- Modify: `apps/web/src/lib/api.test.ts`
- Modify: `apps/driver/src/lib/api.ts`
- Modify: `apps/driver/src/lib/api.test.ts`
- Modify: `apps/web/src/views/store/StoreOrdersView.vue`
- Modify: `apps/web/src/views/store/StoreOrdersView.test.ts`
- Modify: `apps/web/src/views/admin/AdminReturnsView.vue`
- Create: `apps/web/src/views/admin/AdminReturnsView.test.ts`
- Modify: `apps/driver/src/views/DeliveriesView.vue`
- Modify: `apps/driver/src/views/DeliveriesView.test.ts`

- [ ] **Step 1 — write RED binary API tests.** Add an `apiBlob(path, init?)` contract
      that shares existing authorization, credential inclusion, refresh-on-401, retry
      limit, and normalized error behavior without trying to parse a successful binary
      response as JSON. Do not copy a third auth implementation.
- [ ] **Step 2 — minimally refactor each existing wrapper.** A small internal request
      primitive may be shared inside each app; do not broaden this task into the existing
      cross-app API-client deduplication quality task.
- [ ] **Step 3 — write RED view lifecycle tests.** Mock `apiBlob`,
      `URL.createObjectURL`, and `URL.revokeObjectURL`. Assert authenticated evidence IDs
      are loaded, previews render, old URLs are revoked on refresh/list change, all URLs
      are revoked on unmount, inaccessible evidence disappears/fails safely, and no
      `/media/returns` or raw key is constructed.
- [ ] **Step 4 — implement a bounded object-URL lifecycle.** Load only descriptors
      visible in the current list. Reuse by evidence ID during the same component
      lifecycle, revoke stale/unmounted URLs, and show existing neutral placeholder/error
      UI without leaking backend failure detail.
- [ ] **Step 5 — preserve access semantics in UI.** Driver thumbnails exist only while
      return is pending and disappear after confirmation. Store/Admin may view until
      expiry. There is no replace, delete, raw-link, or explicit download control.
- [ ] **Step 6 — run Web/Driver focused and complete suites; commit.** Expected commit:
      `fix(frontend): load private evidence securely`.

### Task 6: Full gate, documentation, and external completion boundary

**Files:**

- Modify: `docs/tasks.md`
- Modify/Create: a short private-evidence runbook only if existing security runbooks
  lack the required provisioning/rollback section
- Do not change ignored local env files unless the user separately requests it

- [ ] **Step 1 — migration and type generation verification.** Confirm a clean migration
      from an empty disposable local DB, schema constraints/indexes, generated Worker
      bindings, and no uncommitted generated drift.
- [ ] **Step 2 — run focused gates:**

      ```bash
      pnpm --filter @delivery/api test -- \
        return-evidence-config.test.ts \
        returns.routes.test.ts \
        media.test.ts \
        authorization-matrix.routes.test.ts \
        return-evidence.routes.test.ts \
        return-evidence-cleanup.test.ts \
        cron.test.ts
      pnpm --filter @delivery/web test -- \
        src/lib/api.test.ts \
        src/views/store/StoreOrdersView.test.ts \
        src/views/admin/AdminReturnsView.test.ts
      pnpm --filter @delivery/driver test -- \
        src/lib/api.test.ts \
        src/views/DeliveriesView.test.ts
      ```

- [ ] **Step 3 — run the full repository gate:**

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

      Review status carefully: only task files and intentional implementation changes
      may be staged. Preserve all pre-existing ignored env/HAR files.
- [ ] **Step 4 — review security invariants.** Search generated bundles/source for raw
      evidence keys and legacy fields:

      ```bash
      rg -n 'returnPhotoKeys|return_photo_keys|/media/returns|returns/' \
        apps/api/src apps/web/src apps/driver/src apps/api/test apps/web/src apps/driver/src
      ```

      The only allowed `returns/` source occurrence is internal server-side key
      construction or an explicit negative test. No frontend/API DTO may expose it.
- [ ] **Step 5 — update the ledger honestly.** Mark `PARTIAL` after automated gates if
      remote staging has not been provisioned/smoked. Record commands and counts, not
      secrets, object IDs, images, keys, provider bodies, or PII. Expected documentation
      commit: `docs(security): record private evidence verification`.
- [ ] **Step 6 — request code review.** Use `superpowers:requesting-code-review`; fix
      verified findings, rerun the affected focused tests and full gate, then present
      branch integration choices. Do not merge or deploy without the user's choice.

## Separately authorized staging completion

Local Tasks 1–6 are implemented and verified on branch `feat/private-return-evidence`.
Inline review was performed because repository instructions explicitly prohibit
subagents. The final local gate passed with Shared 165/165, API 1,022/1,022,
Web 108/108, and Driver 45/45 tests, plus typecheck, lint, build, type generation,
staging dry-run, and diff checks. The boundary below remains the only unfinished
portion; it requires a separate user authorization and must not be inferred from
local green tests.

These actions are not part of normal plan execution. After code review and explicit
authorization, the operator may:

1. create `delivo-private-evidence-staging`;
2. verify R2 public development URL and custom-domain access are disabled;
3. deploy the API staging environment with the new binding;
4. upload a disposable non-customer test image through the assigned Driver flow;
5. verify assigned Driver (pending), owning Store, and Admin succeed;
6. verify anonymous, Customer, unrelated Driver/Store, expired, and post-confirmation
   Driver reads return the same generic `404`;
7. verify public `/media/returns/*` remains `404`;
8. exercise expiry/deletion in a disposable controlled record and confirm only
   sanitized aggregate cron/audit evidence;
9. clean up the disposable test data without recording object/evidence identifiers.

Only after this smoke passes may `SEC-MEDIA-01` move from `PARTIAL` to `DONE`. A remote
bucket existing is not sufficient evidence by itself.

## Rollback

- Roll back Worker code/config to the previous version if the new route fails. The old
  `/media/returns/*` deny rule must remain in place; never restore public evidence reads.
- Do not down-migrate or recreate `return_photo_keys`. Before real evidence exists, the
  disposable environment may be reset only with explicit destructive confirmation.
- After real evidence exists, database/R2 rollback requires a dedicated data-preserving
  recovery plan; never point `EVIDENCE_BUCKET` at the public bucket as a shortcut.

## Reference documentation

- [Cloudflare R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
- [Cloudflare R2 presigned URL security model](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
- [Cloudflare Workers scheduled handlers](https://developers.cloudflare.com/workers/runtime-apis/handlers/scheduled/)
