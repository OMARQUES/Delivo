ALTER TABLE "order_amendments" ADD COLUMN "expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "amendment_response_timeout_minutes" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
CREATE INDEX "order_amendments_expiry_idx" ON "order_amendments" USING btree ("status","expires_at","created_at");