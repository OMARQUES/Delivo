# Demo local state reset implementation plan

> **Task:** `DEV-DEMO-RESET-01`  
> **Status:** implementation authorized  
> **Execution:** inline, no subagents; TDD; isolated worktree; no destructive
> reset during implementation.

## Problem and root cause

`pnpm --filter @delivery/api db:reset:demo` truncates PostgreSQL but does not
remove the R2 data persisted by local Wrangler/Miniflare. Database references
therefore disappear while files remain under
`apps/api/.wrangler/state/v3/r2`; the orphan scanner later reports them as young
orphans and waits its safety window. This is local-state drift, not a failure of
the production orphan policy.

## Approved behavior

- Keep the existing exact `RESET_LOCAL_DEMO` confirmation and local-only guard.
- After a successful PostgreSQL reset, recursively remove only the API project's
  `.wrangler/state/v3/r2` directory.
- Treat a missing R2 directory as success.
- Preserve every sibling and parent Wrangler state directory.
- Make no network request and never invoke remote Wrangler/R2 operations.
- Keep `db:seed:demo` separate and do not automatically restart API or cron.
- Require API and cron processes to be stopped while the command runs; reliable
  cross-platform process detection is outside scope.
- If either reset stage fails, return nonzero and never print object names,
  contents, credentials, or database details. Cross-resource atomicity is not
  possible; the command reports failure honestly and is safe to rerun.

## Files

- Modify `apps/api/src/db/demo-reset.ts`.
- Modify `apps/api/src/db/demo-reset-cli.ts`.
- Modify `apps/api/src/db/demo-seed-config.test.ts`.
- Modify `docs/tasks.md`.

## Single implementation task

1. Add failing filesystem tests for a helper that removes the injected API
   root's `.wrangler/state/v3/r2`, preserves sibling cache data, and succeeds
   when R2 state does not exist. Run the focused test and verify RED because the
   helper is absent.
2. Implement the smallest helper with `node:fs/promises.rm`, a fixed relative
   path, recursive deletion, and `force: true`. Default its root from the API
   module location rather than caller CWD, while allowing a temporary root in
   tests.
3. Call it from `demo-reset-cli.ts` only after the guarded PostgreSQL truncate
   completes and its client is closed. Emit one sanitized success line containing
   the table count and `local_r2=RESET`; retain the existing sanitized failure
   path.
4. Run focused tests, then the API suite, API typecheck, workspace lint, and
   `git diff --check`. Do not execute `db:reset:demo` itself.
5. Update `DEV-DEMO-RESET-01` to `DONE` with objective evidence and commit code,
   tests, plan, and ledger together.

## Acceptance and handoff

The operator later validates manually, with API/cron stopped:

```bash
DEMO_RESET_CONFIRM=RESET_LOCAL_DEMO pnpm --filter @delivery/api db:reset:demo
pnpm --filter @delivery/api db:seed:demo
```

Expected reset output reports PostgreSQL tables and local R2 reset without
listing stored keys. Remote staging/production resources are unchanged by
construction.
