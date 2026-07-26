# OPS-EXCEPTIONS-01 — Phase 11 gate evidence

Run on branch `ops-exceptions-01` at commit `3507565` (+ plan/evidence docs).
Local Postgres up; `delivery_test` reset from zero before the runs.

| Gate | Command | Result |
|---|---|---|
| Typecheck (all 4 packages) | `pnpm typecheck` | **PASS** — shared, api, web, driver all clean |
| Lint (workspace) | `pnpm lint` | **PASS** — 0 problems |
| Build (all packages) | `pnpm build` | **PASS** |
| Tests — shared | `pnpm -r test` | **PASS** — 30 files / 290 tests |
| Tests — api | `pnpm --filter @delivery/api test` | **PASS** — 140 files / 1524 tests |
| Tests — web | `pnpm -r test` | **PASS** — 33 files / 159 tests |
| Tests — driver | `pnpm -r test` | **PASS** — 14 files / 62 tests |
| Migration from zero (1st) | `tsx scripts/ops-migration-from-zero.ts` | **PASS** — 11 core tables + 3 invariant indexes; rerun no-op |
| Migration from zero (2nd) | same | **PASS** — identical result |
| Staging deploy dry-run | `wrangler deploy --env staging --dry-run` | **PASS** |
| Whitespace | `git diff --check` | **PASS** — clean |
| Symbol scan — deleted services | `rg 'services/<name>'` for all 13 | **PASS** — zero references |
| Symbol scan — run vocabulary | `rg 'CORRECTION_RUN\|RESCUE_RUN'` | 2 benign hits: a `resourceType` union member in `handoff-crypto.ts` and a comment in `fulfillment.ts` |

Test totals moved from 1686 (pre-step-5) to 1524 because step 5 deleted the legacy
engine's own suites (dispatch, batch, pickup-handoff, handoff-completion, item-claim,
incident-fulfillment, cargo-recovery, delayed-address-change, incident-deadline,
incident-projection, admin-handoff, admin-incidents, incidents routes, and four
legacy-flow tests). The behaviour they covered is exercised by the unified suites.

## Not green-lit by these gates

The **destructive schema drop was not run** — see the plan's step 5. `delivery_batches`,
`incident_fulfillment_*`, `order_incidents` and `orders.driver_id` are still read by kept,
non-legacy services, and the plan's precondition is zero references. The gates above
therefore certify the current dual-schema state (new engine live, old tables retained but
mostly unreferenced), not the final end state.
