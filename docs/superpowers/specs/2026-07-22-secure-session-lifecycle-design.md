# Secure Browser Session Lifecycle Design

**Task:** `SEC-SESSIONS-01`
**Status:** Approved design; executable implementation plan ready
**Date:** 2026-07-22
**Scope:** browser sessions for Web (Customer, Store, Admin) and Driver

**Implementation plan:**
[`2026-07-22-secure-session-lifecycle.md`](../plans/2026-07-22-secure-session-lifecycle.md)

## 1. Goal

Replace the current browser session model—which persists both access and rotating
refresh tokens in `localStorage`—with a same-origin, cookie-backed lifecycle that:

- keeps refresh credentials outside script-readable storage;
- keeps access tokens short-lived and memory-only;
- preserves immediate server-side revocation on every authenticated request;
- supports bounded, user-visible device sessions;
- handles rotation, replay, multi-tab concurrency, password changes, logout and
  cleanup without creating ambiguous security states; and
- works on the current separate `workers.dev` Web and Driver hosts without relying
  on third-party cookies or requiring a domain now.

This is a security boundary, not a UI redesign. The implementation may be more
defensive than the repository's usual proportional-engineering baseline, but it
must still reuse PostgreSQL, the existing inbox/outbox/cron patterns and Cloudflare
Worker bindings rather than introduce speculative infrastructure.

## 2. Current verified behavior and risk

The current API already has useful foundations:

- opaque 32-byte refresh tokens are stored only as SHA-256 hashes;
- every refresh rotates the token;
- reuse of a consumed refresh token revokes its family;
- access JWTs carry a family identifier (`sid`) and token version;
- `resolveLivePrincipal` checks account, role, Store state, token version and live
  refresh-family state against PostgreSQL on every authenticated request;
- password recovery and selected identity changes already revoke sessions.

The remaining material risks are:

1. Web and Driver persist access and refresh tokens in `localStorage`. An XSS can
   exfiltrate a complete long-lived refresh family.
2. Rotation currently gives every successor a fresh 30-day expiry, so a family can
   slide indefinitely.
3. There is no first-class session row, active-session cap, inactivity expiry,
   device list or individual revocation UI.
4. Simultaneous refresh from multiple tabs can look like replay and revoke a
   legitimate family.
5. Push registrations are user-bound rather than session-bound, so revoking one
   session cannot reliably stop that browser installation from receiving private
   notifications.
6. Browser authentication calls the public API host directly. Cookie migration on
   the separate `workers.dev` hosts would depend on cross-site cookie behavior.

Cloudflare Access cookies are no longer part of the application topology and, even
when they existed, did not protect the application refresh token stored by the SPA.

## 3. Approved decisions

### 3.1 Session lifetimes

| Role | Active-session cap | Inactivity expiry | Absolute expiry |
| --- | ---: | ---: | ---: |
| Customer | 5 | 7 days | 30 days |
| Driver | 1 | 7 days | 30 days |
| Store | 3 | 72 hours | 14 days |
| Admin | 2 | none separate | 12 hours |

- Access JWT lifetime is 5 minutes for every role.
- Refresh rotation never extends the family's original absolute expiry.
- `lastActivityAt` and inactivity expiry advance only after a successful refresh,
  not on every API read. A five-minute access token therefore provides bounded
  activity precision without a write on every request.
- For Admin, the absolute 12-hour deadline is also the effective activity deadline.
- When a successful new login exceeds the cap, the least recently active session is
  revoked atomically. Ties are deterministic: `last_activity_at`, then
  `created_at`, then `id` ascending.

### 3.2 Sensitive changes

- Password recovery/reset revokes every session, including the current one, and
  requires a new login.
- An authenticated password change revokes all other sessions and replaces the
  current family atomically with a new one.
- Email, role, account status, Store ownership/security linkage and equivalent
  identity changes revoke every affected session.
- Ordinary profile edits do not revoke sessions.
- “Sign out everywhere” revokes the session that executes it as well.

### 3.3 Recent-authentication requirement

Revoking another session, signing out everywhere, changing a password or changing
critical security settings requires authentication within the previous 10 minutes.
If the primary authentication is older, the user re-enters the current password.

Successful confirmation produces an opaque, random step-up grant:

- valid for at most 5 minutes;
- hashed at rest;
- bound to user, current session and an explicit purpose;
- kept only in frontend memory;
- unusable as an access or refresh token; and
- invalid as soon as its parent session, password version or account state changes.

The future MFA task may satisfy the same step-up contract without redesigning the
session-management endpoints.

## 4. Same-origin browser gateway

### 4.1 Production and staging topology

The Web and Driver Workers become thin same-origin gateways:

```text
Web browser    -> delivery-web-*/api/*    -> WebBrowserApi RPC entrypoint    -> API
Driver browser -> delivery-driver-*/api/* -> DriverBrowserApi RPC entrypoint -> API
```

Each frontend Worker receives:

- a module Worker entrypoint;
- an `ASSETS` binding;
- selective `assets.run_worker_first: ["/api/*"]`;
- a Service Binding to exactly one named API RPC entrypoint; and
- the existing SPA asset fallback for all non-API paths.

The API exports two named `WorkerEntrypoint` classes:

- `WebBrowserApi`, which fixes `clientKind=WEB` and permits Customer, Store and
  Admin browser sessions;
- `DriverBrowserApi`, which fixes `clientKind=DRIVER_WEB` and permits only Driver
  browser sessions.

The named entrypoints dispatch into the same route/service layer as the public API
but inject trusted request context without accepting a client-controlled header.
The default public `fetch` entrypoint cannot invoke the browser-session transport.
This uses the Service Binding itself as the capability and does not add an HMAC
secret, nonce protocol or clock dependency.

The gateway must:

- accept only paths beneath `/api/` and rewrite `/api/<path>` to API `/<path>`;
- strip inbound internal/trusted transport headers;
- stream request and response bodies without buffering;
- await the RPC call;
- preserve status, body and distinct `Set-Cookie` headers;
- return sanitized `502`/`503` failures without leaking RPC/provider details;
- add `Cache-Control: no-store` to authentication/session responses; and
- never proxy arbitrary absolute URLs.

Static assets must remain asset-first. The Worker script runs first only for the
gateway path so this change does not route every JS/CSS/image asset through a
smart-placed Worker.

### 4.2 Public API boundary

In staging and production, browser login, session creation, refresh, logout and
session-management operations require trusted RPC browser context. A direct request
to the public API cannot mint or rotate a browser cookie session, even if it forges
headers or sends a plausible `Origin`.

Public Store/catalog/media reads, health endpoints, Mercado Pago webhooks and other
machine-to-machine contracts stay directly reachable as their existing authorization
rules require. The future Capacitor clients are explicitly out of scope: they will
receive a separate native transport using operating-system secure storage rather
than reusing browser cookies or weakening this boundary.

### 4.3 Local development

Vite serves `/api/*` on the same localhost origin and proxies to the local API. The
API may accept this local transport only when all conditions hold:

- `APP_ENV` is exactly `local`;
- `Origin` is exactly an approved local Web or Driver origin;
- the proxy fixes the correct client kind; and
- no staging/production configuration can enable this exception.

Cookie names remain different between Web and Driver because cookies are not scoped
by port. Local development must exercise the same cookie attributes and response
contracts as staging.

## 5. Cookie and CSRF contract

### 5.1 Cookie names and attributes

| Client | Refresh cookie | CSRF cookie |
| --- | --- | --- |
| Web | `__Host-delivery-web-refresh` | `__Host-delivery-web-csrf` |
| Driver | `__Host-delivery-driver-refresh` | `__Host-delivery-driver-csrf` |

Refresh cookies are always:

- `Secure`;
- `HttpOnly`;
- `SameSite=Strict`;
- `Path=/`;
- host-only, with no `Domain` attribute; and
- bounded by the remaining absolute family lifetime through `Max-Age` and
  `Expires`.

CSRF cookies use the same host, path, `Secure` and `SameSite=Strict` attributes but
are intentionally not `HttpOnly`: the SPA must copy the value into
`X-CSRF-Token`. The token is random, stable only for the current family and stored
in PostgreSQL as a hash. It is not an authentication credential by itself.

Cookie parsing rejects duplicate/ambiguous cookie names, malformed encodings,
oversized values and values outside the canonical token format. Cookie deletion
repeats the original security/path attributes with immediate expiration.

### 5.2 CSRF validation

For refresh, logout and all session/security mutations, the API requires every
applicable layer:

1. a valid trusted browser RPC context;
2. exact approved `Origin`, with same-origin `Referer` fallback only where the
   browser legitimately omits `Origin`;
3. `Sec-Fetch-Site: same-origin` when Fetch Metadata is present; any explicit
   cross-site value is rejected;
4. the expected refresh/CSRF cookie names for the trusted client kind;
5. `X-CSRF-Token`; and
6. constant-time-equivalent hash comparison against the current session.

A missing or mismatched CSRF token never rotates the refresh token. If a valid
refresh cookie identifies a family whose CSRF state is missing/corrupt, the family
is revoked and both cookies are cleared rather than leaving a half-valid session.

Login and unauthenticated identity endpoints cannot rely on a session CSRF token.
They require trusted RPC context, exact origin/Fetch Metadata checks, existing
Turnstile/rate limits where applicable and never accept a cross-site credentialed
request.

## 6. Token model

### 6.1 Access token

The access JWT remains a signed bearer token with issuer, audience, `sub`, role,
token version, session ID (`sid`), `jti`, `iat`, `nbf` and `exp`.

- TTL is 5 minutes.
- It is returned in JSON only to a trusted browser gateway request.
- Web and Driver keep it only in Pinia/module memory.
- It is never written to `localStorage`, `sessionStorage`, IndexedDB, a cookie, a
  service-worker cache, logs or analytics.
- Live-principal resolution validates the first-class session row in addition to
  the current account/role/Store checks.

XSS can still use the currently loaded page's short access token. Removing the
long-lived refresh credential from JavaScript bounds that exposure and prevents
offline exfiltration from becoming a 30-day session.

### 6.2 Refresh token

The refresh token remains a 32-byte cryptographically random opaque value. Only its
SHA-256 hash is stored. It appears solely in the appropriate `HttpOnly` cookie and is
never accepted from JSON, query strings, headers controlled by application code or
route parameters.

Each successful refresh transaction:

1. locks and validates the token and parent session;
2. rejects revoked, idle-expired, absolute-expired, wrong-client or invalid-user
   state;
3. claims the current token exactly once;
4. updates session activity/idle expiry without exceeding the absolute expiry;
5. creates one replacement whose expiry equals the family absolute expiry;
6. signs a new 5-minute access token; and
7. commits before returning the replacement cookie.

No raw replacement token is persisted for later recovery. A lost response may
require a fresh login; it must never create a server-side endpoint that can replay or
recover raw refresh material.

### 6.3 Multi-tab concurrency and replay

Frontend coordination uses:

- one in-flight refresh promise per tab;
- `BroadcastChannel` to publish refresh success/logout/session-revocation state;
- Web Locks where supported to serialize refresh across tabs; and
- bounded fallback behavior where those APIs are unavailable.

Backend truth remains authoritative. If an already-consumed token is presented
within 5 seconds of its `usedAt` while the family remains otherwise valid, the API
returns `409 REFRESH_CONCURRENT`:

- no access or refresh token is issued;
- no cookie is overwritten or cleared;
- the family is not revoked; and
- the caller waits for the shared cookie update, then retries once.

Use after the 5-second window is replay. It atomically revokes the entire family,
disables its Push registrations, invalidates step-up grants, records a security
event, clears the caller's cookies and returns the generic invalid-session response.
Other legitimate families remain active.

## 7. Persistence model

### 7.1 `auth_sessions`

One row represents one refresh family and is the source of truth for session state.
Required fields:

- `id` UUID, also used as JWT `sid` and refresh `family_id`;
- `user_id` FK;
- trusted `client_kind` (`WEB` or `DRIVER_WEB`);
- normalized, bounded `browser_family`, `os_family`, `device_class`;
- `authenticated_at`, `created_at`, `last_activity_at`;
- `idle_expires_at`, `absolute_expires_at`;
- `csrf_token_hash`;
- nullable `revoked_at` and allowlisted `revocation_reason`; and
- `updated_at` for deterministic compare-and-set operations.

Indexes support active sessions per user, family lookup and bounded cleanup. Database
checks enforce timestamp ordering and allowlisted client/revocation values. There is
no raw IP, location, User-Agent, hardware identifier, persistent fingerprint or raw
token.

### 7.2 `refresh_tokens`

The existing table remains the token-rotation ledger but gains:

- a foreign key from `family_id` to `auth_sessions.id`;
- a non-negative monotonic generation;
- an invariant that token expiry cannot exceed the family absolute expiry; and
- indexes required for family cleanup and consumed-token replay checks.

The migration deliberately invalidates existing development/staging refresh rows
instead of backfilling insecure browser sessions. The database is disposable and the
task does not preserve compatibility with pre-migration token responses. Migration
from an empty database is mandatory verification.

### 7.3 Step-up grants

`session_step_up_grants` stores only hashed opaque grants with session/user binding,
an allowlisted purpose, creation and expiry. Grants are removed or invalidated when
the session closes or the user's security version changes. They are never returned
to another session and cannot be upgraded into a bearer session.

### 7.4 Security events

Reuse `identity_security_events` and its existing 90-day cleanup. Extend its strict
allowlists for session-created, session-revoked, cap-eviction, refresh-replay,
step-up-success/failure and sensitive-change outcomes. Metadata may contain only
bounded categorical values such as client kind and revocation reason.

The user's security view may expose a safe subset of their own events. Admin logs and
runtime logs contain categorical failure classes and counts only, never token/hash,
CSRF value, cookie, password, IP, full User-Agent or provider body.

### 7.5 Push registration ownership

Every authenticated Push registration is bound to the current `auth_session.id`.
Session revocation, expiry, cap eviction, password reset and replay disable only that
session's devices, or all devices when all sessions are revoked. This prevents a
logged-out browser from continuing to receive order/chat/security notifications.

Push notification bodies for security events are generic. They direct the user to
the security view and never include device metadata or incident details on the lock
screen.

## 8. Session operations and API behavior

All endpoints below are browser-gateway-only in this task.

### 8.1 Session creation and restoration

- Login creates exactly one session after password verification and loginability
  checks. If the request already carries a valid session cookie, that old family is
  revoked as `REAUTHENTICATED` before the new family is committed.
- Customer email confirmation may create a Web session under the same cookie rules.
- Driver email confirmation remains pending approval and does not create an active
  Driver session.
- Initial Store/Admin password setup does not silently create a session unless the
  existing product flow explicitly authenticates the user; otherwise login remains
  required.
- Application startup deletes the legacy auth `localStorage` entry before attempting
  restoration, then calls refresh with the cookie/CSRF header. A missing cookie means
  anonymous state, not an error loop.
- Successful login/confirmation/refresh responses contain `user`, `accessToken` and
  access expiry metadata, but never `refreshToken`.

The trusted client/role matrix is enforced before session insertion. A Driver login
through Web or a Customer/Store/Admin login through Driver fails without creating an
orphan session.

### 8.2 List and revoke

Authenticated users can:

- list only their active sessions;
- see current-session marker, client, normalized device label, creation, last
  activity and absolute expiry;
- revoke the current session (normal logout);
- revoke one other session after recent-auth proof; and
- revoke all sessions after recent-auth proof.

Session IDs are opaque UUIDs and tenant ownership is checked in the mutation itself.
Unknown, already-revoked and cross-user IDs return a non-enumerating result. Revoking
the current session clears both cookies only after durable revocation succeeds.

If PostgreSQL revocation fails, the server returns a sanitized retryable failure and
does not claim that global logout succeeded. The UI may clear its in-memory access
token only when the user explicitly abandons the session, but must distinguish that
local action from confirmed server revocation.

### 8.3 Active cap

Session creation locks the user row, revokes enough least-recent sessions to make
room, disables their Push registrations, invalidates their step-up grants, appends
events and inserts the new session in one transaction. Concurrent logins cannot
exceed the role cap. A failed insertion cannot leave unrelated sessions evicted.

### 8.4 Step-up

The API reports whether the current primary authentication is still within the
10-minute recent-auth window. If not, the frontend asks for the current password and
sends it only to the step-up endpoint. Password verification/dummy work follows
`SEC-PASSWORD-01`, runs outside long transactions and never invokes HIBP.

The resulting grant is supplied in a dedicated header for one allowlisted purpose.
The backend validates its hash, session, user, purpose, expiry and current security
version before the destructive operation.

## 9. Alerts and failure behavior

Refresh replay or security-significant eviction creates, transactionally where
possible:

- durable session/security event;
- generic Push outbox event to other active sessions; and
- best-effort security email outbox item when email is configured and allowed.

Email or Push delivery failure never rolls back revocation. Existing outbox retry and
sanitized failure handling apply. In-app history remains the durable user-visible
source.

Configuration is fail-closed in staging/production. Missing Service Bindings,
unexpected client kind, invalid lifetime policy, missing cookie state or schema drift
cannot fall back to JSON refresh tokens or direct API authentication.

Public errors use stable codes and generic messages. Internal logs may identify the
stage and categorical failure class plus request ID; they must not include user
email, cookies, token material, session metadata or database/provider bodies.

## 10. Cleanup and retention

An isolated bounded cron stage performs idempotent cleanup in dependency order:

1. expired step-up grants;
2. refresh-token hashes more than 7 days beyond family absolute expiry;
3. revoked/expired session rows at least 30 days old and only after dependent
   refresh hashes have completed their absolute-expiry-plus-seven-day window;
4. existing identity security events older than 90 days.

The stage uses bounded batches and does not block email, Push, payment or incident
cron stages. Metrics are aggregate counts such as grants/tokens/sessions/events
deleted and failures; IDs and metadata never appear in logs.

## 11. Frontend behavior

Web and Driver share the session transport/coordinator contract but keep role-specific
stores and UI:

- relative `/api` base URL in browser builds;
- access token and user restored through cookie refresh, never auth storage;
- CSRF header automatically attached to protected session calls;
- one retry after a normal 401, with bounded multi-tab coordination;
- no retry loop for replay, CSRF, expired absolute session or revoked account;
- BroadcastChannel propagation for login refresh, logout and revocation;
- legacy `delivery.auth` and `delivery.driver.auth` removed unconditionally;
- Push installation identifiers may remain in `localStorage`; they are not auth
  credentials and become server-bound to the current session;
- a minimal accessible security page lists sessions and recent safe alerts; and
- messages clearly distinguish expired session, revoked session, concurrent refresh,
  server revocation failure and required recent authentication.

No visual redesign, device fingerprinting, geolocation, trusted-device bypass or
“remember this browser” feature is included.

## 12. Rollout and isolation

Implementation must occur in an isolated worktree and branch created from the latest
`main`, suggested name `feat/secure-session-lifecycle`. It must not modify, reset,
deploy or merge into the user's active `main` workspace while ongoing tests continue.
Ignored environment files and HARs remain user-owned.

Because the token contract is intentionally incompatible and there is no production
data, rollout uses a controlled staging maintenance window rather than dual insecure
and secure transports:

1. complete all local tests and migration-from-zero proof;
2. generate Worker types and validate all three dry-runs;
3. obtain explicit authorization for external mutation;
4. migrate/reset disposable staging as separately authorized;
5. deploy the API entrypoints first;
6. deploy Web and Driver gateways immediately afterward;
7. run direct-API rejection and browser cookie/session smokes; and
8. remove no old path until the new deployment is proven, while never re-enabling
   JSON refresh-token responses.

Deployment, database reset, secret creation, provider action, merge and push are not
authorized by this design document.

## 13. Security invariants

The implementation is unacceptable if any invariant fails:

1. Raw refresh tokens exist only transiently in server memory and an `HttpOnly`
   cookie.
2. Access/refresh/step-up tokens never enter persistent browser storage, logs,
   analytics, URLs, HTML, service-worker caches or PostgreSQL in raw form.
3. Public API callers cannot mint or rotate browser sessions.
4. Session client kind comes from a private named RPC entrypoint, never request JSON
   or a public header.
5. Refresh rotation never extends absolute lifetime.
6. Expired/revoked/account-invalid/session-invalid state fails closed on every
   authenticated request.
7. Multi-tab concurrency cannot revoke a family inside the approved five-second
   collision window and cannot mint a token from a consumed credential.
8. Replay outside that window revokes exactly the compromised family and generates
   durable evidence.
9. Active-session caps hold under concurrent login.
10. Revocation stops access, refresh, step-up and Push delivery for that session.
11. Password/identity changes follow the approved all/current-session rules
    atomically.
12. Cross-user session IDs and metadata never authorize or disclose another user's
    session.
13. Cookie/CSRF/origin failures never silently fall back to bearer persistence.
14. Cleanup cannot delete a live family or leak identifiers.

## 14. Acceptance criteria

### Backend and data

- [ ] First-class sessions, refresh generations and step-up grants have database
      constraints, indexes and a clean migration-from-zero proof.
- [ ] Role-specific caps/lifetimes and fixed absolute expiry are enforced atomically.
- [ ] Rotation, five-second concurrent collision, replay revocation and failed/lost
      response behavior are covered.
- [ ] Live-principal checks use active session state and preserve existing account,
      role and Store error precedence.
- [ ] Password reset, authenticated password change, role/status/Store changes,
      logout, revoke-one and revoke-all have explicit revocation tests.
- [ ] Push devices are session-bound and disabled with the owning session.
- [ ] Security events and cleanup use strict metadata/retention boundaries.

### Browser boundary

- [ ] Web and Driver use private named RPC entrypoints and `/api/*`; assets remain
      asset-first.
- [ ] Direct public-API browser auth is rejected in staging/production, including
      forged transport headers.
- [ ] Local Vite proxy behavior cannot be enabled outside `APP_ENV=local`.
- [ ] Refresh cookie flags/names/deletion and separate localhost Web/Driver cookies
      have contract tests.
- [ ] CSRF, Origin/Referer and Fetch Metadata checks reject missing, mismatched,
      duplicate and cross-site inputs without token rotation.
- [ ] Browser JSON responses never contain `refreshToken`.

### Frontends and UX

- [ ] Web and Driver contain no access/refresh persistence and erase legacy auth
      keys on startup.
- [ ] Reload restores a valid session through cookie refresh; closed/revoked sessions
      become anonymous without loops.
- [ ] Multi-tab refresh/logout/replay behavior is bounded and deterministic.
- [ ] Session list, current marker, revoke one/all and step-up work with accessible
      minimal UI in both apps.
- [ ] Safe security alerts are visible; Push/email failure does not misrepresent
      revocation state.

### Verification gates

- [ ] Focused API, shared, Web and Driver session/auth tests pass.
- [ ] Full `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build` and
      `git diff --check` pass from a clean worktree.
- [ ] Web/Driver staging builds and all three Wrangler staging dry-runs pass with no
      unintended binding drift.
- [ ] Sanitized local cookie-jar smoke covers login, refresh, rotation, logout,
      logout-all, role caps and direct API rejection.
- [ ] Authorized staging smoke covers Web/Driver reload, multiple tabs, separate
      cookies, replay, password reset and direct API rejection in at least Chromium
      and Firefox-class browser behavior.
- [ ] `docs/tasks.md` records exact test counts, dry-run results and remaining external
      evidence before the task becomes `DONE`.

## 15. Explicit non-scope

- Capacitor/native session transport and secure OS storage.
- Google OAuth or provider account linking.
- MFA implementation; only its future step-up integration point is preserved.
- “Trusted device”, biometric login, passkeys or risk-based authentication.
- IP/location tracking, device fingerprinting or external session intelligence.
- Custom domain acquisition or production deployment.
- A general API gateway, WAF replacement or unrelated frontend refactor.
- Backfill or compatibility with existing development refresh-token JSON contracts.

## 16. References

- [OWASP Session Management Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)
- [OAuth 2.0 Security Best Current Practice — RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700)
- [OAuth 2.0 for Browser-Based Applications draft](https://datatracker.ietf.org/doc/draft-ietf-oauth-browser-based-apps/22/)
- [MDN `Set-Cookie`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie)
- [Cloudflare Service Bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/)
- [Cloudflare Service Binding RPC](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/rpc/)
- [Cloudflare RPC transferable `Request`/`Response`](https://developers.cloudflare.com/workers/runtime-apis/rpc/)
- [Cloudflare Static Assets bindings and selective `run_worker_first`](https://developers.cloudflare.com/workers/static-assets/binding/)
