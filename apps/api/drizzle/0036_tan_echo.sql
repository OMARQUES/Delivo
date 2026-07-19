-- Migration compatibility: before the partial unique index, keep at most one PROCESSING
-- row per resource and only when it holds a valid, still-future lease. Every other
-- PROCESSING row (null/expired lease, or a duplicate of the same resource) returns to an
-- immediately-due PENDING state so no broken lease can block a resource. Receipts and
-- terminal rows (PROCESSED/REVIEW_REQUIRED) are never touched.
UPDATE "payment_webhook_inbox"
SET "status" = 'PENDING', "lease_owner" = NULL, "leased_until" = NULL, "next_attempt_at" = now(), "updated_at" = now()
WHERE "status" = 'PROCESSING'
  AND "id" NOT IN (
    SELECT DISTINCT ON ("provider", "topic", "resource_id") "id"
    FROM "payment_webhook_inbox"
    WHERE "status" = 'PROCESSING' AND "lease_owner" IS NOT NULL AND "leased_until" > now()
    ORDER BY "provider", "topic", "resource_id", "leased_until" DESC
  );--> statement-breakpoint
CREATE UNIQUE INDEX "payment_webhook_inbox_active_resource_unique" ON "payment_webhook_inbox" USING btree ("provider","topic","resource_id") WHERE "payment_webhook_inbox"."status" = 'PROCESSING';