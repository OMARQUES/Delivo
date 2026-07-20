# Repository agent instructions

## No subagents

Never create, dispatch, delegate to, or use subagents in this repository. Perform all
planning, research, review, implementation, and verification inline in the primary
agent. Do not call subagent or delegation tools even when work could be parallelized or
a skill recommends multi-agent execution. If a skill or plan offers a subagent workflow,
use its inline equivalent instead. Only a later explicit user instruction that
specifically revokes this repository rule may change it.

## Task source of truth

`docs/tasks.md` is the canonical source of truth for all planned, active,
partially completed, blocked, and completed work in this repository.

Every agent working in this repository must:

1. Read `docs/tasks.md` before proposing, planning, or implementing work.
2. Register every new task in `docs/tasks.md` before creating its detailed spec
   or implementation plan.
3. Update the task entry whenever scope, decisions, dependencies, priority,
   acceptance criteria, status, evidence, or implementation state changes.
4. Update `docs/tasks.md` in the same commit as the change that starts,
   partially implements, completes, blocks, supersedes, or reopens a task.
5. Never mark a task `DONE` without recording objective verification evidence.
6. Treat older files under `docs/superpowers/specs/` and
   `docs/superpowers/plans/` as supporting history. If they disagree with
   `docs/tasks.md`, the ledger wins and the conflicting document must be
   reconciled or explicitly marked superseded.
7. Use stable task IDs. Do not recycle or rename an ID after it has been
   referenced by a commit, spec, plan, or another task.
8. Preserve user-owned ignored environment files and secrets. A task entry and
   its evidence must never contain credentials, tokens, personal data,
   verification codes, or provider response bodies.

Allowed statuses are `PROPOSED`, `DECISION_REQUIRED`, `READY`, `IN_PROGRESS`,
`PARTIAL`, `BLOCKED`, `DONE`, and `SUPERSEDED`.

`READY` means that a task is sufficiently specified; it does not authorize
implementation. Agents must receive an explicit user request to implement a task.
Creating or updating the ledger/specs is documentation work only and must never
silently start product, infrastructure, provider, or production changes.

Each task entry must contain, at minimum: status, priority, objective, scope,
dependencies, governing decisions or linked spec, acceptance criteria, and
verification evidence or the exact evidence still required.

## Planning workflow

Use one approval cycle by default. Ask the questions needed to resolve scope,
behavior, security, and product decisions one at a time. Once those decisions
are resolved, proceed directly to one detailed implementation plan; do not first
write a separate spec, wait for approval, and then repeat the same material in a
second plan unless the user explicitly requests both documents.

The implementation plan is the executable specification for that task. It must
contain enough context for an agent with no conversation history: problem and
current behavior, root cause when applicable, approved decisions, scope and
non-scope, invariants, affected interfaces/data, failure and security behavior,
exact files, TDD steps, verification commands, commits, and ledger updates.
After the last necessary decision, summarize the settled design briefly and
write the plan without another approval pause. A `READY` plan still does not
authorize implementation.

A separate design/spec document is justified only when explicitly requested or
when the work contains multiple independently decidable subsystems, a major
architectural migration, or unresolved high-risk/regulated decisions that cannot
be represented clearly in one implementation plan. Avoid duplicating identical
requirements across a spec and plan.

## Proportional engineering

Design for the stated operating target of roughly 5,000–10,000 orders per month.
Implement the smallest coherent change that fully satisfies the current task and
its acceptance criteria, following existing repository patterns. Do not add
speculative abstractions, infrastructure, services, queues, caches, sharding,
generic frameworks, or unrelated refactors merely for hypothetical millions of
users. Prefer the existing PostgreSQL inbox/outbox/lease/cron patterns when they
meet the requirement.

Proportional scope never weakens correctness or security. Preserve strict
authorization and tenant isolation, data minimization, secret hygiene, bounded
external I/O, financial idempotency, transactional consistency, race handling,
safe retries, sanitized observability, accessibility, and focused automated
tests. When future scale may require a different architecture, document the
measurable trigger and defer the extra machinery instead of implementing it now.

## User-upload security boundary

Every current or future feature that accepts a file, image, attachment, document,
audio, video, archive, or other user-controlled binary must pass through the
repository's centralized upload-security boundary before bytes become durable or
publicly retrievable. Never trust the filename, extension, declared `Content-Type`,
client-side validation, or provider metadata by itself.

At minimum, the feature must authenticate and authorize the owner before expensive
processing or storage, enforce streaming byte and decoded-resource limits, verify
content from bytes with an allowlist, safely decode and normalize/re-encode supported
formats when applicable, generate server-controlled immutable keys, store a canonical
safe content type, enforce tenant quota, compensate failed/racing persistence, and
participate in orphan cleanup. Executable or active formats must be rejected unless a
later task defines an equally strict, reviewed sandbox. Tests must cover malformed,
spoofed, polyglot, decompression/resource-exhaustion, cross-tenant, quota-race, and
storage/DB failure cases appropriate to the media type. Do not add a second ad-hoc
upload path that bypasses this boundary.
