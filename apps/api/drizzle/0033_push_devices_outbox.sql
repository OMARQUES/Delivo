CREATE TYPE "public"."push_client" AS ENUM('STORE_WEB', 'DRIVER_WEB');--> statement-breakpoint
CREATE TYPE "public"."push_delivery_status" AS ENUM('PENDING', 'PROCESSING', 'SENT', 'FAILED', 'DISABLED');--> statement-breakpoint
ALTER TABLE "drivers" DROP COLUMN IF EXISTS "fcm_token";--> statement-breakpoint
CREATE TABLE "push_devices" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "client" "push_client" NOT NULL,
  "installation_id" text NOT NULL,
  "token" text NOT NULL,
  "enabled" boolean DEFAULT true NOT NULL,
  "last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
  "disabled_at" timestamp with time zone,
  "failure_count" integer DEFAULT 0 NOT NULL,
  "last_failure_class" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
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
);--> statement-breakpoint
ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_device_id_push_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."push_devices"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "push_devices_user_installation_unique" ON "push_devices" USING btree ("user_id", "installation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "push_devices_token_unique" ON "push_devices" USING btree ("token");--> statement-breakpoint
CREATE UNIQUE INDEX "push_outbox_event_device_unique" ON "push_outbox" USING btree ("event_key", "device_id");--> statement-breakpoint
