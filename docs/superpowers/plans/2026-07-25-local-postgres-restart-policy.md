# Local PostgreSQL Restart Policy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use
> `superpowers:executing-plans` to implement this plan inline. Repository rules
> prohibit subagents.

**Goal:** ensure the existing local PostgreSQL Compose service starts again after
a host/Docker restart while still respecting an intentional manual stop.

**Architecture:** keep PostgreSQL 17, the `delivery_pgdata` named volume, port,
credentials, and database unchanged. Add Docker Compose
`restart: unless-stopped` to the existing `postgres` service, then reconcile only
that service and verify the rendered policy plus database readiness.

**Tech Stack:** Docker Engine, Docker Compose, PostgreSQL 17 Alpine.

## Global Constraints

- Preserve `delivery_pgdata` and all database contents.
- Do not reset, migrate, seed, or connect to staging/production.
- Change only the local `postgres` service restart policy.
- A deliberate `docker compose stop postgres` must remain respected.

---

### Task 1: Persist and apply the local PostgreSQL restart policy

**Files:**

- Modify: `docker-compose.yml`
- Modify: `docs/tasks.md`

**Interfaces:**

- Consumes: Docker Compose service `postgres` and named volume `pgdata`.
- Produces: rendered restart policy `unless-stopped` for
  `delivery-postgres-1`.

- [x] **Step 1: Run the failing configuration assertion**

  Run:
  `docker compose config | grep -q "restart: unless-stopped"`

  Expected before implementation: exit `1`, because the rendered service has no
  restart policy and container inspection reports `restart=no`.

- [x] **Step 2: Add the minimal Compose configuration**

  Add `restart: unless-stopped` directly below the PostgreSQL image declaration
  in `docker-compose.yml`.

- [x] **Step 3: Verify the rendered configuration**

  Run:
  `docker compose config | grep -q "restart: unless-stopped"`

  Expected: exit `0`.

- [x] **Step 4: Reconcile only PostgreSQL**

  Run: `docker compose up -d postgres`

  Expected: only the PostgreSQL service is reconciled; `delivery_pgdata`
  remains attached.

- [x] **Step 5: Verify runtime policy and database readiness**

  Run container inspection and require `restart=unless-stopped`; run
  `pg_isready -U postgres -d delivery`; run a read-only transaction containing
  `select current_database()` and roll it back.

  Expected: running container, accepting connections, query result `delivery`,
  and the same named volume attached.

- [x] **Step 6: Record sanitized evidence**

  Mark `DEV-POSTGRES-01` `DONE` only after every check above passes. Record no
  credentials, row data, provider output, or personal data.

- [x] **Step 7: Commit only when explicitly requested**

  If the user requests a commit, stage only `docker-compose.yml`, this plan, and
  the `DEV-POSTGRES-01` ledger hunk, preserving all unrelated worktree changes.
  No commit was requested or created during this execution.
