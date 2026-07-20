# HIBP range response correction implementation plan

> **Task:** `SEC-PASSWORD-COR-01`  
> **Execution:** inline only, no subagents; TDD; isolated worktree.

**Goal:** accept current valid Pwned Passwords range responses without weakening
privacy, resource bounds, parsing, timeout, or fail-open behavior.

**Architecture:** keep the existing `PwnedPasswordsChecker` and its bounded
stream reader. Replace the obsolete independent line-count ceiling with the
existing byte-bound model, raising that byte ceiling from 128 KiB to 512 KiB;
the canonical per-line parser and `Number.isSafeInteger` remain the validation
boundary. No new component or dependency is introduced.

**Tech Stack:** TypeScript, Workers Fetch/Web Crypto, Vitest.

## Global constraints

- Send only five uppercase SHA-1 prefix characters to the official HTTPS range endpoint.
- Preserve `Add-Padding: true`, honest `User-Agent`, three-second timeout and no retry/API key.
- Never log or persist password, full SHA-1, prefix, suffix, HIBP body or breach count.
- HIBP failure remains warning-only and fail-open.
- Do not change password policy, UI, hashing, provider configuration or environment files.

### Task 1: Correct bounded HIBP parsing

**Files:**
- Modify: `apps/api/test/pwned-passwords.test.ts`
- Modify: `apps/api/src/security/pwned-passwords.ts`
- Modify: `docs/tasks.md`

**Interfaces:** preserve `PwnedPasswordsChecker.assess(password): Promise<PasswordRisk>`.

- [ ] Add a regression test with at least 2,001 distinct, canonical SHA-1 suffix
      rows plus the requested suffix; assert `PWNED`. This test must fail as
      `UNAVAILABLE`/`OVERSIZE` against the current 1,200-line implementation.
- [ ] Update the oversize-body test to use 512 KiB plus one byte and retain the
      expected sanitized `OVERSIZE` warning.
- [ ] Remove `MAX_LINES` and the `OVERSIZE_LINES` branch. Set
      `MAX_BODY_BYTES = 512 * 1024`; leave the streaming cancellation and every
      per-line/duplicate/count validation unchanged.
- [ ] Run `pnpm --filter @delivery/api exec vitest run test/pwned-passwords.test.ts`
      and verify all focused tests pass.
- [ ] Run `pnpm --filter @delivery/api typecheck`, `pnpm lint`,
      `pnpm --filter @delivery/api test`, and `git diff --check`.
- [ ] Update the ledger to `DONE` with sanitized numerical evidence and commit
      code, test, plan and ledger together. Do not perform registration, reset,
      deploy or any external mutation.
