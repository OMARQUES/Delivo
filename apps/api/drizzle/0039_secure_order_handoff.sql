CREATE TYPE "public"."customer_handoff_code_mode" AS ENUM('FIXED', 'PER_ORDER');--> statement-breakpoint
CREATE TYPE "public"."handoff_attempt_purpose" AS ENUM('DELIVERY', 'CUSTOMER_PICKUP');--> statement-breakpoint
CREATE TYPE "public"."pickup_confirmation_mode" AS ENUM('CLICK', 'QR', 'NONE');--> statement-breakpoint
CREATE TABLE "handoff_code_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"purpose" "handoff_attempt_purpose" NOT NULL,
	"actor_id" uuid NOT NULL,
	"code_version" integer NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "handoff_code_attempts_count_range" CHECK ("handoff_code_attempts"."attempt_count" between 0 and 5)
);
--> statement-breakpoint
CREATE TABLE "order_handoff_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_role" text NOT NULL,
	"actor_id" uuid,
	"reason" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pickup_handoff_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid,
	"batch_id" uuid,
	"assignment_generation" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pickup_handoff_challenges_resource_xor" CHECK (num_nonnulls("pickup_handoff_challenges"."order_id", "pickup_handoff_challenges"."batch_id") = 1)
);
--> statement-breakpoint
CREATE TABLE "store_setting_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"store_id" uuid NOT NULL,
	"key" text NOT NULL,
	"previous_value" text NOT NULL,
	"new_value" text NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"request_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "platform_setting_events" ALTER COLUMN "previous_value" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "platform_setting_events" ALTER COLUMN "new_value" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "handoff_code_mode" "customer_handoff_code_mode" DEFAULT 'FIXED' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "handoff_code_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "pickup_confirmation_mode" "pickup_confirmation_mode" DEFAULT 'CLICK' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pickup_confirmation_mode_snapshot" "pickup_confirmation_mode";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "pickup_assignment_generation" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "customer_handoff_confirm_available_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "customer_handoff_confirm_reason" text;--> statement-breakpoint
ALTER TABLE "delivery_batches" ADD COLUMN "pickup_confirmation_mode_snapshot" "pickup_confirmation_mode";--> statement-breakpoint
ALTER TABLE "delivery_batches" ADD COLUMN "pickup_assignment_generation" uuid;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "general_pool_pickup_proof_required" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD CONSTRAINT "handoff_code_attempts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD CONSTRAINT "handoff_code_attempts_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_handoff_events" ADD CONSTRAINT "order_handoff_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_handoff_events" ADD CONSTRAINT "order_handoff_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" ADD CONSTRAINT "pickup_handoff_challenges_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" ADD CONSTRAINT "pickup_handoff_challenges_batch_id_delivery_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."delivery_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_setting_events" ADD CONSTRAINT "store_setting_events_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "store_setting_events" ADD CONSTRAINT "store_setting_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "handoff_code_attempts_scope_unique" ON "handoff_code_attempts" USING btree ("order_id","purpose","actor_id","code_version");--> statement-breakpoint
CREATE INDEX "order_handoff_events_order_idx" ON "order_handoff_events" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pickup_handoff_challenges_active_order_unique" ON "pickup_handoff_challenges" USING btree ("order_id","assignment_generation") WHERE "pickup_handoff_challenges"."consumed_at" is null and "pickup_handoff_challenges"."order_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pickup_handoff_challenges_active_batch_unique" ON "pickup_handoff_challenges" USING btree ("batch_id","assignment_generation") WHERE "pickup_handoff_challenges"."consumed_at" is null and "pickup_handoff_challenges"."batch_id" is not null;--> statement-breakpoint
CREATE INDEX "pickup_handoff_challenges_expiry_idx" ON "pickup_handoff_challenges" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "store_setting_events_store_idx" ON "store_setting_events" USING btree ("store_id","created_at");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_handoff_code_version_min" CHECK ("users"."handoff_code_version" >= 1);
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_pickup_snapshot_coherent" CHECK (("orders"."pickup_confirmation_mode_snapshot" is null) = ("orders"."pickup_assignment_generation" is null));
--> statement-breakpoint
ALTER TABLE "delivery_batches" ADD CONSTRAINT "delivery_batches_pickup_snapshot_coherent" CHECK (("delivery_batches"."pickup_confirmation_mode_snapshot" is null) = ("delivery_batches"."pickup_assignment_generation" is null));
