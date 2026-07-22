CREATE TYPE "public"."driver_conversation_access" AS ENUM('ACTIVE', 'TERMINAL_RETAINED', 'REVOKED');--> statement-breakpoint
CREATE TYPE "public"."order_conversation_kind" AS ENUM('CUSTOMER_STORE', 'CUSTOMER_DRIVER', 'STORE_DRIVER');--> statement-breakpoint
CREATE TYPE "public"."order_message_kind" AS ENUM('USER');--> statement-breakpoint
CREATE TYPE "public"."support_escalation_reason" AS ENUM('ORDER_DELAY', 'CANNOT_CONTACT', 'ADDRESS_OR_ACCESS', 'ITEM_PROBLEM', 'PAYMENT_OR_REFUND', 'CANCELLATION', 'DRIVER_OR_DELIVERY_PROBLEM', 'SAFETY', 'OTHER');--> statement-breakpoint
CREATE TYPE "public"."support_escalation_status" AS ENUM('OPEN', 'CLOSED');--> statement-breakpoint
CREATE TYPE "public"."support_resolution_code" AS ENUM('RESOLVED', 'NO_ACTION_REQUIRED', 'DUPLICATE', 'NO_RESPONSE', 'POLICY_DECLINED', 'PARTICIPANT_REASSIGNED', 'OTHER');--> statement-breakpoint
CREATE TABLE "order_conversation_reads" (
	"conversation_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"last_read_sequence" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_conversation_reads_conversation_id_user_id_pk" PRIMARY KEY("conversation_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "order_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"kind" "order_conversation_kind" NOT NULL,
	"driver_user_id" uuid,
	"driver_generation" uuid,
	"driver_access" "driver_conversation_access",
	"access_ended_at" timestamp with time zone,
	"access_ended_reason" text,
	"terminal_at" timestamp with time zone,
	"purge_after" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_conversations_driver_fields_coherent" CHECK (("order_conversations"."kind" = 'CUSTOMER_STORE' and "order_conversations"."driver_user_id" is null and "order_conversations"."driver_generation" is null and "order_conversations"."driver_access" is null)
        or ("order_conversations"."kind" <> 'CUSTOMER_STORE' and "order_conversations"."driver_user_id" is not null and "order_conversations"."driver_generation" is not null and "order_conversations"."driver_access" is not null)),
	CONSTRAINT "order_conversations_access_ended_pair" CHECK (("order_conversations"."access_ended_at" is null) = ("order_conversations"."access_ended_reason" is null)),
	CONSTRAINT "order_conversations_revoked_ended" CHECK ("order_conversations"."driver_access" is distinct from 'REVOKED' or "order_conversations"."access_ended_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "order_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sequence" bigserial NOT NULL,
	"conversation_id" uuid NOT NULL,
	"sender_user_id" uuid NOT NULL,
	"sender_role" text NOT NULL,
	"kind" "order_message_kind" DEFAULT 'USER' NOT NULL,
	"content" text,
	"content_purged_at" timestamp with time zone,
	"client_message_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_messages_sender_role_valid" CHECK ("order_messages"."sender_role" in ('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN')),
	CONSTRAINT "order_messages_content_purge_coherent" CHECK (("order_messages"."content" is null) = ("order_messages"."content_purged_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "order_support_escalations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"opener_user_id" uuid NOT NULL,
	"opener_role" text NOT NULL,
	"reason" "support_escalation_reason" NOT NULL,
	"opening_message_id" uuid NOT NULL,
	"opening_request_key" uuid NOT NULL,
	"status" "support_escalation_status" DEFAULT 'OPEN' NOT NULL,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	"closer_admin_id" uuid,
	"resolution_code" "support_resolution_code",
	"internal_note" text,
	"resolution_note_purged_at" timestamp with time zone,
	"close_request_key" uuid,
	CONSTRAINT "order_support_escalations_opener_role_valid" CHECK ("order_support_escalations"."opener_role" in ('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN')),
	CONSTRAINT "order_support_escalations_status_coherent" CHECK (("order_support_escalations"."status" = 'OPEN' and "order_support_escalations"."closed_at" is null and "order_support_escalations"."closer_admin_id" is null and "order_support_escalations"."resolution_code" is null and "order_support_escalations"."close_request_key" is null)
        or ("order_support_escalations"."status" = 'CLOSED' and "order_support_escalations"."closed_at" is not null and "order_support_escalations"."closer_admin_id" is not null and "order_support_escalations"."resolution_code" is not null and "order_support_escalations"."close_request_key" is not null)),
	CONSTRAINT "order_support_escalations_note_purge_coherent" CHECK ("order_support_escalations"."resolution_note_purged_at" is null or "order_support_escalations"."internal_note" is null)
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "communication_driver_generation" uuid;--> statement-breakpoint
ALTER TABLE "order_conversation_reads" ADD CONSTRAINT "order_conversation_reads_conversation_id_order_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."order_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversation_reads" ADD CONSTRAINT "order_conversation_reads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_conversation_id_order_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."order_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_messages" ADD CONSTRAINT "order_messages_sender_user_id_users_id_fk" FOREIGN KEY ("sender_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_support_escalations" ADD CONSTRAINT "order_support_escalations_conversation_id_order_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."order_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_support_escalations" ADD CONSTRAINT "order_support_escalations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_support_escalations" ADD CONSTRAINT "order_support_escalations_opener_user_id_users_id_fk" FOREIGN KEY ("opener_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_support_escalations" ADD CONSTRAINT "order_support_escalations_opening_message_id_order_messages_id_fk" FOREIGN KEY ("opening_message_id") REFERENCES "public"."order_messages"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_support_escalations" ADD CONSTRAINT "order_support_escalations_closer_admin_id_users_id_fk" FOREIGN KEY ("closer_admin_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_conversations_order_idx" ON "order_conversations" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_conversations_driver_idx" ON "order_conversations" USING btree ("driver_user_id") WHERE "order_conversations"."driver_user_id" is not null;--> statement-breakpoint
CREATE INDEX "order_conversations_purge_idx" ON "order_conversations" USING btree ("purge_after") WHERE "order_conversations"."purge_after" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "order_conversations_customer_store_unique" ON "order_conversations" USING btree ("order_id") WHERE "order_conversations"."kind" = 'CUSTOMER_STORE';--> statement-breakpoint
CREATE UNIQUE INDEX "order_conversations_driver_identity_unique" ON "order_conversations" USING btree ("order_id","kind","driver_generation") WHERE "order_conversations"."driver_generation" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "order_messages_client_key_unique" ON "order_messages" USING btree ("conversation_id","sender_user_id","client_message_id");--> statement-breakpoint
CREATE INDEX "order_messages_conversation_seq_idx" ON "order_messages" USING btree ("conversation_id","sequence" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "order_support_escalations_status_idx" ON "order_support_escalations" USING btree ("status","opened_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "order_support_escalations_conversation_idx" ON "order_support_escalations" USING btree ("conversation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "order_support_escalations_open_unique" ON "order_support_escalations" USING btree ("conversation_id") WHERE "order_support_escalations"."status" = 'OPEN';--> statement-breakpoint
CREATE UNIQUE INDEX "order_support_escalations_open_request_unique" ON "order_support_escalations" USING btree ("conversation_id","opening_request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "order_support_escalations_close_request_unique" ON "order_support_escalations" USING btree ("close_request_key") WHERE "order_support_escalations"."close_request_key" is not null;