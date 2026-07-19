CREATE TYPE "public"."return_evidence_audit_action" AS ENUM('READ', 'DELETE');--> statement-breakpoint
CREATE TYPE "public"."return_evidence_audit_actor_role" AS ENUM('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM');--> statement-breakpoint
CREATE TYPE "public"."return_evidence_audit_result" AS ENUM('SERVED', 'DENIED', 'NOT_FOUND', 'READ_FAILED', 'DELETED', 'DELETE_FAILED');--> statement-breakpoint
CREATE TABLE "return_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"object_key" text,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"delete_attempt_count" integer DEFAULT 0 NOT NULL,
	"next_delete_attempt_at" timestamp with time zone,
	"delete_lease_owner" text,
	"delete_leased_until" timestamp with time zone,
	"last_delete_failure" text,
	CONSTRAINT "return_evidence_active_or_tombstone" CHECK (("return_evidence"."object_key" is not null and "return_evidence"."deleted_at" is null) or ("return_evidence"."object_key" is null and "return_evidence"."deleted_at" is not null)),
	CONSTRAINT "return_evidence_content_type_allowed" CHECK ("return_evidence"."content_type" in ('image/jpeg', 'image/png', 'image/webp')),
	CONSTRAINT "return_evidence_size_bytes_valid" CHECK ("return_evidence"."size_bytes" between 1 and 5242880),
	CONSTRAINT "return_evidence_delete_attempt_count_valid" CHECK ("return_evidence"."delete_attempt_count" >= 0),
	CONSTRAINT "return_evidence_last_delete_failure_bounded" CHECK ("return_evidence"."last_delete_failure" is null or char_length("return_evidence"."last_delete_failure") <= 64)
);
--> statement-breakpoint
CREATE TABLE "return_evidence_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"evidence_id" uuid,
	"requested_evidence_id" uuid,
	"order_id" uuid,
	"actor_user_id" uuid,
	"actor_role" "return_evidence_audit_actor_role" NOT NULL,
	"action" "return_evidence_audit_action" NOT NULL,
	"result" "return_evidence_audit_result" NOT NULL,
	"request_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"purge_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "return_evidence" ADD CONSTRAINT "return_evidence_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_evidence_audit" ADD CONSTRAINT "return_evidence_audit_evidence_id_return_evidence_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."return_evidence"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_evidence_audit" ADD CONSTRAINT "return_evidence_audit_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_evidence_audit" ADD CONSTRAINT "return_evidence_audit_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "return_evidence_order_idx" ON "return_evidence" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "return_evidence_object_key_unique" ON "return_evidence" USING btree ("object_key") WHERE "return_evidence"."object_key" is not null;--> statement-breakpoint
CREATE INDEX "return_evidence_expires_at_idx" ON "return_evidence" USING btree ("expires_at") WHERE "return_evidence"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "return_evidence_delete_due_idx" ON "return_evidence" USING btree ("next_delete_attempt_at") WHERE "return_evidence"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "return_evidence_audit_evidence_idx" ON "return_evidence_audit" USING btree ("evidence_id");--> statement-breakpoint
CREATE INDEX "return_evidence_audit_order_idx" ON "return_evidence_audit" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "return_evidence_audit_purge_at_idx" ON "return_evidence_audit" USING btree ("purge_at");--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_photo_keys";