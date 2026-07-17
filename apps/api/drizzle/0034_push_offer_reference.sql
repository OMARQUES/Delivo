ALTER TABLE "drivers" DROP COLUMN IF EXISTS "fcm_token";--> statement-breakpoint
ALTER TABLE "push_outbox" ADD COLUMN IF NOT EXISTS "reference_id" text;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD COLUMN IF NOT EXISTS "reference_kind" text;
