# Secure User Image Upload Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use
> `superpowers:executing-plans` inline to implement this plan task-by-task, use
> `superpowers:test-driven-development` for every behavior change, and use
> `superpowers:verification-before-completion` before any completion claim. Repository
> rules prohibit subagents. Do not reset a database or bucket, enable a paid provider
> plan, create remote resources, deploy, or run a remote smoke without separate explicit
> user authorization.

**Ledger task:** `SEC-UPLOAD-01` in `docs/tasks.md`

**Plan status:** `READY` — approved design; implementation not authorized by this file

**Goal:** route every current user image upload through one fail-closed security
boundary that authenticates ownership, verifies real content, decodes and emits a
canonical WebP, enforces per-Store quota under concurrency, and cleans bounded R2
orphans safely.

**Architecture:** keep the existing Hono endpoints and two R2 buckets. A small
`src/uploads/` module validates configuration and magic bytes, delegates authoritative
decode/re-encode to the Cloudflare Images binding, and returns bounded canonical WebP
bytes. Each route writes a new immutable R2 key and then atomically rechecks ownership
and quota while holding the Store row lock; uncertain DB failures preserve live data,
while definitely unreferenced writes are compensated. The existing scheduled Worker
also advances leased PostgreSQL cursors over only the three new `v1` prefixes and
deletes objects that are both older than 24 hours and still unreferenced.

**Tech stack:** TypeScript 6, Hono 4, Drizzle/PostgreSQL 17, Cloudflare Workers,
Cloudflare Images binding, R2, Wrangler 4, Vitest 4.

## Problem and current behavior

The application currently has three independent raw-byte upload paths:

1. `PUT /store/me/logo` trusts an allowlisted request `Content-Type`, stores the raw
   body in public `BUCKET`, then updates `stores.logo_key`.
2. `PUT /store/me/products/:id/photo` does the same for `products.photo_key`.
3. `PUT /driver/orders/:id/return-photo` checks Driver/order state and raw size, then
   stores the unmodified body in private `EVIDENCE_BUCKET` before inserting
   `return_evidence`.

The current byte caps and upload rate limits are useful, and `SEC-MEDIA-01` already
made return evidence private, authorized, expiring, and audited. They do not establish
that bytes are a real supported image, bound decoded dimensions, remove metadata or
active trailing payloads, serialize tenant quota, clean public post-put DB failures,
or reconcile abandoned R2 objects. A spoofed or polyglot upload can therefore become
durable under a client-selected media type.

## Official platform constraints

- Configure the Images binding separately in the base and every named Wrangler
  environment because it is non-inheritable. The binding accepts raw streams and
  exposes `.info()`, `.input()`, `.transform()`, and `.output()`:
  <https://developers.cloudflare.com/images/optimization/binding/>.
- `.info()` returns format, encoded size, width, and height and is not billable. Input
  to `.input()` is capped by Cloudflare at 20 MiB; this plan keeps the much smaller
  application limits of 2/5 MiB.
- WebP `quality: 100` is the documented lossless mode. WebP output always discards
  metadata, while color profiles and EXIF orientation are applied before metadata is
  removed:
  <https://developers.cloudflare.com/images/optimization/features/>.
- Local low-fidelity Images emulation does not cover the full production transform
  surface. Configure only the Images binding as `remote: true` for high-fidelity local
  manual upload testing; unit/route tests use a strict fake adapter. Do not run the
  entire Worker with `wrangler dev --remote`, which would also redirect unrelated
  bindings.
- Images Free allows 5,000 unique transformations/month; Images Paid includes the
  first 5,000 and currently charges USD 0.50 per additional 1,000 transformations:
  <https://developers.cloudflare.com/images/pricing/>. The user approved this managed
  dependency and paid plan if the free limit becomes insufficient.

Re-check these official pages and the installed Wrangler schema immediately before
implementation. If the binding contract changed, stop and report the exact mismatch;
do not silently replace it with a WASM decoder or client-side validation.

## Approved decisions

### Supported inputs and canonical outputs

- Accept only actual JPEG, PNG, or WebP.
- Require the declared `Content-Type` to be exactly `image/jpeg`, `image/png`, or
  `image/webp` after removing parameters and normalizing case. It is only an initial
  contract check: byte signature and Images `.info().format` must independently agree
  with it.
- Never persist the original bytes, original filename, EXIF, ICC profile, GPS data,
  animation, or client-provided key/metadata.
- Generate one still WebP (`anim: false`) under a server-created UUID:
  - Store logo: lossless (`quality: 100`), `fit: scale-down`, at most 1024×1024;
  - product photo: `quality: 85`, `fit: scale-down`, at most 1600×1600;
  - return evidence: lossless (`quality: 100`), `fit: scale-down`, at most 2048×2048.
- Never upscale. Apply orientation through the managed decoder, then discard metadata.
- Store and return only `image/webp` with a `.webp` key.

### Resource limits

- Raw request caps remain 2 MiB for logo/product and 5 MiB for evidence.
- Reject decoded images when width or height is not a positive integer, either axis is
  above 8192 pixels, or `width * height > 13_000_000`. Compute area without a bitwise
  operator and before transformation.
- Read the transform output through a bounded streaming reader. Reject rather than
  truncate if the canonical output exceeds 2 MiB for logo/product or 5 MiB for
  evidence.
- Disable animation even for animated WebP. GIF, SVG, AVIF, HEIC, PDF, archives, and
  every executable/active format remain unsupported.

### Tenant quotas

- Quota owner is the Store that owns the catalog/order, never the authenticated user
  ID alone.
- Public catalog quota is independent from private evidence quota:
  - `PUBLIC_MEDIA_QUOTA_BYTES`: default 536,870,912 (512 MiB), accepted range
    2,097,152..10,737,418,240 (2 MiB..10 GiB);
  - `PRIVATE_EVIDENCE_QUOTA_BYTES`: default 5,368,709,120 (5 GiB), accepted range
    5,242,880..107,374,182,400 (5 MiB..100 GiB).
- Missing variables use the defaults. A present empty, signed, decimal, nonnumeric,
  unsafe-integer, or out-of-range value fails closed before Images/R2 work and never
  echoes the raw value.
- Public usage is the current Store logo size plus current product photo sizes.
  Replacement projects `total - oldSize + newSize`.
- Private usage is active, physically retained `return_evidence.size_bytes` for orders
  of that Store. Tombstones (`object_key IS NULL`, `deleted_at IS NOT NULL`) consume no
  quota.
- The definitive aggregate/check/update runs after R2 put while holding
  `SELECT ... FROM stores WHERE id = ? FOR UPDATE`. All three upload paths use the same
  Store-first lock order. A cheap precheck may reject an already-full tenant, but it is
  never authoritative.

### Keys, replacement, failure compensation, and cleanup

- New keys are exactly:
  - `logos/v1/<lowercase-uuid>.webp` in `BUCKET`;
  - `products/v1/<lowercase-uuid>.webp` in `BUCKET`;
  - `return-evidence/v1/<lowercase-uuid>.webp` in `EVIDENCE_BUCKET`.
- UUIDs and keys are generated on the server and never reused. This immutability plus
  the 24-hour grace is a required race-safety invariant.
- A successful logo/product DB switch returns the new key, then attempts deletion of
  the previous key. Failure is sanitized and does not roll back the new live reference;
  the orphan scanner is the durable fallback.
- When DB attachment fails after a new R2 put, query whether that exact key is live.
  Delete only when the query definitively returns false. Database uncertainty is
  treated as referenced and leaves a bounded orphan for reconciliation.
- The scanner touches only `logos/v1/`, `products/v1/`, and
  `return-evidence/v1/`. It never lists or deletes legacy `logos/`, `products/`, or
  `returns/` objects.
- One scheduled run processes at most one page of 100 objects per prefix. A PostgreSQL
  row stores the opaque cursor and a 5-minute lease for each prefix. Overlapping cron
  invocations skip a live lease.
- Only objects with provider `uploaded <= now - 24h` are candidates. Recheck their
  exact key against the authoritative reference table immediately before sequential
  delete. If any list/reference/delete operation fails, retain the current cursor so
  the same page is retried; store/log only a bounded failure class and aggregate counts.
- When a page succeeds, persist the returned opaque cursor; at `truncated: false`, set
  it to null so the next run begins a new full pass.

### Reset and compatibility boundary

Current database and test bucket data will be reset before validation. Therefore:

- no backfill, R2 `head` migration, legacy-size estimate, compatibility branch, or
  legacy object copy is allowed;
- the new migration may enforce strict `v1` key/size coherence and canonical WebP;
- `/media` will serve only new versioned logo/product WebP keys after reset;
- implementation must not itself reset `delivery`, staging Neon, or any R2 bucket.
  Destructive reset remains a separately confirmed operational step.

## Scope

### In scope

- central upload configuration, byte signature inspection, Images adapter, decode /
  transform boundary, bounded output reader, and sanitized error taxonomy;
- schema/migration for catalog byte sizes and orphan-scan state;
- Images binding and generated Worker types;
- transactional quota/ownership attachment for all three upload routes;
- public route update for versioned WebP keys;
- immediate replaced-object cleanup plus scheduled orphan reconciliation;
- focused unit, database, route, concurrency, cron, and configuration tests;
- documentation/ledger state and a sanitized local/staging smoke checklist;
- root, `.agents`, and `.codex` rules requiring all future user uploads to use this
  boundary.

### Out of scope

- direct browser-to-R2 upload, multipart upload, presigned URLs, hosted Cloudflare
  Images storage, a new CDN, or changing evidence read authorization/retention;
- video, audio, PDF, documents, archives, avatars, chat attachments, delivery proof,
  or a generic media/plugin framework;
- deduplication, perceptual hashing, malware SaaS, moderation, watermarking, cropping
  UI, responsive variants, or automatic quality tuning;
- Queue, Durable Object, KV, new Worker, cache, or materialized quota counters;
- cleanup/backfill of legacy objects and compatibility with current DB data;
- remote plan activation, billing change, deployment, staging database/bucket reset,
  or production mutation.

## Non-negotiable invariants

- Authentication and first ownership/state check occur before reading/decoding the
  body; ownership/state is rechecked inside the final transaction.
- Rate limits are consumed before Images transformation and R2 storage.
- Input bytes are bounded before allocation and never reach R2.
- Declared MIME alone never authorizes a file. Header, signature, managed decoder
  result, dimensions, and canonical output are independent gates.
- No user-controlled filename, key, metadata, provider error body, image bytes, cursor,
  or raw environment value appears in logs, database error text, task evidence, or API
  errors.
- Every stored object is canonical still WebP with `Content-Type: image/webp`.
- A quota decision cannot race another upload for the same Store.
- Compensation never deletes a key that may have committed as live.
- Orphan cleanup never deletes a referenced or younger-than-24h object and never
  crosses the three exact versioned prefixes.
- Existing two-lifetime-slot evidence rule and private-read/audit/retention behavior
  remain unchanged.
- User-owned ignored env and HAR files remain untouched and uncommitted.

## Target files and responsibilities

### New files

- `apps/api/src/uploads/config.ts` — constants, upload policies, strict quota parsing,
  and public error-safe configuration types.
- `apps/api/src/uploads/image-normalizer.ts` — header parsing, magic-byte detection,
  Cloudflare Images adapter, dimension validation, transform options, bounded output,
  and normalized result.
- `apps/api/src/uploads/upload-storage.service.ts` — immutable key generation, R2 put,
  exact-reference checks, safe compensation, Store-serialized public/evidence quota,
  and atomic DB attachment helpers.
- `apps/api/src/uploads/orphan-reconciliation.service.ts` — leased prefix cursor claims,
  R2 listing, age/reference recheck, sequential deletion, retry-safe cursor updates,
  and sanitized summary.
- `apps/api/src/db/schema/upload-orphan-scans.ts` — three-row cursor/lease state.
- `apps/api/test/upload-config.test.ts` — quota parser and policy contracts.
- `apps/api/test/image-normalizer.test.ts` — content/dimension/transform/output security
  contracts with a strict fake processor.
- `apps/api/test/upload-storage.service.test.ts` — quota, ownership, concurrency,
  attachment, and compensation contracts.
- `apps/api/test/upload-orphan-reconciliation.test.ts` — prefix/cursor/lease/age/race/
  retry contracts.
- next generated Drizzle migration and metadata, expected sequence `0038`.

### Modified files

- `apps/api/src/db/schema/stores.ts`, `catalog.ts`, `return-evidence.ts`, `index.ts` —
  size/key coherence, canonical evidence type/key, scan export.
- `apps/api/src/env.ts`, `apps/api/wrangler.jsonc`,
  `apps/api/worker-configuration.d.ts`, `apps/api/.dev.vars.example` — Images binding
  and quota variables.
- `apps/api/src/routes/store-me.ts`, `store-catalog.ts`, `driver.ts`, `media.ts` — call
  the central boundary and remove raw storage logic.
- `apps/api/src/services/store.service.ts`, `catalog.service.ts`, `return.service.ts` —
  replace old non-atomic setters with upload attachment transactions; keep unrelated
  service behavior unchanged.
- `apps/api/src/services/return-evidence-config.ts` and DTO/tests — evidence input types
  collapse to canonical `image/webp` without altering retention/authorization.
- `apps/api/src/index.ts` and `apps/api/test/cron.test.ts` — bounded reconciliation
  stage with isolated failure handling.
- `apps/api/src/db/demo-reset-cli.ts` or its table-list owner and
  `apps/api/test/helpers/test-db.ts` — include the scan table in reset/truncation.
- `apps/api/test/store-me.routes.test.ts`, `store-catalog.routes.test.ts`,
  `returns.routes.test.ts`, `media.test.ts`, and affected evidence schema/config tests.
- `docs/tasks.md` — state/evidence updates in the same implementation commits.

Do not modify frontend upload components unless an existing focused test proves that a
new backend status cannot be displayed. They already send raw files, accept the three
supported types, and surface API errors; client validation is not a security boundary.

## Required interfaces

Implement these names and contracts so tasks do not invent competing abstractions:

```ts
export type UploadKind = 'STORE_LOGO' | 'PRODUCT_PHOTO' | 'RETURN_EVIDENCE'
export type CanonicalImageType = 'image/webp'

export type UploadPolicy = {
  rawMaxBytes: number
  outputMaxBytes: number
  maxWidth: number
  maxHeight: number
  quality: 85 | 100
}

export const UPLOAD_POLICIES: Readonly<Record<UploadKind, UploadPolicy>>

export type UploadQuotaConfig = {
  publicMediaBytes: number
  privateEvidenceBytes: number
}

export function resolveUploadQuotaConfig(input: {
  PUBLIC_MEDIA_QUOTA_BYTES?: string
  PRIVATE_EVIDENCE_QUOTA_BYTES?: string
}): UploadQuotaConfig

export type DetectedImageType = 'image/jpeg' | 'image/png' | 'image/webp'
export function detectImageType(bytes: Uint8Array): DetectedImageType | null

export type ImageProcessor = {
  info(bytes: ArrayBuffer): Promise<{
    format: string
    fileSize: number
    width: number
    height: number
  }>
  transform(bytes: ArrayBuffer, options: {
    width: number
    height: number
    fit: 'scale-down'
    format: 'image/webp'
    quality: 85 | 100
    anim: false
  }): Promise<ReadableStream<Uint8Array>>
}

export function createCloudflareImageProcessor(images: ImagesBinding): ImageProcessor

export type NormalizedImage = {
  bytes: ArrayBuffer
  contentType: 'image/webp'
  sizeBytes: number
  sourceWidth: number
  sourceHeight: number
}

export async function normalizeUserImage(input: {
  processor: ImageProcessor
  kind: UploadKind
  declaredContentType: string | undefined
  rawBytes: ArrayBuffer
}): Promise<NormalizedImage>

export function createUploadObjectKey(kind: UploadKind, id?: string): string
```

The Cloudflare adapter must create a fresh stream for `.info()` and `.input()` because
streams are single-consumption. Map `ImagesError` and non-2xx/output failures to one
sanitized processor-unavailable/invalid-image classification; never expose
`ImagesError.message` or code to callers/logs. Do not use `Promise.race` as a fake
timeout because the binding exposes no cancellation signal.

Database attachment interfaces:

```ts
export type PublicUploadAttachment = {
  key: string
  sizeBytes: number
  replacedKey: string | null
}

export async function attachStoreLogoUpload(db: Db, input: {
  storeId: string
  key: string
  sizeBytes: number
  quotaBytes: number
}): Promise<PublicUploadAttachment>

export async function attachProductPhotoUpload(db: Db, input: {
  storeId: string
  productId: string
  key: string
  sizeBytes: number
  quotaBytes: number
}): Promise<PublicUploadAttachment>

export async function isUploadKeyReferenced(
  db: Db,
  kind: UploadKind,
  key: string,
): Promise<boolean>

export async function deleteNewObjectIfDefinitelyUnreferenced(input: {
  db: Db
  bucket: R2Bucket
  kind: UploadKind
  key: string
}): Promise<'DELETED' | 'REFERENCED_OR_UNCERTAIN' | 'DELETE_FAILED'>
```

Extend the existing `attachReturnEvidence` input with `storeId` and
`privateQuotaBytes`. It must lock the Store first, then reselect/lock the order with
the same Driver/state predicates, enforce active evidence usage and the existing two
lifetime slots, and insert only `image/webp` plus the normalized size/key.

Orphan scanner interface:

```ts
export type UploadOrphanScope =
  | 'PUBLIC_LOGOS_V1'
  | 'PUBLIC_PRODUCTS_V1'
  | 'PRIVATE_RETURN_EVIDENCE_V1'

export type UploadOrphanSummary = {
  scopesClaimed: number
  objectsListed: number
  youngSkipped: number
  referencedSkipped: number
  deleted: number
  failed: number
}

export async function reconcileUploadOrphans(input: {
  db: Db
  publicBucket: R2Bucket
  evidenceBucket: R2Bucket
  now?: Date
  pageSize?: number
}): Promise<UploadOrphanSummary>
```

Production calls use page size 100. Tests may inject smaller values, but the function
must clamp to `1..100` and never loop to a second page in the same invocation.

## Data model and migration contract

### Existing reference tables

Add nullable `logo_size_bytes` to `stores` and `photo_size_bytes` to `products`.
After reset, enforce:

- key and size are both null, or both non-null;
- non-null size is `1..2_097_152`;
- non-null key matches its exact lowercase UUID `v1` WebP prefix.

Change active `return_evidence` constraints so:

- `content_type = 'image/webp'`;
- non-null `object_key` matches `return-evidence/v1/<uuid>.webp`;
- existing active/tombstone and `1..5_242_880` size constraints remain.

Do not add a generic `media_assets` table or cached quota totals. Current volume makes
an aggregate under a Store row lock clearer and less error-prone.

### `upload_orphan_scan_state`

Create exactly one state row per scope:

| Column | Contract |
|---|---|
| `scope` | text PK; CHECK exact three `UploadOrphanScope` values |
| `cursor` | nullable opaque R2 cursor; never logged |
| `lease_owner` | nullable opaque run UUID/string |
| `leased_until` | nullable timezone timestamp |
| `last_failure` | nullable bounded class, max 64 chars |
| `updated_at` | timezone timestamp |

Seed the three scope rows idempotently in the migration. Treat a missing lease owner,
missing deadline, or expired deadline as recoverable. A complete future lease is
exclusive. No audit/event table is needed for routine orphan deletion.

Because no backfill is allowed, the migration must contain a clear precondition/fail
message when legacy non-null catalog/evidence keys exist. Verify only on a fresh
disposable database during implementation; reset of the real local/staging DB remains
outside this plan's authority.

## API and failure contract

Preserve endpoint paths and success shapes/statuses:

- logo: `200 { logoKey }`;
- product: `200 { photoKey }`;
- evidence: `201 ReturnEvidenceDescriptor`, now always `contentType: image/webp`.

Use stable sanitized responses:

| Condition | HTTP | Message intent |
|---|---:|---|
| unsupported/missing declared type, signature mismatch, decoder rejection | 400 | send a valid JPEG, PNG, or WebP |
| empty/raw too large, dimensions/area too large, canonical output too large | 413 | image exceeds allowed limits |
| tenant quota exceeded | 409 | Store storage limit reached |
| Images unavailable/limit reached | 503 | image could not be processed; retry |
| R2 write unavailable | 503 | image could not be saved; retry |
| cross-tenant/missing owned resource | existing 403/404 convention | no new disclosure |
| unexpected DB failure | 500 | existing generic internal error |

Do not echo dimensions, quota totals, object keys, provider codes, SQL errors, or raw
configuration values. Logging may contain `uploadKind`, sanitized `failureClass`,
request ID supplied by middleware, and aggregate cron counts; it must not contain Store
PII or object key.

## Implementation tasks

### Task 1: Establish configuration, binding, schema, and migration

**Files:**

- Create: `apps/api/src/uploads/config.ts`
- Create: `apps/api/src/db/schema/upload-orphan-scans.ts`
- Create: `apps/api/test/upload-config.test.ts`
- Modify: `apps/api/src/db/schema/stores.ts`
- Modify: `apps/api/src/db/schema/catalog.ts`
- Modify: `apps/api/src/db/schema/return-evidence.ts`
- Modify: `apps/api/src/db/schema/index.ts`
- Modify: `apps/api/src/env.ts`
- Modify: `apps/api/wrangler.jsonc`
- Modify: `apps/api/.dev.vars.example`
- Generate: `apps/api/worker-configuration.d.ts`
- Generate: next Drizzle migration and metadata (expected `0038`)
- Modify: `apps/api/test/helpers/test-db.ts`
- Modify: the demo-reset table list owner used by `db:reset:demo`
- Modify: `docs/tasks.md`

**Interfaces:** produces `UPLOAD_POLICIES`, `resolveUploadQuotaConfig`, the size columns,
the scan-state table, and `Env.IMAGES` consumed by every later task.

- [ ] **Step 1 — execution preflight.** Read root and nested agent instructions plus
      `docs/tasks.md`. Use `superpowers:using-git-worktrees` inline to create an isolated
      branch such as `feat/secure-user-image-upload`. Record existing dirty/ignored
      files but do not copy, print, modify, or stage them. Run the focused current upload
      tests and full baseline before edits.
- [ ] **Step 2 — ledger transition.** In the same first implementation commit, change
      `SEC-UPLOAD-01` from `READY` to `IN_PROGRESS` and record branch/baseline evidence.
      Do not alter the already-approved decisions.
- [ ] **Step 3 — RED configuration tests.** Cover defaults, exact min/max bounds,
      whitespace around valid digits, and fail-closed rejection of explicit empty,
      sign, decimal, exponent, nonnumeric, unsafe integer, below-min, and above-max.
      Assert the thrown error/message never contains the supplied raw value.
- [ ] **Step 4 — implement configuration.** Define exact constants/policies and parse
      digits with a strict regex plus `Number.isSafeInteger`. Keep the resolver pure;
      no direct `process.env`, database, or Worker global access.
- [ ] **Step 5 — RED schema tests.** Test key/size pair coherence, exact new prefix,
      canonical evidence MIME, size bounds, exact scan scopes, and recovery-compatible
      nullable lease fields. Add the scan table to test truncation before referenced
      business tables.
- [ ] **Step 6 — implement schema.** Add only the fields/table/constraints in the data
      model section. Export the new schema. Update return-evidence TypeScript type to
      canonical WebP while retaining slots, retention, tombstone, audit, and FK rules.
- [ ] **Step 7 — generate and inspect migration.** Run:

      ```bash
      pnpm --dir apps/api exec drizzle-kit generate --name secure_user_image_upload
      ```

      Inspect SQL and snapshot. It may add size columns, alter only relevant checks,
      create/seed scan state, and fail clearly on legacy keys. It must not delete/copy
      data, touch payment/auth tables, or hand-edit Drizzle metadata.
- [ ] **Step 8 — bind Images in every environment.** Add exactly:

      ```jsonc
      "images": { "binding": "IMAGES", "remote": true }
      ```

      at base and `env.staging` because Images configuration is non-inheritable. Add
      default quota vars to base/staging, optional documented examples to
      `.dev.vars.example`, include `IMAGES` in `PlatformBindings`, and regenerate:

      ```bash
      pnpm --filter @delivery/api cf-typegen
      ```

- [ ] **Step 9 — verify migration only on an empty disposable DB.** Do not touch
      `delivery`. Create a fresh temporary DB, migrate 0000 through the new migration,
      run schema tests, then drop it. If `delivery_test` contains legacy rows, recreate
      that test-only DB before the focused suite; do not add compatibility SQL.
- [ ] **Step 10 — focused gate and commit.** Run config/schema tests, API typecheck,
      `git diff --check`, and a Wrangler staging dry run. Review the diff before commit:

      ```bash
      git add docs/tasks.md apps/api/src/uploads/config.ts \
        apps/api/src/db/schema apps/api/test/upload-config.test.ts \
        apps/api/test/helpers/test-db.ts apps/api/src/env.ts apps/api/wrangler.jsonc \
        apps/api/.dev.vars.example apps/api/worker-configuration.d.ts apps/api/drizzle
      git commit -m "build(upload): add secure image boundary"
      ```

### Task 2: Implement and prove the central canonical image filter

**Files:**

- Create: `apps/api/src/uploads/image-normalizer.ts`
- Create: `apps/api/test/image-normalizer.test.ts`

**Interfaces:** consumes `UPLOAD_POLICIES` and `ImagesBinding`; produces
`detectImageType`, `createCloudflareImageProcessor`, `normalizeUserImage`, and
`NormalizedImage` exactly as defined above.

- [ ] **Step 1 — RED magic/header tests.** Cover complete PNG signature, JPEG
      `FF D8 FF`, and WebP `RIFF....WEBP`; reject truncated signatures, GIF, PDF, ZIP,
      SVG/HTML/script, random bytes, missing/unsupported header, and each header ↔ magic
      mismatch. Verify the processor is never called when a cheap gate fails.
- [ ] **Step 2 — RED decoder/dimension tests.** A strict fake `ImageProcessor` must
      prove rejection when `.info()` throws, reports SVG/unsupported or mismatched
      format, zero/noninteger dimensions, axis 8193, or area 13,000,001. Test exact
      accepted boundaries and verify `.info().fileSize` is informational rather than a
      substitute for the already-bounded request body.
- [ ] **Step 3 — RED transform contract tests.** For each `UploadKind`, assert exact
      width, height, `fit: scale-down`, `format: image/webp`, quality, and `anim: false`.
      Assert input bytes reach only the processor and canonical output reaches the
      result; original bytes are never returned.
- [ ] **Step 4 — RED bounded-output tests.** Feed fragmented streams at limit, over
      limit, empty, and throwing mid-stream. Exact limit succeeds; limit+1 cancels or
      stops the reader and rejects without partial output. No unbounded
      `response.arrayBuffer()` is allowed.
- [ ] **Step 5 — malicious/polyglot regression tests.** Include an input with a valid
      image signature plus an appended unique HTML/JS marker. The fake processor emits
      a canonical WebP fixture; assert the marker and original tail are absent from the
      result. A decoder rejection is a generic invalid-image error. This proves the
      architecture stores decoder output, never the apparent source file.
- [ ] **Step 6 — implement magic and normalization.** Use `Uint8Array` indexed checks,
      not extension/filename. Create fresh `ReadableStream` instances over the bounded
      `ArrayBuffer` for `.info()` and `.input()`. Validate info before transform, then
      consume transform output through the bounded reader. Return only canonical
      metadata.
- [ ] **Step 7 — implement the binding adapter.** Call
      `images.info(stream)` and
      `images.input(stream).transform({ width, height, fit: 'scale-down' })`
      `.output({ format: 'image/webp', quality, anim: false }).image()`.
      Normalize provider exceptions without logging/returning messages or codes.
- [ ] **Step 8 — focused gate and commit.** Run the normalizer/config tests,
      typecheck, lint, and diff check. Review specifically for raw-byte logging,
      unchecked casts, and unbounded allocations, then commit:

      ```bash
      git add apps/api/src/uploads/image-normalizer.ts apps/api/test/image-normalizer.test.ts
      git commit -m "feat(upload): normalize user images"
      ```

### Task 3: Make public catalog uploads atomic, quota-safe, and canonical

**Files:**

- Create: `apps/api/src/uploads/upload-storage.service.ts`
- Create: `apps/api/test/upload-storage.service.test.ts`
- Modify: `apps/api/src/routes/store-me.ts`
- Modify: `apps/api/src/routes/store-catalog.ts`
- Modify: `apps/api/src/routes/media.ts`
- Modify: `apps/api/src/services/store.service.ts`
- Modify: `apps/api/src/services/catalog.service.ts`
- Modify: `apps/api/test/store-me.routes.test.ts`
- Modify: `apps/api/test/store-catalog.routes.test.ts`
- Modify: `apps/api/test/media.test.ts`

**Interfaces:** consumes the canonical normalizer/result and public quota; produces the
two public attachment functions, exact-reference check, compensation helper, and only
new `v1` public keys.

- [ ] **Step 1 — RED route-order tests.** For anonymous, wrong role, missing Store,
      another Store's product, invalid product UUID, and exhausted rate limit, assert
      body/Images/R2 are untouched. For a valid owner, assert call order is ownership →
      rate limit → bounded body → normalize → R2 put → DB attachment.
- [ ] **Step 2 — RED canonical-storage tests.** Upload each accepted input type and
      assert R2 receives only processor output at `logos/v1/*.webp` or
      `products/v1/*.webp`, `httpMetadata.contentType = image/webp`, and no
      user-controlled metadata. Assert DB key and exact canonical size are updated and
      `/media` serves only exact versioned lowercase UUID WebP keys with `nosniff` and
      immutable caching; traversal, extra segments, uppercase/malformed UUID, old raw
      key forms, and other extensions are 404 without R2 lookup.
- [ ] **Step 3 — RED quota math tests.** Seed current logo and multiple product sizes.
      Prove create, smaller/larger replacement, exact quota boundary, one byte over,
      product deletion freeing logical quota, and separate Store isolation. Quota
      rejection happens after normalization but leaves no durable unreferenced object.
- [ ] **Step 4 — RED concurrency tests.** Launch two uploads whose individual sizes
      fit but combined size exceeds quota. Hold/release transaction barriers so both
      pass any cheap precheck; assert the Store row lock permits only one definitive
      success and the loser object is deleted. Concurrent replacements of the same logo
      must leave one referenced key, correct size/usage, and no deletion of that winner.
- [ ] **Step 5 — RED failure/uncertainty tests.** Cover Images failure (no R2), R2 put
      failure (no DB), DB reject before commit (new key deleted), DB response uncertainty
      with key found live (never deleted), reference-check failure (never deleted), old
      key delete failure (request still succeeds; sanitized log only), and unknown DB
      error (generic 500).
- [ ] **Step 6 — implement attachment transactions.** Lock the Store row first;
      aggregate current public usage; for product, lock/revalidate the product under the
      same Store; project replacement; reject over quota; update key+size together; and
      return the previous key. Remove/stop exporting the old bare `setStoreLogo` and
      `setProductPhoto` setters if no other caller remains.
- [ ] **Step 7 — implement route orchestration.** Resolve config before Images/R2,
      preserve existing auth/rate policies and raw caps, call the central normalizer,
      generate a new key, put canonical bytes, attach transactionally, compensate only
      after definitive non-reference, then best-effort delete the replaced key after a
      successful switch. Map only the stable failure table.
- [ ] **Step 8 — focused gate and commit.** Run storage, Store, catalog, media, menu /
      public-store route tests plus API typecheck/lint and diff check. Review SQL lock
      order and every delete path, then commit:

      ```bash
      git add apps/api/src/uploads/upload-storage.service.ts \
        apps/api/src/routes/store-me.ts apps/api/src/routes/store-catalog.ts \
        apps/api/src/routes/media.ts apps/api/src/services/store.service.ts \
        apps/api/src/services/catalog.service.ts apps/api/test/upload-storage.service.test.ts \
        apps/api/test/store-me.routes.test.ts apps/api/test/store-catalog.routes.test.ts \
        apps/api/test/media.test.ts
      git commit -m "feat(upload): secure catalog images"
      ```

### Task 4: Apply canonical filtering and private quota to return evidence

**Files:**

- Modify: `apps/api/src/routes/driver.ts`
- Modify: `apps/api/src/services/return.service.ts`
- Modify: `apps/api/src/services/return-evidence-config.ts`
- Modify: `apps/api/test/returns.routes.test.ts`
- Modify: `apps/api/test/return-evidence-config.test.ts`
- Modify: affected Driver/Store/Admin evidence DTO tests only where canonical MIME
  expectations change

**Interfaces:** consumes `normalizeUserImage`, the private quota, and compensation;
retains `ReturnEvidenceDescriptor` shape with canonical `image/webp`.

- [ ] **Step 1 — RED authorization/state ordering tests.** Wrong Driver, unassigned
      order, non-return state, completed return, invalid ID, full lifetime slots, and
      exhausted rate limit must not read/decode/store bytes. Valid precheck returns the
      owning `storeId`, but the transaction must revalidate it.
- [ ] **Step 2 — RED canonical evidence tests.** JPEG/PNG/WebP inputs all insert a
      private `return-evidence/v1/*.webp` object and DB row with `image/webp` and actual
      normalized size. R2 never receives the source. Descriptor/private reads continue
      exposing no key, expiry, quota, or cleanup internals.
- [ ] **Step 3 — RED quota and slot tests.** Cover active evidence sums across several
      orders of one Store, another Store isolation, exact/over quota, tombstones excluded
      from quota but included in the existing two-lifetime-slot count, and concurrent
      uploads that contend on the same Store but different orders. The Store lock must
      prevent aggregate quota overflow; the order lock must preserve slot/state rules.
- [ ] **Step 4 — RED race/compensation tests.** Between initial authorization and
      attachment, change Driver, return state, Store, slot count, or quota usage. The
      final transaction rejects and safely removes only an unreferenced new object.
      Preserve the existing post-COMMIT uncertainty protection.
- [ ] **Step 5 — implement Store-first attachment.** `getDriverPendingReturn` returns
      order/store identity. `attachReturnEvidence` locks Store first, then reselects the
      order `FOR UPDATE` with exact Driver/Store/state predicates, checks active private
      usage and lifetime slots, and inserts canonical evidence. Keep retention deadline
      calculation and audit/confirmation behavior unchanged.
- [ ] **Step 6 — replace route raw storage.** Resolve retention/quota before provider
      work, preserve auth/rate/raw limits, normalize as `RETURN_EVIDENCE`, put to the
      private bucket, attach, and use the exact reference-safe compensation helper.
      Delete obsolete declared-type-to-extension logic.
- [ ] **Step 7 — focused gate and commit.** Run normalizer, storage, returns,
      return-evidence config/routes/cleanup, Driver route, Store order, and Admin return
      tests; then typecheck/lint/diff check and commit:

      ```bash
      git add apps/api/src/routes/driver.ts apps/api/src/services/return.service.ts \
        apps/api/src/services/return-evidence-config.ts apps/api/test/returns.routes.test.ts \
        apps/api/test/return-evidence-config.test.ts \
        apps/api/test/return-evidence.routes.test.ts \
        apps/api/test/return-evidence-cleanup.test.ts \
        apps/api/test/driver.routes.test.ts
      git commit -m "feat(upload): secure return evidence"
      ```

      Before committing, inspect `git diff --cached --name-only` and unstage any test
      file not actually required by this task.

### Task 5: Add bounded leased orphan reconciliation

**Files:**

- Create: `apps/api/src/uploads/orphan-reconciliation.service.ts`
- Create: `apps/api/test/upload-orphan-reconciliation.test.ts`
- Modify: `apps/api/src/index.ts`
- Modify: `apps/api/test/cron.test.ts`

**Interfaces:** consumes the three seeded scan scopes, reference checker, and both R2
buckets; produces `reconcileUploadOrphans` and aggregate sanitized cron evidence.

- [ ] **Step 1 — RED scope/list tests.** Assert exactly three `bucket.list` calls per
      available run, each with its exact prefix, current stored cursor, and clamped limit
      at most 100. No legacy prefix and no `while`/second page call is permitted.
- [ ] **Step 2 — RED age/reference tests.** Freeze one `now`. Objects younger than 24h,
      exact 24h behavior, referenced logo/product/evidence keys, and a mixed page are
      classified correctly. Before every delete, make a second authoritative reference
      check. A reference appearing between candidate selection and recheck prevents
      deletion.
- [ ] **Step 3 — RED cursor/lease tests.** Cover null initial cursor, truncated next
      cursor, completed-page reset to null, concurrent live lease skipped, missing lease
      component recovered, expired lease recovered, owner-guarded completion, and crash
      leaving a recoverable lease. Never assert/log the opaque cursor value.
- [ ] **Step 4 — RED failure tests.** R2 list, DB reference query, delete, and cursor
      update failures increment only aggregate `failed`, store one bounded failure class,
      release/expire safely, and do not advance the page cursor. A rerun retries; already
      deleted R2 objects disappearing from the page is harmless. Failure in one scope
      must not block the other scopes or later cron stages.
- [ ] **Step 5 — implement leased scanner.** Claim each scope in a short DB transaction
      with `FOR UPDATE SKIP LOCKED`; perform no R2 I/O while holding a transaction. List
      one page, filter by captured cutoff, sequentially recheck/delete candidates, then
      update/release only when lease owner still matches. Store no keys/cursors in
      errors or logs.
- [ ] **Step 6 — wire scheduled handler.** Run orphan reconciliation as its own guarded
      stage after private evidence retention cleanup and before unrelated push/payment
      work. Log only when a summary count is nonzero. On stage failure, emit one stable
      `failureClass: 'UNEXPECTED'` and continue the cron.
- [ ] **Step 7 — focused gate and commit.** Run orphan and cron tests plus all upload /
      evidence cleanup tests, typecheck/lint/diff check, review boundedness and cursor
      semantics, then commit:

      ```bash
      git add apps/api/src/uploads/orphan-reconciliation.service.ts \
        apps/api/test/upload-orphan-reconciliation.test.ts \
        apps/api/src/index.ts apps/api/test/cron.test.ts
      git commit -m "feat(upload): reconcile R2 orphans"
      ```

### Task 6: Complete local gates and leave remote activation explicit

**Files:**

- Modify: `docs/tasks.md`
- Modify: this plan only to record objective execution status/evidence
- Modify: a focused security runbook only if the repository already has an appropriate
  upload/media runbook; do not create duplicate documentation

**Interfaces:** consumes all prior tasks and produces a locally reviewable branch.

- [ ] **Step 1 — inspect all diffs and commits.** Confirm only planned files changed;
      no ignored env, HAR, service-account JSON, provider response, database URL, token,
      image fixture containing PII, or remote state is staged. Search for old raw upload
      key creation and direct R2 puts in user routes; only central helpers may remain.
- [ ] **Step 2 — focused automated gate.** Run, sequentially against one test DB:

      ```bash
      pnpm --filter @delivery/api exec vitest run \
        test/upload-config.test.ts \
        test/image-normalizer.test.ts \
        test/upload-storage.service.test.ts \
        test/upload-orphan-reconciliation.test.ts \
        test/store-me.routes.test.ts \
        test/store-catalog.routes.test.ts \
        test/media.test.ts \
        test/returns.routes.test.ts \
        test/return-evidence-config.test.ts \
        test/return-evidence.routes.test.ts \
        test/return-evidence-cleanup.test.ts \
        test/cron.test.ts
      ```

      Expected: every focused test passes with no provider/body/key leakage.
- [ ] **Step 3 — repository gate.** Run sequentially:

      ```bash
      pnpm --filter @delivery/api cf-typegen
      pnpm typecheck
      pnpm lint
      pnpm test
      pnpm build
      pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
      git diff --check
      git status --short
      ```

      Expected: all pass; status contains only intentional tracked plan/implementation
      files plus untouched pre-existing ignored user files.
- [ ] **Step 4 — adversarial code review.** Use
      `superpowers:requesting-code-review` inline. Review specifically: authorization
      before processing, declared-MIME trust, source bytes reaching R2, output bounds,
      Store lock order, exact quota arithmetic, post-COMMIT uncertainty, referenced-key
      deletion, 24-hour comparison, lease ownership, cursor advancement on partial
      failure, sanitized logs, and legacy prefix exclusion. Correct verified findings
      and rerun Steps 2–3.
- [ ] **Step 5 — update ledger honestly.** Record exact focused/full counts, migration
      and dry-run evidence. If only local gates passed, set `SEC-UPLOAD-01` to `PARTIAL`,
      not `DONE`, and list the exact remaining remote evidence. Commit documentation:

      ```bash
      git add docs/tasks.md docs/superpowers/plans/2026-07-19-secure-user-image-upload-implementation.md
      git commit -m "docs(upload): record secure upload verification"
      ```
- [ ] **Step 6 — stop before remote/destructive actions.** Ask for explicit user
      authorization before enabling/upgrading Images billing, clearing buckets,
      resetting local/staging DB, deploying, or executing real provider smoke. Do not
      infer this authority from the approved disposable-data design.

## Separately authorized high-fidelity smoke and DONE gate

Only after the user authorizes the exact external/destructive actions:

1. Confirm Images transformations are enabled for the Cloudflare account; enable Paid
   only if explicitly authorized/needed.
2. Reset the approved disposable local/staging DB and approved test bucket contents;
   apply all migrations and demo seed. Never clear production resources.
3. Start `wrangler dev` with only the Images binding configured `remote: true`; keep
   PostgreSQL and both R2 bindings on their intended local/staging resources.
4. As the owning Store, upload:
   - JPEG logo containing EXIF orientation/location metadata;
   - transparent PNG logo;
   - large but valid product JPEG requiring scale-down;
   - valid static and animated WebP products; animated input must become one still
     canonical WebP because `anim: false` is mandatory.
5. Download the served objects and verify: exact `v1` `.webp` key, WebP signature/MIME,
   output dimensions at/below policy, correct visual orientation/transparency, no EXIF/
   GPS/profile/trailing marker, and original bytes absent.
6. As assigned Driver in a pending return, upload JPEG/PNG/WebP evidence and verify the
   authenticated descriptor/read still works, always reports WebP, remains private, and
   keeps slot/retention/audit behavior.
7. Submit spoofed HTML/SVG/PDF/ZIP, mismatched header/magic, truncated image, >8192
   axis, >13MP, raw oversize, and transform-output oversize fixtures. Expect fail-closed
   status and no new R2/DB reference. Do not store malicious payload bodies in evidence.
8. Use two Stores to prove cross-tenant isolation. Temporarily lower only local quota
   variables to exercise exact boundary, over-quota, replacement subtraction, separate
   public/private budgets, and concurrent loser compensation; restore defaults.
9. Inject a new-prefix unreferenced object into each approved test bucket. Unit tests
   cover the 24-hour clock; for real R2, do not wait or falsify provider timestamps.
   Confirm a normal cron does not delete young objects. Validate old-object deletion in
   staging only when a naturally aged disposable fixture exists or through a separately
   approved test-only clock harness that cannot deploy enabled.
10. Inspect logs and DB using count-only queries. Record only date UTC, source commit,
    Worker version, bucket names, binding presence, and PASS/FAIL rows. Never record
    object keys, cursors, filenames, bytes, user identity, provider errors, or secrets.

`SEC-UPLOAD-01` becomes `DONE` only when the automated gates and real Cloudflare Images
staging smoke are both recorded as PASS. A Free-plan `9422`, missing Images entitlement,
or unavailable high-fidelity binding keeps it `PARTIAL`; do not bypass normalization or
fall back to raw storage.

## Completion boundary

Completion means the three current image endpoints can store only bounded canonical
WebP belonging to an authorized Store/order, per-Store quota cannot race, post-put
failures are compensatable, and new-prefix R2 orphans are reconciled without touching
live or legacy data. It does not authorize additional upload types/surfaces, direct R2
access, remote deployment, destructive cleanup, or production rollout.
