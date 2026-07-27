CREATE TYPE "public"."incident_draft_kind" AS ENUM('CUSTOMER_CLAIM', 'DRIVER_CARGO_DAMAGE');--> statement-breakpoint
CREATE TYPE "public"."incident_draft_status" AS ENUM('OPEN', 'SUBMITTED', 'EXPIRED');--> statement-breakpoint
CREATE TYPE "public"."incident_refund_remedy_status" AS ENUM('PENDING', 'SUCCEEDED', 'REVIEW_REQUIRED');--> statement-breakpoint
ALTER TYPE "public"."incident_cargo_resolution" ADD VALUE 'CONTEST';--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD COLUMN "current_deadline_id" uuid;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_current_deadline_id_workflow_deadlines_id_fk"
  FOREIGN KEY ("current_deadline_id") REFERENCES "public"."workflow_deadlines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_incidents_current_deadline_unique"
  ON "fulfillment_incidents" USING btree ("current_deadline_id")
  WHERE "current_deadline_id" is not null;--> statement-breakpoint
DROP TABLE "incident_evidence_audit" CASCADE;--> statement-breakpoint
DROP TABLE "incident_evidence" CASCADE;--> statement-breakpoint
CREATE TABLE "incident_drafts" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "order_id" uuid NOT NULL,
  "store_id" uuid NOT NULL,
  "customer_id" uuid NOT NULL,
  "affected_task_id" uuid NOT NULL,
  "author_user_id" uuid NOT NULL,
  "author_role" "incident_origin_role" NOT NULL,
  "kind" "incident_draft_kind" NOT NULL,
  "claim_type" "incident_type",
  "customer_preference" "customer_remedy_preference",
  "damage_category" "incident_damage_category",
  "private_note" text,
  "request_key" text NOT NULL,
  "status" "incident_draft_status" DEFAULT 'OPEN' NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "submitted_incident_id" uuid,
  "submitted_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "incident_drafts_kind_payload_coherent" CHECK (
    ("kind" = 'CUSTOMER_CLAIM'
      and "author_role" = 'CUSTOMER'
      and "claim_type" in ('ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED')
      and "customer_preference" is not null)
    or ("kind" = 'DRIVER_CARGO_DAMAGE'
      and "author_role" = 'DRIVER'
      and "claim_type" is null
      and "customer_preference" is null)
  ),
  CONSTRAINT "incident_drafts_submission_coherent" CHECK (
    ("status" = 'SUBMITTED') = ("submitted_incident_id" is not null and "submitted_at" is not null)
  ),
  CONSTRAINT "incident_drafts_private_note_bounded" CHECK (
    "private_note" is null or char_length("private_note") <= 1000
  )
);--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_order_id_orders_id_fk"
  FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_store_id_stores_id_fk"
  FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_customer_id_users_id_fk"
  FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_affected_task_id_fulfillment_tasks_id_fk"
  FOREIGN KEY ("affected_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_author_user_id_users_id_fk"
  FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_submitted_incident_id_fulfillment_incidents_id_fk"
  FOREIGN KEY ("submitted_incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_drafts_author_request_unique"
  ON "incident_drafts" USING btree ("author_user_id", "request_key");--> statement-breakpoint
CREATE INDEX "incident_drafts_author_status_idx"
  ON "incident_drafts" USING btree ("author_user_id", "status", "expires_at");--> statement-breakpoint
CREATE INDEX "incident_drafts_expiry_idx"
  ON "incident_drafts" USING btree ("expires_at") WHERE "status" = 'OPEN';--> statement-breakpoint
CREATE TABLE "incident_draft_claim_components" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "draft_id" uuid NOT NULL,
  "fulfillment_task_item_id" uuid NOT NULL,
  "quantity" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "incident_draft_claim_components_quantity_positive" CHECK ("quantity" > 0)
);--> statement-breakpoint
ALTER TABLE "incident_draft_claim_components" ADD CONSTRAINT "incident_draft_claim_components_draft_id_incident_drafts_id_fk"
  FOREIGN KEY ("draft_id") REFERENCES "public"."incident_drafts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_draft_claim_components" ADD CONSTRAINT "incident_draft_claim_components_fulfillment_task_item_id_fulfillment_task_items_id_fk"
  FOREIGN KEY ("fulfillment_task_item_id") REFERENCES "public"."fulfillment_task_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_draft_claim_components_unique"
  ON "incident_draft_claim_components" USING btree ("draft_id", "fulfillment_task_item_id");--> statement-breakpoint
CREATE TABLE "incident_evidence" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "draft_id" uuid NOT NULL,
  "incident_id" uuid,
  "order_id" uuid NOT NULL,
  "store_id" uuid NOT NULL,
  "author_user_id" uuid NOT NULL,
  "author_role" "incident_origin_role" NOT NULL,
  "slot" integer NOT NULL,
  "damage_category" "incident_damage_category",
  "object_key" text,
  "content_type" text NOT NULL,
  "size_bytes" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone,
  "deleted_at" timestamp with time zone,
  "delete_attempt_count" integer DEFAULT 0 NOT NULL,
  "next_delete_attempt_at" timestamp with time zone,
  "delete_lease_owner" text,
  "delete_leased_until" timestamp with time zone,
  "last_delete_failure" text,
  CONSTRAINT "incident_evidence_active_or_tombstone" CHECK (
    ("object_key" is not null and "deleted_at" is null)
    or ("object_key" is null and "deleted_at" is not null)
  ),
  CONSTRAINT "incident_evidence_content_type_allowed" CHECK ("content_type" = 'image/webp'),
  CONSTRAINT "incident_evidence_object_key_canonical" CHECK (
    "object_key" is null
    or "object_key" ~ '^incident-evidence/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'
  ),
  CONSTRAINT "incident_evidence_size_bytes_valid" CHECK ("size_bytes" between 1 and 5242880),
  CONSTRAINT "incident_evidence_slot_valid" CHECK ("slot" between 1 and 3),
  CONSTRAINT "incident_evidence_delete_attempt_count_valid" CHECK ("delete_attempt_count" >= 0),
  CONSTRAINT "incident_evidence_last_delete_failure_bounded" CHECK (
    "last_delete_failure" is null or char_length("last_delete_failure") <= 64
  )
);--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_draft_id_incident_drafts_id_fk"
  FOREIGN KEY ("draft_id") REFERENCES "public"."incident_drafts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_incident_id_fulfillment_incidents_id_fk"
  FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_order_id_orders_id_fk"
  FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_store_id_stores_id_fk"
  FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_author_user_id_users_id_fk"
  FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "incident_evidence_incident_idx" ON "incident_evidence" USING btree ("incident_id", "created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_evidence_draft_slot_unique" ON "incident_evidence" USING btree ("draft_id", "slot");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_evidence_object_key_unique" ON "incident_evidence" USING btree ("object_key")
  WHERE "object_key" is not null;--> statement-breakpoint
CREATE INDEX "incident_evidence_expires_at_idx" ON "incident_evidence" USING btree ("expires_at")
  WHERE "deleted_at" is null and "expires_at" is not null;--> statement-breakpoint
CREATE INDEX "incident_evidence_delete_due_idx" ON "incident_evidence" USING btree ("next_delete_attempt_at")
  WHERE "deleted_at" is null;--> statement-breakpoint
CREATE TABLE "incident_evidence_audit" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "evidence_id" uuid,
  "requested_evidence_id" uuid,
  "incident_id" uuid,
  "actor_user_id" uuid,
  "actor_role" "incident_origin_role" NOT NULL,
  "action" "incident_evidence_audit_action" NOT NULL,
  "result" "incident_evidence_audit_result" NOT NULL,
  "request_id" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "purge_at" timestamp with time zone
);--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" ADD CONSTRAINT "incident_evidence_audit_evidence_id_incident_evidence_id_fk"
  FOREIGN KEY ("evidence_id") REFERENCES "public"."incident_evidence"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" ADD CONSTRAINT "incident_evidence_audit_incident_id_fulfillment_incidents_id_fk"
  FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" ADD CONSTRAINT "incident_evidence_audit_actor_user_id_users_id_fk"
  FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "incident_evidence_audit_evidence_idx" ON "incident_evidence_audit" USING btree ("evidence_id");--> statement-breakpoint
CREATE INDEX "incident_evidence_audit_incident_idx" ON "incident_evidence_audit" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_evidence_audit_purge_at_idx" ON "incident_evidence_audit" USING btree ("purge_at");--> statement-breakpoint
CREATE TABLE "incident_refund_remedies" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "incident_id" uuid NOT NULL,
  "payment_id" uuid NOT NULL,
  "payment_operation_id" uuid NOT NULL,
  "amount_cents" integer NOT NULL,
  "status" "incident_refund_remedy_status" DEFAULT 'PENDING' NOT NULL,
  "failure_class" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_at" timestamp with time zone,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "incident_refund_remedies_amount_positive" CHECK ("amount_cents" > 0),
  CONSTRAINT "incident_refund_remedies_completion_coherent" CHECK (
    ("status" = 'SUCCEEDED') = ("completed_at" is not null)
  ),
  CONSTRAINT "incident_refund_remedies_failure_bounded" CHECK (
    "failure_class" is null or char_length("failure_class") <= 64
  )
);--> statement-breakpoint
ALTER TABLE "incident_refund_remedies" ADD CONSTRAINT "incident_refund_remedies_incident_id_fulfillment_incidents_id_fk"
  FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_refund_remedies" ADD CONSTRAINT "incident_refund_remedies_payment_id_payments_id_fk"
  FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_refund_remedies" ADD CONSTRAINT "incident_refund_remedies_payment_operation_id_payment_operations_id_fk"
  FOREIGN KEY ("payment_operation_id") REFERENCES "public"."payment_operations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_refund_remedies_incident_unique"
  ON "incident_refund_remedies" USING btree ("incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_refund_remedies_operation_unique"
  ON "incident_refund_remedies" USING btree ("payment_operation_id");--> statement-breakpoint
CREATE INDEX "incident_refund_remedies_payment_idx"
  ON "incident_refund_remedies" USING btree ("payment_id", "status");
