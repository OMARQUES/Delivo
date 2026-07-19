-- Migration compatibility: collapse any legacy duplicate PROCESSING rows for the same
-- resource before the partial unique index. Keep the newest lease PROCESSING; return the
-- rest to an immediately-due PENDING state. Receipts and terminal rows are never touched.
UPDATE "payment_webhook_inbox"
SET "status" = 'PENDING', "lease_owner" = NULL, "leased_until" = NULL, "next_attempt_at" = now(), "updated_at" = now()
WHERE "status" = 'PROCESSING'
  AND "id" NOT IN (
    SELECT DISTINCT ON ("provider", "topic", "resource_id") "id"
    FROM "payment_webhook_inbox"
    WHERE "status" = 'PROCESSING'
    ORDER BY "provider", "topic", "resource_id", "leased_until" DESC NULLS LAST, "updated_at" DESC
  );--> statement-breakpoint
CREATE UNIQUE INDEX "payment_webhook_inbox_active_resource_unique" ON "payment_webhook_inbox" USING btree ("provider","topic","resource_id") WHERE "payment_webhook_inbox"."status" = 'PROCESSING';