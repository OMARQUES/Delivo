CREATE TYPE "public"."fulfillment_command_actor_kind" AS ENUM('USER', 'SYSTEM_DEADLINE');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_command_status" AS ENUM('STARTED', 'COMPLETED');--> statement-breakpoint
CREATE TABLE "fulfillment_command_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_kind" "fulfillment_command_actor_kind" NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_role" text,
	"command_type" text NOT NULL,
	"resource_id" text NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"input_hash" text NOT NULL,
	"status" "fulfillment_command_status" DEFAULT 'STARTED' NOT NULL,
	"result_code" text,
	"result_resource_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "fulfillment_command_receipts_actor_coherent" CHECK (("fulfillment_command_receipts"."actor_kind" = 'USER' and "fulfillment_command_receipts"."actor_role" in ('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM') and "fulfillment_command_receipts"."actor_role" <> 'SYSTEM')
        or ("fulfillment_command_receipts"."actor_kind" = 'SYSTEM_DEADLINE' and "fulfillment_command_receipts"."actor_role" is null)),
	CONSTRAINT "fulfillment_command_receipts_command_bounded" CHECK (char_length("fulfillment_command_receipts"."command_type") between 1 and 64),
	CONSTRAINT "fulfillment_command_receipts_resource_bounded" CHECK (char_length("fulfillment_command_receipts"."resource_id") between 1 and 200),
	CONSTRAINT "fulfillment_command_receipts_hash_valid" CHECK ("fulfillment_command_receipts"."input_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "fulfillment_command_receipts_completed_coherent" CHECK (("fulfillment_command_receipts"."status" = 'COMPLETED') =
        ("fulfillment_command_receipts"."completed_at" is not null and "fulfillment_command_receipts"."result_code" is not null)),
	CONSTRAINT "fulfillment_command_receipts_result_code_bounded" CHECK ("fulfillment_command_receipts"."result_code" is null or char_length("fulfillment_command_receipts"."result_code") between 1 and 64),
	CONSTRAINT "fulfillment_command_receipts_result_resource_bounded" CHECK ("fulfillment_command_receipts"."result_resource_id" is null or char_length("fulfillment_command_receipts"."result_resource_id") between 1 and 200)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_command_receipts_scope_unique" ON "fulfillment_command_receipts" USING btree ("actor_kind","actor_id","command_type","resource_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "fulfillment_command_receipts_created_idx" ON "fulfillment_command_receipts" USING btree ("created_at");