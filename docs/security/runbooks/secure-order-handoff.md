# Runbook — secure order handoff

Use only disposable local data and test identities. Never record codes, PINs, QR
tokens, secrets, order/customer/store IDs, personal data, or response bodies in
the evidence. Keep API, Web, Driver, and cron terminals visible while testing.

## Prerequisites

- Reset and seed the disposable local database.
- Set an independent, ignored `HANDOFF_CODE_SECRET` with at least 32 random bytes.
- Start API, Web, Driver, and the local scheduled trigger.
- Use separate clean browser profiles for Customer, Store, Driver, and ADMIN.
- Keep polling disabled only while proving Push; re-enable it afterward as the
  production fallback.

## Scenarios

Record each line as `PASS` or `FAIL` only.

1. **Fixed code and active rotation:** create a CASH delivery, confirm that its
   code is immediately visible, rotate the fixed code, refresh the order, and
   prove only the new code completes it.
2. **Per-order and mode changes:** switch to per-order, create two orders and
   confirm different codes; switch back to fixed during an active order and
   prove only the current fixed code works.
3. **Online visibility:** create PIX and card orders; confirm `handoff` is absent
   before authoritative approval and visible immediately afterward.
4. **Pool enforcement:** set a Store to `NONE`, keep the global pool requirement
   enabled, assign from the general pool, and confirm the snapshot is `CLICK`.
5. **Pickup modes:** prove shift `NONE`, Store `CLICK`, QR scan, QR renewal after
   15 minutes, replay rejection, and confirmed `QR_FALLBACK`. A failed action
   must leave order state unchanged.
6. **Batch atomicity:** collect a multi-order batch once, then create another and
   remove/cancel a member; prove the prior PIN/QR no longer works and no partial
   collection occurs.
7. **Receipt:** complete one Driver delivery and one Customer pickup using the
   current six-digit Customer code. Store/Driver must never receive that code in
   an API response.
8. **Fallback:** submit one wrong code, confirm one Customer Push and one
   self-confirm button, then complete through that button exactly once.
9. **Attempt lock:** submit five wrong codes, confirm the same generic failure
   during the 60-second lock, wait for expiry, then prove recovery and code
   rotation invalidation.
10. **ADMIN override:** load one exact eligible order, supply an approved reason
    and a 10–500 character note, explicitly confirm, and prove all other roles
    are denied.
11. **Offline:** disconnect before pickup/receipt confirmation; confirm no local
    optimistic transition, reconnect, reload authoritative state, and retry.
12. **Sanitization:** inspect handoff attempts/events, order events, Push outbox,
    and API logs. Confirm none contains raw code, PIN, QR token, secret, submitted
    value, or provider body.

## Evidence

```text
date_utc:
source_commit:
fixed_rotation: PASS|FAIL
per_order_mode_changes: PASS|FAIL
online_visibility: PASS|FAIL
general_pool_enforcement: PASS|FAIL
pickup_modes_and_qr: PASS|FAIL
batch_atomicity: PASS|FAIL
delivery_and_customer_pickup: PASS|FAIL
customer_fallback: PASS|FAIL
attempt_lock_and_recovery: PASS|FAIL
admin_override_and_role_denial: PASS|FAIL
offline_fail_closed: PASS|FAIL
logs_and_persistence_sanitized: PASS|FAIL
notes_without_ids_pii_codes_tokens_or_secrets:
```

Any `FAIL` keeps `ORDER-HANDOFF-02` open. Do not deploy or mark it `DONE` from
automated evidence alone.
