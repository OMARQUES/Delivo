# Handoff — SEC-MEDIA-01 (done) + SEC-UPLOAD-01 (not started)

**Author:** Claude Code session, 2026-07-19. **Reason:** session usage limit reached mid-work; handing continuation to Codex.

---

## 1. SEC-MEDIA-01 — Private return evidence lifecycle

**Status: code-complete, `PARTIAL` in ledger. All 6 plan tasks implemented, committed, and locally verified. Only remote staging smoke + merge remain.**

- **Branch:** `feat/private-return-evidence` (git worktree at `.claude/worktrees/feat+private-return-evidence`). Working tree **clean**.
- **Base:** branched from local `main` HEAD `6b79302` (the SEC-MEDIA-01 plan commit).
- **Plan:** [`docs/superpowers/plans/2026-07-19-private-return-evidence-lifecycle-implementation.md`](superpowers/plans/2026-07-19-private-return-evidence-lifecycle-implementation.md)

### Commits on the branch (oldest→newest)

| Commit | Task | What |
|---|---|---|
| `307ec96` | Task 1 | `return_evidence` + `return_evidence_audit` schema, migration `0037`, `orders.return_photo_keys` dropped, fail-closed retention config, `EVIDENCE_BUCKET` bindings |
| `655b104` | Task 2 | Uploads → private bucket only, atomic 2-slot enforcement (`FOR UPDATE` + in-tx count incl. tombstones), compensation on failed attach, confirmation-driven expiry, descriptor-only projections |
| `0b9f5a9` | Task 2 polish | Sanitized dead guard, post-COMMIT compensation hardening, error-class logging, map typing |
| `9fc5b50` | Task 3 | `GET /return-evidence/:evidenceId` authenticated stream + data-minimized READ audit; full negative matrix indistinguishable `404`; audit fails closed |
| `b9dfec9` | Task 4 | Leased/idempotent/retrying cron cleanup: expire→delete→tombstone→audit→purge |
| `804c079` | Task 5 | Web + Driver private thumbnail loading via authenticated `apiBlob`, bounded object-URL lifecycle |
| `21e0592`,`f7e78d6` | — | Evidence test-mock cleanup/typing |
| `62cbde9`,`930e901`,`d797ee1`,`4df7c66` | Task 6 | Verification records in ledger |
| `7a35648` | Task 6 | Closed inline-review gaps (fail-closed retention in cron; deterministic coverage for crashed/expired leases, capped retry, concurrent cleanup ownership, stale/unmount object-URL revocation, inaccessible evidence) |

### Verified locally (per ledger `docs/tasks.md` SEC-MEDIA-01 block, ~L927)

- Suites: shared 165/165, **API 1,022/1,022**, Driver 45/45, Web 108/108.
- `pnpm typecheck`, `pnpm lint`, `pnpm build`, `git diff --check`, API `cf-typegen`, `wrangler deploy --env staging --dry-run` — all PASS.
- Migration from empty disposable DB OK; both tables created; legacy column count `0`.
- Source/bundle grep: no raw evidence key / no `returnPhotoKeys` / no public return URL in any DTO or frontend.

### What REMAINS for SEC-MEDIA-01 (Codex)

1. **Re-run the full gate on this branch to confirm still green** before any merge:
   ```
   pnpm typecheck && pnpm lint && pnpm test && pnpm build
   pnpm --filter @delivery/api cf-typegen
   pnpm --dir apps/api exec wrangler deploy --env staging --dry-run
   git diff --check && git status --short
   ```
2. **Merge decision** — branch not merged. Present integration options / open PR per user preference. Do NOT merge or deploy without the user's explicit choice.
3. **Remote staging smoke (external, needs SEPARATE explicit authorization — not done):** create `delivo-private-evidence-staging`, verify public R2 URL/custom-domain disabled, deploy staging, run the role-matrix + expiry/delete smoke from the plan's "Separately authorized staging completion" section, record only sanitized aggregate evidence. Only after this passes may the ledger move `PARTIAL`→`DONE`. A bucket merely existing is NOT sufficient evidence.
4. Migration reminder (user memory): after merge, run `db:migrate` on dev DB or the API 500s.

### Guardrails already honored (keep honoring)

- Public `/media/returns/*` deny rule in `apps/api/src/routes/media.ts` untouched and regression-tested.
- Ignored env/HAR files (`apps/*/.env.development`, `localhost*.har`) never staged/touched.
- No remote resource creation, deploy, DB reset, or legacy object copy/delete performed.

---

## 2. SEC-UPLOAD-01 — Secure user image upload

**Status: NOT STARTED. Plan authored by the user, on `main` (commit `8c6cc08`) — NOT present in this worktree** (this branch predates it).

- **Plan (read on `main`):** `docs/superpowers/plans/2026-07-19-secure-user-image-upload-implementation.md`
- **Mandatory upload security rules** were added to `AGENTS.md`, `.agents`, `.codex` (also on `main`) — read before implementing.
- **Scope (per user):** WebP normalization via Cloudflare Images binding, quotas, concurrency, failure compensation, orphan cleanup, adversarial tests, real smoke. Approved cost documented. **Decision: no backfill / no compatibility with current data; DB and buckets reset separately before tests.**
- **Relationship to SEC-MEDIA-01:** SEC-UPLOAD-01 owns magic-byte validation, decode/re-encode, per-tenant quota, and generalized orphan reconciliation — explicitly OUT of SEC-MEDIA-01 scope. It also cleans the transitional orphan risk noted during SEC-MEDIA-01 review (objects written to R2 before a crash between put and DB attach).

### Recommended Codex approach for SEC-UPLOAD-01

- Fresh isolated worktree from **`main`** (so the plan + updated `AGENTS.md` rules are present). Do NOT build it on `feat/private-return-evidence`.
- Follow the plan task-by-task with TDD (superpowers `executing-plans` / `subagent-driven-development`), spec + quality review per task.
- Honor the same guardrails: no external/destructive actions without separate authorization; never touch the ignored env/HAR files; keep raw keys off the service boundary.

---

## 3. Immediate next action for Codex

If continuing SEC-MEDIA-01: re-run the gate above, then ask the user how to integrate (PR vs merge) and whether to authorize remote staging smoke.
If starting SEC-UPLOAD-01: create a worktree off `main`, read the plan + `AGENTS.md` upload rules, implement task-by-task.
Do not conflate the two branches.
