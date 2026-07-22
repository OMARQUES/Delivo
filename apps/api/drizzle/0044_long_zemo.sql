CREATE TYPE "public"."claim_component_kind" AS ENUM('ITEM', 'OPTION');--> statement-breakpoint
CREATE TYPE "public"."customer_remedy_preference" AS ENUM('REFUND', 'REDELIVERY');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_leg_status" AS ENUM('PENDING', 'IN_TRANSIT', 'DELIVERED', 'FAILED', 'RETURNED');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_run_kind" AS ENUM('CORRECTIVE', 'RESCUE');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_run_status" AS ENUM('PENDING', 'OFFERED', 'ASSIGNED', 'PICKED_UP', 'COMPLETED', 'FAILED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."incident_damage_category" AS ENUM('SPILLED', 'CRUSHED', 'TEMPERATURE', 'PACKAGING', 'CONTAMINATION', 'MISSING_PARTS', 'OTHER_DAMAGE');--> statement-breakpoint
CREATE TYPE "public"."incident_evidence_audit_action" AS ENUM('READ', 'DELETE');--> statement-breakpoint
CREATE TYPE "public"."incident_evidence_audit_result" AS ENUM('SERVED', 'DENIED', 'NOT_FOUND', 'READ_FAILED', 'DELETED', 'DELETE_FAILED');--> statement-breakpoint
CREATE TYPE "public"."incident_origin_role" AS ENUM('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM');--> statement-breakpoint
CREATE TYPE "public"."incident_outcome" AS ENUM('REFUND_ISSUED', 'REDELIVERED', 'NO_REFUND', 'RETURNED', 'RELEASED', 'RESCUED', 'SAFETY_STOPPED', 'ADMIN_RESOLVED', 'CANCELLED_BY_CUSTOMER', 'RESPONSIBILITY_RECORDED');--> statement-breakpoint
CREATE TYPE "public"."incident_responsibility" AS ENUM('STORE', 'DRIVER');--> statement-breakpoint
CREATE TYPE "public"."incident_state" AS ENUM('OPEN', 'AWAITING_STORE', 'AWAITING_CUSTOMER', 'AWAITING_ADMIN', 'CONTACT_WINDOW', 'IN_CORRECTION', 'AWAITING_RETURN', 'FINANCIAL_PROCESSING', 'RESOLVED');--> statement-breakpoint
CREATE TYPE "public"."incident_type" AS ENUM('ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED', 'CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'REFUSED_PAYMENT', 'DRIVER_NO_SHOW', 'DRIVER_CANNOT_CONTINUE', 'GOODS_DAMAGED_IN_TRANSIT', 'UNSAFE_DELIVERY');--> statement-breakpoint
CREATE TYPE "public"."location_proof_purpose" AS ENUM('STORE_ARRIVAL', 'CUSTOMER_ARRIVAL', 'RESCUE_OPEN', 'RESCUE_PICKUP_ARRIVAL', 'RESCUE_TRANSFER');--> statement-breakpoint
CREATE TYPE "public"."recovery_mode" AS ENUM('STORE_RETURN', 'RESCUE');--> statement-breakpoint
CREATE TYPE "public"."recovery_pickup_mode" AS ENUM('STORE_PICKUP', 'CUSTOMER_PICKUP', 'DRIVER_TRANSFER');--> statement-breakpoint
CREATE TYPE "public"."route_change_proposal_status" AS ENUM('PENDING', 'ACCEPTED', 'REFUSED', 'TIMED_OUT', 'REPLACED', 'CANCELLED', 'COMPLETED');--> statement-breakpoint
CREATE TYPE "public"."store_claim_decision" AS ENUM('REFUND_EXACT', 'START_CORRECTION', 'CONTEST');--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'STORE_ITEM_REFUND_DEBIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'DRIVER_CORRECTION_DELIVERY_CREDIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'STORE_CORRECTION_DELIVERY_DEBIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'DRIVER_RESCUE_DELIVERY_CREDIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'STORE_RESCUE_DELIVERY_DEBIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'DRIVER_RESCUE_HALF_FEE_CREDIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE 'STORE_RESCUE_HALF_FEE_DEBIT';--> statement-breakpoint
CREATE TABLE "delivery_location_proofs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"purpose" "location_proof_purpose" NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"order_id" uuid,
	"incident_id" uuid,
	"run_id" uuid,
	"lat" double precision,
	"lng" double precision,
	"target_lat" double precision,
	"target_lng" double precision,
	"target_ref" text,
	"distance_m" real,
	"accuracy_m" real NOT NULL,
	"sample_age_s" real,
	"sample_timestamp" timestamp with time zone NOT NULL,
	"server_received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted" boolean NOT NULL,
	"bypass_applied" boolean DEFAULT false NOT NULL,
	"override_by_user_id" uuid,
	"override_request_id" text,
	"closed_at" timestamp with time zone,
	"purge_after_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_location_proofs_coords_present" CHECK ("delivery_location_proofs"."purged_at" is not null or ("delivery_location_proofs"."lat" is not null and "delivery_location_proofs"."lng" is not null))
);
--> statement-breakpoint
CREATE TABLE "incident_claim_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"order_item_option_id" uuid,
	"kind" "claim_component_kind" NOT NULL,
	"quantity" integer NOT NULL,
	"base_unit_value_cents" integer NOT NULL,
	"option_unit_value_cents" integer,
	"component_total_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_claim_option_coherent" CHECK (("incident_claim_components"."kind" = 'OPTION') = ("incident_claim_components"."order_item_option_id" is not null)),
	CONSTRAINT "incident_claim_quantity_positive" CHECK ("incident_claim_components"."quantity" > 0),
	CONSTRAINT "incident_claim_total_positive" CHECK ("incident_claim_components"."component_total_cents" > 0),
	CONSTRAINT "incident_claim_base_value_valid" CHECK ("incident_claim_components"."base_unit_value_cents" >= 0),
	CONSTRAINT "incident_claim_option_value_valid" CHECK ("incident_claim_components"."option_unit_value_cents" is null or "incident_claim_components"."option_unit_value_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"author_user_id" uuid NOT NULL,
	"author_role" "incident_origin_role" NOT NULL,
	"damage_category" "incident_damage_category",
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
	CONSTRAINT "incident_evidence_active_or_tombstone" CHECK (("incident_evidence"."object_key" is not null and "incident_evidence"."deleted_at" is null) or ("incident_evidence"."object_key" is null and "incident_evidence"."deleted_at" is not null)),
	CONSTRAINT "incident_evidence_content_type_allowed" CHECK ("incident_evidence"."content_type" = 'image/webp'),
	CONSTRAINT "incident_evidence_object_key_canonical" CHECK ("incident_evidence"."object_key" is null or "incident_evidence"."object_key" ~ '^incident-evidence/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$'),
	CONSTRAINT "incident_evidence_size_bytes_valid" CHECK ("incident_evidence"."size_bytes" between 1 and 5242880),
	CONSTRAINT "incident_evidence_delete_attempt_count_valid" CHECK ("incident_evidence"."delete_attempt_count" >= 0),
	CONSTRAINT "incident_evidence_last_delete_failure_bounded" CHECK ("incident_evidence"."last_delete_failure" is null or char_length("incident_evidence"."last_delete_failure") <= 64)
);
--> statement-breakpoint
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
);
--> statement-breakpoint
CREATE TABLE "incident_fulfillment_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"fulfillment_order_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"name_snapshot" text NOT NULL,
	"unit_value_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_fulfillment_items_quantity_positive" CHECK ("incident_fulfillment_items"."quantity" > 0),
	CONSTRAINT "incident_fulfillment_items_value_valid" CHECK ("incident_fulfillment_items"."unit_value_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_fulfillment_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"incident_id" uuid NOT NULL,
	"dest_address_text" text,
	"dest_address_reference" text,
	"dest_lat" double precision,
	"dest_lng" double precision,
	"route_sequence" integer DEFAULT 0 NOT NULL,
	"leg_status" "fulfillment_leg_status" DEFAULT 'PENDING' NOT NULL,
	"custody_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_fulfillment_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"kind" "fulfillment_run_kind" NOT NULL,
	"store_id" uuid NOT NULL,
	"status" "fulfillment_run_status" DEFAULT 'PENDING' NOT NULL,
	"dispatch_target" "driver_request_target",
	"requested_driver_id" uuid,
	"assigned_driver_id" uuid,
	"pay_cents" integer DEFAULT 0 NOT NULL,
	"assignment_generation" uuid,
	"custody_generation" uuid,
	"pickup_mode" "recovery_pickup_mode",
	"recovery_mode" "recovery_mode",
	"response_deadline_at" timestamp with time zone,
	"offer_deadline_at" timestamp with time zone,
	"contact_deadline_at" timestamp with time zone,
	"business_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"terminal_at" timestamp with time zone,
	CONSTRAINT "incident_fulfillment_runs_pay_valid" CHECK ("incident_fulfillment_runs"."pay_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_route_change_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"incident_id" uuid,
	"customer_id" uuid NOT NULL,
	"proposed_address_id" uuid NOT NULL,
	"address_text" text NOT NULL,
	"address_reference" text,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"route_distance_km" real,
	"proposed_driver_pay_cents" integer,
	"version" integer DEFAULT 1 NOT NULL,
	"generation" uuid NOT NULL,
	"status" "route_change_proposal_status" DEFAULT 'PENDING' NOT NULL,
	"response_deadline_at" timestamp with time zone,
	"response_window_minutes" integer,
	"request_key" text NOT NULL,
	"admin_override_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "order_incident_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"actor_role" "incident_origin_role" NOT NULL,
	"actor_user_id" uuid,
	"code" text NOT NULL,
	"request_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "order_incident_events_code_bounded" CHECK (char_length("order_incident_events"."code") <= 64)
);
--> statement-breakpoint
CREATE TABLE "order_incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"type" "incident_type" NOT NULL,
	"state" "incident_state" DEFAULT 'OPEN' NOT NULL,
	"origin_role" "incident_origin_role" NOT NULL,
	"origin_user_id" uuid,
	"customer_preference" "customer_remedy_preference",
	"selected_resolution" "store_claim_decision",
	"responsibility" "incident_responsibility",
	"holds_store_proceeds" boolean DEFAULT false NOT NULL,
	"current_deadline_at" timestamp with time zone,
	"response_window_minutes" integer,
	"contact_window_minutes" integer,
	"public_reason_code" text,
	"private_note" text,
	"outcome" "incident_outcome",
	"support_escalation_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "order_incidents_outcome_coherent" CHECK (("order_incidents"."outcome" is null) = ("order_incidents"."closed_at" is null)),
	CONSTRAINT "order_incidents_closed_state" CHECK (("order_incidents"."closed_at" is null) = ("order_incidents"."state" <> 'RESOLVED')),
	CONSTRAINT "order_incidents_public_reason_bounded" CHECK ("order_incidents"."public_reason_code" is null or char_length("order_incidents"."public_reason_code") <= 64),
	CONSTRAINT "order_incidents_private_note_bounded" CHECK ("order_incidents"."private_note" is null or char_length("order_incidents"."private_note") <= 1000)
);
--> statement-breakpoint
ALTER TABLE "upload_orphan_scan_state" DROP CONSTRAINT "upload_orphan_scan_scope_valid";--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "post_delivery_claim_window_minutes" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "post_delivery_claim_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "post_delivery_claim_window_minutes" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "active_recovery_run_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "recovery_custody_generation" uuid;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "item_claim_window_minutes" integer;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "incident_store_response_minutes" integer;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "route_change_response_minutes" integer;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "delivery_contact_minutes" integer;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "driver_no_show_minutes" integer;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD CONSTRAINT "delivery_location_proofs_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD CONSTRAINT "delivery_location_proofs_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD CONSTRAINT "delivery_location_proofs_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD CONSTRAINT "delivery_location_proofs_run_id_incident_fulfillment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."incident_fulfillment_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD CONSTRAINT "delivery_location_proofs_override_by_user_id_users_id_fk" FOREIGN KEY ("override_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_claim_components" ADD CONSTRAINT "incident_claim_components_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_claim_components" ADD CONSTRAINT "incident_claim_components_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_claim_components" ADD CONSTRAINT "incident_claim_components_order_item_option_id_order_item_options_id_fk" FOREIGN KEY ("order_item_option_id") REFERENCES "public"."order_item_options"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" ADD CONSTRAINT "incident_evidence_audit_evidence_id_incident_evidence_id_fk" FOREIGN KEY ("evidence_id") REFERENCES "public"."incident_evidence"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" ADD CONSTRAINT "incident_evidence_audit_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" ADD CONSTRAINT "incident_evidence_audit_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_items" ADD CONSTRAINT "incident_fulfillment_items_run_id_incident_fulfillment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."incident_fulfillment_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_items" ADD CONSTRAINT "incident_fulfillment_items_fulfillment_order_id_incident_fulfillment_orders_id_fk" FOREIGN KEY ("fulfillment_order_id") REFERENCES "public"."incident_fulfillment_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_items" ADD CONSTRAINT "incident_fulfillment_items_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_orders" ADD CONSTRAINT "incident_fulfillment_orders_run_id_incident_fulfillment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."incident_fulfillment_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_orders" ADD CONSTRAINT "incident_fulfillment_orders_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_orders" ADD CONSTRAINT "incident_fulfillment_orders_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_runs" ADD CONSTRAINT "incident_fulfillment_runs_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_runs" ADD CONSTRAINT "incident_fulfillment_runs_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_runs" ADD CONSTRAINT "incident_fulfillment_runs_requested_driver_id_users_id_fk" FOREIGN KEY ("requested_driver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_runs" ADD CONSTRAINT "incident_fulfillment_runs_assigned_driver_id_users_id_fk" FOREIGN KEY ("assigned_driver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD CONSTRAINT "incident_route_change_proposals_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD CONSTRAINT "incident_route_change_proposals_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD CONSTRAINT "incident_route_change_proposals_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD CONSTRAINT "incident_route_change_proposals_proposed_address_id_customer_addresses_id_fk" FOREIGN KEY ("proposed_address_id") REFERENCES "public"."customer_addresses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incident_events" ADD CONSTRAINT "order_incident_events_incident_id_order_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."order_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incident_events" ADD CONSTRAINT "order_incident_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incident_events" ADD CONSTRAINT "order_incident_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD CONSTRAINT "order_incidents_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD CONSTRAINT "order_incidents_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD CONSTRAINT "order_incidents_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD CONSTRAINT "order_incidents_origin_user_id_users_id_fk" FOREIGN KEY ("origin_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delivery_location_proofs_order_idx" ON "delivery_location_proofs" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "delivery_location_proofs_incident_idx" ON "delivery_location_proofs" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "delivery_location_proofs_run_idx" ON "delivery_location_proofs" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "delivery_location_proofs_purge_idx" ON "delivery_location_proofs" USING btree ("purge_after_at") WHERE "delivery_location_proofs"."purged_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_claim_item_unique" ON "incident_claim_components" USING btree ("incident_id","order_item_id") WHERE "incident_claim_components"."kind" = 'ITEM';--> statement-breakpoint
CREATE UNIQUE INDEX "incident_claim_option_unique" ON "incident_claim_components" USING btree ("incident_id","order_item_id","order_item_option_id") WHERE "incident_claim_components"."kind" = 'OPTION';--> statement-breakpoint
CREATE INDEX "incident_claim_components_incident_idx" ON "incident_claim_components" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_evidence_incident_idx" ON "incident_evidence" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_evidence_object_key_unique" ON "incident_evidence" USING btree ("object_key") WHERE "incident_evidence"."object_key" is not null;--> statement-breakpoint
CREATE INDEX "incident_evidence_expires_at_idx" ON "incident_evidence" USING btree ("expires_at") WHERE "incident_evidence"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "incident_evidence_delete_due_idx" ON "incident_evidence" USING btree ("next_delete_attempt_at") WHERE "incident_evidence"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "incident_evidence_audit_evidence_idx" ON "incident_evidence_audit" USING btree ("evidence_id");--> statement-breakpoint
CREATE INDEX "incident_evidence_audit_incident_idx" ON "incident_evidence_audit" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_evidence_audit_purge_at_idx" ON "incident_evidence_audit" USING btree ("purge_at");--> statement-breakpoint
CREATE INDEX "incident_fulfillment_items_run_idx" ON "incident_fulfillment_items" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "incident_fulfillment_items_order_idx" ON "incident_fulfillment_items" USING btree ("fulfillment_order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_fulfillment_orders_unique" ON "incident_fulfillment_orders" USING btree ("run_id","order_id");--> statement-breakpoint
CREATE INDEX "incident_fulfillment_orders_order_idx" ON "incident_fulfillment_orders" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "incident_fulfillment_orders_incident_idx" ON "incident_fulfillment_orders" USING btree ("incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_fulfillment_runs_business_key_unique" ON "incident_fulfillment_runs" USING btree ("business_key");--> statement-breakpoint
CREATE INDEX "incident_fulfillment_runs_incident_idx" ON "incident_fulfillment_runs" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_fulfillment_runs_status_idx" ON "incident_fulfillment_runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "incident_fulfillment_runs_assigned_idx" ON "incident_fulfillment_runs" USING btree ("assigned_driver_id") WHERE "incident_fulfillment_runs"."assigned_driver_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_route_proposal_pending_unique" ON "incident_route_change_proposals" USING btree ("order_id") WHERE "incident_route_change_proposals"."status" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "incident_route_proposal_completed_unique" ON "incident_route_change_proposals" USING btree ("order_id") WHERE "incident_route_change_proposals"."status" = 'COMPLETED' and "incident_route_change_proposals"."admin_override_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_route_proposal_request_key_unique" ON "incident_route_change_proposals" USING btree ("order_id","request_key");--> statement-breakpoint
CREATE INDEX "incident_route_proposal_deadline_idx" ON "incident_route_change_proposals" USING btree ("response_deadline_at") WHERE "incident_route_change_proposals"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "order_incident_events_incident_idx" ON "order_incident_events" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "order_incident_events_request_key_unique" ON "order_incident_events" USING btree ("incident_id","actor_user_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "order_incidents_active_unique" ON "order_incidents" USING btree ("order_id") WHERE "order_incidents"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "order_incidents_store_state_idx" ON "order_incidents" USING btree ("store_id","state");--> statement-breakpoint
CREATE INDEX "order_incidents_order_idx" ON "order_incidents" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "order_incidents_deadline_idx" ON "order_incidents" USING btree ("current_deadline_at") WHERE "order_incidents"."closed_at" is null;--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_claim_window_minutes_valid" CHECK ("stores"."post_delivery_claim_window_minutes" is null or "stores"."post_delivery_claim_window_minutes" between 10 and 10080);--> statement-breakpoint
ALTER TABLE "upload_orphan_scan_state" ADD CONSTRAINT "upload_orphan_scan_scope_valid" CHECK ("upload_orphan_scan_state"."scope" in ('PUBLIC_LOGOS_V1', 'PUBLIC_PRODUCTS_V1', 'PRIVATE_RETURN_EVIDENCE_V1', 'PRIVATE_INCIDENT_EVIDENCE_V1'));