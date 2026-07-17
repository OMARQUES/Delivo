CREATE TYPE "public"."cancellation_code" AS ENUM('CUSTOMER_FAST', 'CUSTOMER_DELAYED', 'STORE_DECISION', 'STORE_ACCEPT_TIMEOUT', 'PAYMENT_EXPIRED', 'PAYMENT_REJECTED', 'AMENDMENT_REJECTED');--> statement-breakpoint
CREATE TABLE "platform_setting_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"previous_value" integer NOT NULL,
	"new_value" integer NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"request_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"store_acceptance_timeout_minutes" integer NOT NULL,
	"delayed_cancellation_minutes" integer NOT NULL,
	"return_route_bonus_percent" integer NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_acceptance_range" CHECK ("store_acceptance_timeout_minutes" BETWEEN 1 AND 180);--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_delayed_range" CHECK ("delayed_cancellation_minutes" BETWEEN 1 AND 1440);--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_bonus_range" CHECK ("return_route_bonus_percent" BETWEEN 0 AND 100);--> statement-breakpoint
INSERT INTO "platform_settings" ("id", "store_acceptance_timeout_minutes", "delayed_cancellation_minutes", "return_route_bonus_percent")
VALUES ('GLOBAL', 10, 90, 50)
ON CONFLICT ("id") DO NOTHING;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "store_acceptance_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "store_accepted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "late_cancellation_eligible_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cancellation_code" "cancellation_code";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_setting_events" ADD CONSTRAINT "platform_setting_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "orders_acceptance_deadline_idx" ON "orders" USING btree ("status","store_acceptance_deadline_at");--> statement-breakpoint
CREATE INDEX "orders_late_cancel_idx" ON "orders" USING btree ("status","late_cancellation_eligible_at");
