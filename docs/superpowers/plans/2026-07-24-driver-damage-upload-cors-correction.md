# Driver Damage Upload and CORS Correction Plan

> **Execution rule:** run inline in the primary agent only. Follow TDD, preserve
> user-owned ignored environment files and unrelated worktree changes, and do not
> deploy, reset a shared database, or perform provider actions.

**Canonical task:** `OPS-EXCEPTIONS-01`

**Authorization:** the user approved the recommended robust correction on
2026-07-24.

## Problem and verified root cause

The Driver sends the mandatory first damage photo as a bounded raw JPEG/PNG/WebP
body to `POST /driver/orders/:orderId/incidents/damage`. The route is designed to
authorize the Driver, validate the declared type and bytes, rate-limit, normalize
to canonical WebP, write private R2 evidence, and atomically open the incident.

The shared `securityBaseline` executes before the route and recognizes only upload
paths ending in `/logo`, `/photo`, or `/return-photo`. It rejects the damage image
with `415` before route authorization or bounded decoding. CORS executes after that
middleware, so the allowed Driver origin receives no CORS response header and the
browser reports an opaque `Failed to fetch`.

The same omission affects Customer and Driver incident-evidence attachment routes.
The existing Driver return-photo route works only because its suffix happens to be
recognized. This suffix-based policy is fragile and must be replaced with explicit
canonical raw-upload route shapes.

## Approved design

1. Define one explicit, segment-bounded raw-upload path classifier in
   `apps/api/src/middleware/security-baseline.ts` for:
   - `PUT /store/me/logo`;
   - `PUT /store/me/products/:id/photo`;
   - `PUT /driver/orders/:id/return-photo`;
   - `POST /orders/:orderId/incidents/:incidentId/evidence`;
   - `POST /driver/orders/:orderId/incidents/damage`;
   - `POST /driver/orders/:orderId/incidents/:incidentId/evidence`.
2. Keep the classifier narrow: similar prefixes, extra segments, JSON incident
   commands, CSV import, and webhooks do not become upload routes.
3. Use the same classifier for the global body-limit bypass and media-type baseline.
   Each canonical upload route remains responsible for its smaller streaming limit,
   authorization-before-expensive-processing, byte verification, normalization,
   quota, persistence, compensation, and private retrieval.
4. Order middleware so security headers and credentialed CORS wrap global `413`,
   baseline `415`, route/auth errors, and successful responses. Continue echoing
   only origins in `ALLOWED_ORIGINS`; never use wildcard credentialed CORS.
5. Add `X-Incident-Note` to the explicit preflight header allowlist because the
   damage contract accepts an optional bounded private note in that header.
6. Do not change upload size, accepted formats, evidence visibility, incident
   transitions, financial behavior, or authentication semantics.

## Related Driver return/rescue audit

Audit the complete Driver problem-return surface:

- interrupted route with Store return or rescue;
- mandatory and optional damage evidence;
- ordinary return-photo upload and Store return confirmation;
- rescue acceptance, private source access, arrival proof, transfer proof,
  custody transfer, source-unavailable deadline, and completion;
- early `401`, `409`, `413`, and `415` responses as observed by the Driver origin.

The logged rescue `409` is an enforced precondition: transfer was attempted before
arrival, then succeeded after arrival. If the hot rescue DTO can expose only a
boolean derived from the existing accepted arrival proof, add it and gate the
transfer control; do not expose coordinates, proof identifiers, or weaken the API
precondition. Otherwise document the finding without speculative state.

The Web Audio autoplay warning is not a return/upload failure. Do not broaden this
correction into notification-audio behavior unless it blocks the audited flow.

## TDD and implementation steps

1. Extend `apps/api/test/health.test.ts` with red tests proving:
   - all six canonical raw-upload shapes pass the global media-type baseline;
   - near-miss paths remain `415`;
   - allowed origins receive CORS on early `413` and `415`;
   - unknown origins receive no authorization header;
   - incident-note preflight is explicitly allowed.
2. Run the focused health test and record the expected failures.
3. Implement the explicit classifier and middleware ordering in
   `apps/api/src/middleware/security-baseline.ts` and `apps/api/src/app.ts`.
4. Correct the inaccurate multipart comment in
   `apps/api/src/routes/incidents.ts`; the contract is a raw bounded image body.
5. Run the focused health test green.
6. Run existing incident, return, cargo-recovery, rescue-transfer, batch, and
   authorization tests to verify the complete security and operational boundary.
7. Inspect the rescue DTO/UI/tests. If the safe arrival boolean is feasible, first
   add a failing service/UI test, then implement the minimal projection and control
   gating in the exact service/view files.
8. Run API and Driver typechecks, focused UI tests, package tests, lint, build where
   local ignored configuration permits, and `git diff --check`.
9. Update `docs/tasks.md` with objective command/test counts and any remaining
   manual-smoke requirement. Keep `OPS-EXCEPTIONS-01` `PARTIAL` until the approved
   multi-role manual smoke is complete.

## Failure and security invariants

- Authorization remains before image decoding or storage.
- Declared type is not trusted; canonical byte verification/normalization remains
  mandatory.
- Image bodies remain bounded at 5 MiB for incident/return evidence and at each
  existing route-specific policy for Store media.
- Unknown origins never receive `Access-Control-Allow-Origin`.
- Early errors remain structured and now become readable only by configured origins.
- No raw object key, coordinate, private note, credential, token, or provider body
  is added to logs, DTOs, tests, or ledger evidence.
- The rescue transfer API remains the authority and continues returning `409` when
  arrival proof is absent, regardless of UI state.

## Verification commands

```sh
pnpm --filter @delivery/api exec vitest run test/health.test.ts
pnpm --filter @delivery/api exec vitest run test/incidents.routes.test.ts test/returns.routes.test.ts test/cargo-recovery.service.test.ts test/batch.routes.test.ts test/authorization-matrix.routes.test.ts test/authorization-boundary.routes.test.ts
pnpm --filter @delivery/driver exec vitest run src/views/AvailableView.test.ts src/views/DeliveriesView.test.ts src/lib/api.test.ts
pnpm --filter @delivery/api typecheck
pnpm --filter @delivery/driver typecheck
pnpm lint
pnpm --filter @delivery/api test
pnpm --filter @delivery/driver test
pnpm --filter @delivery/driver build
git diff --check
```

**Commit checkpoint:** if the user requests a commit, create one atomic corrective
commit containing code, tests, this plan, and the same-state ledger update, with a
message such as `fix(api): allow canonical incident uploads`. Do not mix unrelated
pre-existing changes into it.
