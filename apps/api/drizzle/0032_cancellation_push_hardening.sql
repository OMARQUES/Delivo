CREATE TYPE "public"."driver_assignment_mode" AS ENUM('GENERAL_POOL', 'SHIFT');--> statement-breakpoint
CREATE TYPE "public"."return_compensation_mode" AS ENUM('GENERAL_POOL', 'SHIFT');--> statement-breakpoint
CREATE TYPE "public"."return_reason" AS ENUM('DELIVERY_FAILED', 'ORDER_CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."push_client" AS ENUM('STORE_WEB', 'DRIVER_WEB');--> statement-breakpoint
CREATE TYPE "public"."push_delivery_status" AS ENUM('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'DISABLED');--> statement-breakpoint
CREATE TYPE "public"."push_target_kind" AS ENUM('FCM_FID');--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'DRIVER_RETURN_ROUTE_CREDIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'STORE_RETURN_ROUTE_DEBIT';--> statement-breakpoint
CREATE TABLE "push_devices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"client" "push_client" NOT NULL,
	"installation_id" text NOT NULL,
	"target_kind" "push_target_kind" DEFAULT 'FCM_FID' NOT NULL,
	"target_id" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_failure_class" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_devices_enabled_target_check" CHECK (not "push_devices"."enabled" or "push_devices"."target_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "push_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_key" text NOT NULL,
	"recipient_user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"reference_id" text,
	"reference_kind" text,
	"order_id" uuid,
	"reason_code" text NOT NULL,
	"requires_return" boolean DEFAULT false NOT NULL,
	"status" "push_delivery_status" DEFAULT 'PENDING' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"leased_until" timestamp with time zone,
	"failure_class" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "driver_assignment_mode" "driver_assignment_mode";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "driver_assignment_pay_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_reason" "return_reason";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_compensation_mode" "return_compensation_mode";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_base_pay_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_bonus_percent" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_bonus_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_total_pay_cents" integer;--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_device_id_push_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."push_devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "push_devices_user_installation_unique" ON "push_devices" USING btree ("user_id","installation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_devices_target_unique" ON "push_devices" USING btree ("target_id") WHERE "push_devices"."target_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "push_outbox_event_device_unique" ON "push_outbox" USING btree ("event_key","device_id");--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_driver_pay_cents";--> statement-breakpoint
ALTER TABLE "drivers" DROP COLUMN "fcm_token";