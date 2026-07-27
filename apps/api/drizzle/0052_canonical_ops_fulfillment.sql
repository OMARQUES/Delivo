CREATE TYPE "public"."ledger_funding_source" AS ENUM('PLATFORM', 'STORE', 'DRIVER', 'CUSTOMER');--> statement-breakpoint
CREATE TYPE "public"."incident_attempt_resolution" AS ENUM('RESUMED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."incident_cargo_resolution" AS ENUM('REPLACEMENT', 'REFUND', 'CONTEST');--> statement-breakpoint
CREATE TYPE "public"."incident_draft_kind" AS ENUM('CUSTOMER_CLAIM', 'DRIVER_CARGO_DAMAGE');--> statement-breakpoint
CREATE TYPE "public"."incident_draft_status" AS ENUM('OPEN', 'SUBMITTED', 'EXPIRED');--> statement-breakpoint
CREATE TYPE "public"."incident_family" AS ENUM('ITEM_CLAIM', 'DELIVERY_ATTEMPT', 'ASSIGNMENT_INTERRUPTION', 'CARGO_DAMAGE', 'SAFETY');--> statement-breakpoint
CREATE TYPE "public"."incident_interruption_kind" AS ENUM('NO_SHOW', 'CANNOT_CONTINUE');--> statement-breakpoint
CREATE TYPE "public"."incident_refund_remedy_status" AS ENUM('PENDING', 'SUCCEEDED', 'REVIEW_REQUIRED');--> statement-breakpoint
CREATE TYPE "public"."incident_remedy_kind" AS ENUM('CORRECTION', 'REPLACEMENT');--> statement-breakpoint
CREATE TYPE "public"."incident_visibility" AS ENUM('INTERNAL', 'CUSTOMER');--> statement-breakpoint
CREATE TYPE "public"."rescue_transfer_status" AS ENUM('OPEN', 'ASSIGNED', 'ARRIVED', 'COMPLETED', 'SOURCE_UNAVAILABLE', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."address_change_status" AS ENUM('PENDING', 'ACCEPTED', 'REFUSED', 'TIMED_OUT', 'REPLACED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."custody_handoff_policy" AS ENUM('STORE_TO_DRIVER', 'DRIVER_TO_DRIVER', 'DRIVER_TO_CUSTOMER', 'STORE_TO_CUSTOMER');--> statement-breakpoint
CREATE TYPE "public"."delivery_assignment_status" AS ENUM('ACTIVE', 'RELEASED', 'TRANSFERRED', 'COMPLETED', 'FAILED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."delivery_job_status" AS ENUM('PENDING', 'OFFERED', 'ASSIGNED', 'AT_PICKUP', 'IN_ROUTE', 'COMPLETED', 'FAILED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_command_actor_kind" AS ENUM('USER', 'SYSTEM_DEADLINE');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_command_status" AS ENUM('STARTED', 'COMPLETED');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_task_origin" AS ENUM('ORIGINAL', 'REMEDY');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_task_status" AS ENUM('PLANNED', 'READY', 'ACTIVE', 'AWAITING_RETURN', 'AWAITING_RESOLUTION', 'DELIVERED', 'FAILED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."pickup_source" AS ENUM('STORE', 'DRIVER');--> statement-breakpoint
CREATE TYPE "public"."return_compensation_policy" AS ENUM('STANDARD', 'ZERO');--> statement-breakpoint
CREATE TYPE "public"."return_obligation_status" AS ENUM('OPEN', 'AWAITING_CONFIRMATION', 'CONFIRMED', 'WAIVED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."workflow_deadline_status" AS ENUM('PENDING', 'DONE', 'CANCELLED');--> statement-breakpoint
CREATE TABLE "fulfillment_incident_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"actor_role" "incident_origin_role" NOT NULL,
	"actor_user_id" uuid,
	"code" text NOT NULL,
	"request_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fulfillment_incident_events_code_bounded" CHECK (char_length("fulfillment_incident_events"."code") <= 64)
);
--> statement-breakpoint
CREATE TABLE "fulfillment_incidents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"affected_task_id" uuid,
	"affected_assignment_id" uuid,
	"store_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"family" "incident_family" NOT NULL,
	"type" "incident_type" NOT NULL,
	"origin_role" "incident_origin_role" NOT NULL,
	"origin_user_id" uuid,
	"visibility" "incident_visibility" DEFAULT 'INTERNAL' NOT NULL,
	"state" "incident_state" DEFAULT 'OPEN' NOT NULL,
	"conflict_key" text NOT NULL,
	"holds_store_proceeds" boolean DEFAULT false NOT NULL,
	"current_deadline_id" uuid,
	"current_deadline_at" timestamp with time zone,
	"public_reason_code" text,
	"private_note" text,
	"outcome" "incident_outcome",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "fulfillment_incidents_outcome_coherent" CHECK (("fulfillment_incidents"."outcome" is null) = ("fulfillment_incidents"."closed_at" is null)),
	CONSTRAINT "fulfillment_incidents_closed_state" CHECK (("fulfillment_incidents"."closed_at" is null) = ("fulfillment_incidents"."state" <> 'RESOLVED')),
	CONSTRAINT "fulfillment_incidents_public_reason_bounded" CHECK ("fulfillment_incidents"."public_reason_code" is null or char_length("fulfillment_incidents"."public_reason_code") <= 64),
	CONSTRAINT "fulfillment_incidents_private_note_bounded" CHECK ("fulfillment_incidents"."private_note" is null or char_length("fulfillment_incidents"."private_note") <= 1000)
);
--> statement-breakpoint
CREATE TABLE "incident_assignment_interruptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"job_id" uuid,
	"assignment_id" uuid,
	"kind" "incident_interruption_kind" NOT NULL,
	"recovery_mode" "recovery_mode",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_cargo_damage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"damage_category" "incident_damage_category",
	"resolution" "incident_cargo_resolution",
	"refund_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_cargo_damage_refund_valid" CHECK ("incident_cargo_damage"."refund_cents" is null or "incident_cargo_damage"."refund_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_delivery_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"assignment_id" uuid,
	"reason" "incident_type" NOT NULL,
	"contact_deadline_id" uuid,
	"resolution" "incident_attempt_resolution",
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_draft_claim_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"draft_id" uuid NOT NULL,
	"fulfillment_task_item_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_draft_claim_components_quantity_positive" CHECK ("incident_draft_claim_components"."quantity" > 0)
);
--> statement-breakpoint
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
	CONSTRAINT "incident_drafts_kind_payload_coherent" CHECK (("incident_drafts"."kind" = 'CUSTOMER_CLAIM'
          and "incident_drafts"."author_role" = 'CUSTOMER'
          and "incident_drafts"."claim_type" in ('ITEM_MISSING', 'ITEM_WRONG', 'ITEM_DAMAGED')
          and "incident_drafts"."customer_preference" is not null)
        or ("incident_drafts"."kind" = 'DRIVER_CARGO_DAMAGE'
          and "incident_drafts"."author_role" = 'DRIVER'
          and "incident_drafts"."claim_type" is null
          and "incident_drafts"."customer_preference" is null)),
	CONSTRAINT "incident_drafts_submission_coherent" CHECK (("incident_drafts"."status" = 'SUBMITTED') = ("incident_drafts"."submitted_incident_id" is not null and "incident_drafts"."submitted_at" is not null)),
	CONSTRAINT "incident_drafts_private_note_bounded" CHECK ("incident_drafts"."private_note" is null or char_length("incident_drafts"."private_note") <= 1000)
);
--> statement-breakpoint
CREATE TABLE "incident_item_claim_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"claim_id" uuid NOT NULL,
	"fulfillment_task_item_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"unit_value_cents" integer NOT NULL,
	"component_total_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_item_claim_components_quantity_positive" CHECK ("incident_item_claim_components"."quantity" > 0),
	CONSTRAINT "incident_item_claim_components_value_valid" CHECK ("incident_item_claim_components"."unit_value_cents" >= 0 and "incident_item_claim_components"."component_total_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_item_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"type" "incident_type" NOT NULL,
	"preference" "customer_remedy_preference" NOT NULL,
	"decision" "store_claim_decision",
	"disputed_at" timestamp with time zone,
	"refund_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_item_claims_refund_valid" CHECK ("incident_item_claims"."refund_cents" is null or "incident_item_claims"."refund_cents" >= 0)
);
--> statement-breakpoint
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
	CONSTRAINT "incident_refund_remedies_amount_positive" CHECK ("incident_refund_remedies"."amount_cents" > 0),
	CONSTRAINT "incident_refund_remedies_completion_coherent" CHECK (("incident_refund_remedies"."status" = 'SUCCEEDED') = ("incident_refund_remedies"."completed_at" is not null)),
	CONSTRAINT "incident_refund_remedies_failure_bounded" CHECK ("incident_refund_remedies"."failure_class" is null or char_length("incident_refund_remedies"."failure_class") <= 64)
);
--> statement-breakpoint
CREATE TABLE "incident_remedies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"remedy_task_id" uuid NOT NULL,
	"replaced_task_id" uuid,
	"kind" "incident_remedy_kind" NOT NULL,
	"superseded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "incident_safety_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"assignment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rescue_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"interrupted_job_id" uuid NOT NULL,
	"source_assignment_id" uuid NOT NULL,
	"source_driver_user_id" uuid NOT NULL,
	"successor_job_id" uuid NOT NULL,
	"rescuer_assignment_id" uuid,
	"source_location_proof_id" uuid NOT NULL,
	"arrival_location_proof_id" uuid,
	"status" "rescue_transfer_status" DEFAULT 'OPEN' NOT NULL,
	"source_unavailable_after" timestamp with time zone,
	"business_key" text NOT NULL,
	"arrived_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rescue_transfers_rescuer_state_coherent" CHECK (("rescue_transfers"."status" = 'OPEN' and "rescue_transfers"."rescuer_assignment_id" is null)
        or ("rescue_transfers"."status" in ('ASSIGNED', 'ARRIVED', 'COMPLETED', 'SOURCE_UNAVAILABLE') and "rescue_transfers"."rescuer_assignment_id" is not null)
        or "rescue_transfers"."status" = 'CANCELLED'),
	CONSTRAINT "rescue_transfers_arrival_coherent" CHECK (("rescue_transfers"."status" in ('ARRIVED', 'COMPLETED', 'SOURCE_UNAVAILABLE')
          and "rescue_transfers"."arrival_location_proof_id" is not null
          and "rescue_transfers"."arrived_at" is not null
          and "rescue_transfers"."source_unavailable_after" is not null)
        or ("rescue_transfers"."status" in ('OPEN', 'ASSIGNED')
          and "rescue_transfers"."arrival_location_proof_id" is null
          and "rescue_transfers"."arrived_at" is null
          and "rescue_transfers"."source_unavailable_after" is null)
        or ("rescue_transfers"."status" = 'CANCELLED'
          and (("rescue_transfers"."arrival_location_proof_id" is null
              and "rescue_transfers"."arrived_at" is null
              and "rescue_transfers"."source_unavailable_after" is null)
            or ("rescue_transfers"."arrival_location_proof_id" is not null
              and "rescue_transfers"."arrived_at" is not null
              and "rescue_transfers"."source_unavailable_after" is not null)))),
	CONSTRAINT "rescue_transfers_completed_coherent" CHECK (("rescue_transfers"."status" = 'COMPLETED') = ("rescue_transfers"."completed_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "custody_handoffs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"job_id" uuid,
	"assignment_id" uuid,
	"policy" "custody_handoff_policy" NOT NULL,
	"from_user_id" uuid,
	"to_user_id" uuid,
	"confirmation_mode" "pickup_confirmation_mode",
	"request_key" text,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "delivery_assignment_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"assignment_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"pay_cents" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "delivery_assignment_tasks_pay_valid" CHECK ("delivery_assignment_tasks"."pay_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "delivery_assignments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"driver_user_id" uuid NOT NULL,
	"shift_id" uuid,
	"status" "delivery_assignment_status" DEFAULT 'ACTIVE' NOT NULL,
	"assignment_mode" "driver_assignment_mode",
	"pickup_confirmation_mode_snapshot" "pickup_confirmation_mode",
	"close_reason_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "delivery_assignments_closed_coherent" CHECK (("delivery_assignments"."closed_at" is null) = ("delivery_assignments"."status" = 'ACTIVE')),
	CONSTRAINT "delivery_assignments_close_reason_bounded" CHECK ("delivery_assignments"."close_reason_code" is null or char_length("delivery_assignments"."close_reason_code") <= 64)
);
--> statement-breakpoint
CREATE TABLE "delivery_job_refusals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"driver_user_id" uuid NOT NULL,
	"request_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "delivery_job_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"route_sequence" integer DEFAULT 0 NOT NULL,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "delivery_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"store_id" uuid NOT NULL,
	"status" "delivery_job_status" DEFAULT 'PENDING' NOT NULL,
	"pickup_source" "pickup_source" DEFAULT 'STORE' NOT NULL,
	"source_driver_user_id" uuid,
	"predecessor_job_id" uuid,
	"target" "driver_request_target" DEFAULT 'GENERAL' NOT NULL,
	"requested_driver_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "delivery_jobs_source_driver_scope" CHECK ("delivery_jobs"."source_driver_user_id" is null or "delivery_jobs"."pickup_source" = 'DRIVER'),
	CONSTRAINT "delivery_jobs_closed_coherent" CHECK (("delivery_jobs"."closed_at" is null) = ("delivery_jobs"."status" not in ('COMPLETED', 'FAILED', 'CANCELLED')))
);
--> statement-breakpoint
CREATE TABLE "fulfillment_address_change_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"proposed_address_id" uuid NOT NULL,
	"address_text" text NOT NULL,
	"address_reference" text,
	"lat" double precision NOT NULL,
	"lng" double precision NOT NULL,
	"distance_km" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fulfillment_address_change_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"request_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"assignment_id" uuid,
	"status" "address_change_status" DEFAULT 'PENDING' NOT NULL,
	"proposed_driver_pay_cents" integer NOT NULL,
	"deadline_id" uuid,
	"decided_by_driver_id" uuid,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fulfillment_address_change_pay_valid" CHECK ("fulfillment_address_change_tasks"."proposed_driver_pay_cents" >= 0)
);
--> statement-breakpoint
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
	"http_status" integer,
	"result_body" text,
	"result_content_type" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "fulfillment_command_receipts_actor_coherent" CHECK (("fulfillment_command_receipts"."actor_kind" = 'USER' and "fulfillment_command_receipts"."actor_role" in ('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM') and "fulfillment_command_receipts"."actor_role" <> 'SYSTEM')
        or ("fulfillment_command_receipts"."actor_kind" = 'SYSTEM_DEADLINE' and "fulfillment_command_receipts"."actor_role" is null)),
	CONSTRAINT "fulfillment_command_receipts_command_bounded" CHECK (char_length("fulfillment_command_receipts"."command_type") between 1 and 64),
	CONSTRAINT "fulfillment_command_receipts_resource_bounded" CHECK (char_length("fulfillment_command_receipts"."resource_id") between 1 and 200),
	CONSTRAINT "fulfillment_command_receipts_hash_valid" CHECK ("fulfillment_command_receipts"."input_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "fulfillment_command_receipts_completed_coherent" CHECK (("fulfillment_command_receipts"."status" = 'COMPLETED') =
        ("fulfillment_command_receipts"."completed_at" is not null and "fulfillment_command_receipts"."result_code" is not null
          and "fulfillment_command_receipts"."http_status" between 200 and 299 and "fulfillment_command_receipts"."result_body" is not null)),
	CONSTRAINT "fulfillment_command_receipts_result_code_bounded" CHECK ("fulfillment_command_receipts"."result_code" is null or char_length("fulfillment_command_receipts"."result_code") between 1 and 64),
	CONSTRAINT "fulfillment_command_receipts_result_resource_bounded" CHECK ("fulfillment_command_receipts"."result_resource_id" is null or char_length("fulfillment_command_receipts"."result_resource_id") between 1 and 200),
	CONSTRAINT "fulfillment_command_receipts_result_body_bounded" CHECK ("fulfillment_command_receipts"."result_body" is null or octet_length("fulfillment_command_receipts"."result_body") <= 262144),
	CONSTRAINT "fulfillment_command_receipts_result_content_type_bounded" CHECK ("fulfillment_command_receipts"."result_content_type" is null or char_length("fulfillment_command_receipts"."result_content_type") between 1 and 100)
);
--> statement-breakpoint
CREATE TABLE "fulfillment_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"task_id" uuid,
	"job_id" uuid,
	"assignment_id" uuid,
	"actor_role" text NOT NULL,
	"actor_user_id" uuid,
	"code" text NOT NULL,
	"request_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fulfillment_events_actor_role_valid" CHECK ("fulfillment_events"."actor_role" in ('CUSTOMER', 'STORE', 'DRIVER', 'ADMIN', 'SYSTEM')),
	CONSTRAINT "fulfillment_events_code_bounded" CHECK (char_length("fulfillment_events"."code") <= 64)
);
--> statement-breakpoint
CREATE TABLE "fulfillment_task_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"order_item_option_id" uuid,
	"quantity" integer NOT NULL,
	"name_snapshot" text NOT NULL,
	"unit_value_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fulfillment_task_items_quantity_positive" CHECK ("fulfillment_task_items"."quantity" > 0),
	CONSTRAINT "fulfillment_task_items_value_valid" CHECK ("fulfillment_task_items"."unit_value_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "fulfillment_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"order_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"status" "fulfillment_task_status" DEFAULT 'PLANNED' NOT NULL,
	"origin" "fulfillment_task_origin" DEFAULT 'ORIGINAL' NOT NULL,
	"replaces_task_id" uuid,
	"fulfillment" "fulfillment_type" NOT NULL,
	"dest_address_id" uuid,
	"dest_address_text" text,
	"dest_address_reference" text,
	"dest_lat" double precision,
	"dest_lng" double precision,
	"distance_km" real,
	"customer_confirm_available_at" timestamp with time zone,
	"customer_confirm_reason" text,
	"claim_window_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "fulfillment_tasks_closed_coherent" CHECK (("fulfillment_tasks"."closed_at" is null) = ("fulfillment_tasks"."status" not in ('DELIVERED', 'FAILED', 'CANCELLED'))),
	CONSTRAINT "fulfillment_tasks_dest_coords_pair" CHECK (("fulfillment_tasks"."dest_lat" is null) = ("fulfillment_tasks"."dest_lng" is null)),
	CONSTRAINT "fulfillment_tasks_confirm_reason_bounded" CHECK ("fulfillment_tasks"."customer_confirm_reason" is null or char_length("fulfillment_tasks"."customer_confirm_reason") <= 64)
);
--> statement-breakpoint
CREATE TABLE "return_obligations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"driver_user_id" uuid NOT NULL,
	"assignment_id" uuid NOT NULL,
	"status" "return_obligation_status" DEFAULT 'OPEN' NOT NULL,
	"reason" "return_reason" NOT NULL,
	"post_return_task_status" "fulfillment_task_status" NOT NULL,
	"compensation_policy" "return_compensation_policy" NOT NULL,
	"compensation_mode" "return_compensation_mode" NOT NULL,
	"base_pay_cents" integer NOT NULL,
	"bonus_percent" integer NOT NULL,
	"bonus_cents" integer NOT NULL,
	"total_pay_cents" integer NOT NULL,
	"damage_waiver_allowed" boolean DEFAULT false NOT NULL,
	"driver_returned_at" timestamp with time zone,
	"confirmed_by_user_id" uuid,
	"confirmed_at" timestamp with time zone,
	"waived_by_user_id" uuid,
	"waived_at" timestamp with time zone,
	"business_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "return_obligations_closed_coherent" CHECK (("return_obligations"."closed_at" is null) = ("return_obligations"."status" in ('OPEN', 'AWAITING_CONFIRMATION'))),
	CONSTRAINT "return_obligations_post_status_valid" CHECK ("return_obligations"."post_return_task_status" in ('READY', 'AWAITING_RESOLUTION', 'FAILED', 'CANCELLED')),
	CONSTRAINT "return_obligations_base_pay_valid" CHECK ("return_obligations"."base_pay_cents" >= 0),
	CONSTRAINT "return_obligations_total_pay_valid" CHECK ("return_obligations"."total_pay_cents" >= 0),
	CONSTRAINT "return_obligations_bonus_percent_valid" CHECK ("return_obligations"."bonus_percent" between 0 and 100),
	CONSTRAINT "return_obligations_bonus_cents_valid" CHECK ("return_obligations"."bonus_cents" >= 0),
	CONSTRAINT "return_obligations_total_pay_coherent" CHECK ("return_obligations"."total_pay_cents" = "return_obligations"."base_pay_cents" + "return_obligations"."bonus_cents"),
	CONSTRAINT "return_obligations_zero_policy_coherent" CHECK ("return_obligations"."compensation_policy" <> 'ZERO' or ("return_obligations"."base_pay_cents" = 0 and "return_obligations"."bonus_percent" = 0 and "return_obligations"."bonus_cents" = 0 and "return_obligations"."total_pay_cents" = 0)),
	CONSTRAINT "return_obligations_damage_waiver_scope" CHECK (not "return_obligations"."damage_waiver_allowed" or ("return_obligations"."reason"::text = 'CARGO_DAMAGED' and "return_obligations"."compensation_policy" = 'ZERO')),
	CONSTRAINT "return_obligations_resolution_actor_coherent" CHECK ((
        ("return_obligations"."status" = 'CONFIRMED' and "return_obligations"."confirmed_by_user_id" is not null and "return_obligations"."confirmed_at" is not null and "return_obligations"."waived_by_user_id" is null and "return_obligations"."waived_at" is null)
        or ("return_obligations"."status" = 'WAIVED' and "return_obligations"."damage_waiver_allowed" and "return_obligations"."waived_by_user_id" is not null and "return_obligations"."waived_at" is not null and "return_obligations"."confirmed_by_user_id" is null and "return_obligations"."confirmed_at" is null)
        or ("return_obligations"."status" in ('OPEN', 'AWAITING_CONFIRMATION', 'CANCELLED') and "return_obligations"."confirmed_by_user_id" is null and "return_obligations"."confirmed_at" is null and "return_obligations"."waived_by_user_id" is null and "return_obligations"."waived_at" is null)
      )),
	CONSTRAINT "return_obligations_driver_declaration_coherent" CHECK ("return_obligations"."status" <> 'AWAITING_CONFIRMATION' or "return_obligations"."driver_returned_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "workflow_deadlines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"handler_kind" text NOT NULL,
	"status" "workflow_deadline_status" DEFAULT 'PENDING' NOT NULL,
	"order_id" uuid,
	"task_id" uuid,
	"job_id" uuid,
	"assignment_id" uuid,
	"due_at" timestamp with time zone NOT NULL,
	"lease_owner" text,
	"leased_until" timestamp with time zone,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer,
	"last_failure" text,
	"business_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "workflow_deadlines_completed_coherent" CHECK (("workflow_deadlines"."completed_at" is null) = ("workflow_deadlines"."status" = 'PENDING')),
	CONSTRAINT "workflow_deadlines_handler_bounded" CHECK (char_length("workflow_deadlines"."handler_kind") <= 64),
	CONSTRAINT "workflow_deadlines_attempts_valid" CHECK ("workflow_deadlines"."attempt_count" >= 0),
	CONSTRAINT "workflow_deadlines_last_failure_bounded" CHECK ("workflow_deadlines"."last_failure" is null or char_length("workflow_deadlines"."last_failure") <= 64)
);
--> statement-breakpoint
ALTER TABLE "return_evidence" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "return_evidence_audit" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "delivery_batches" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "incident_claim_components" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_items" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_orders" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_run_refusals" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_runs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "order_incident_events" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "order_incidents" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" DROP CONSTRAINT "handoff_code_attempts_run_id_incident_fulfillment_runs_id_fk";
--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP CONSTRAINT "pickup_handoff_challenges_order_id_orders_id_fk";
--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP CONSTRAINT "pickup_handoff_challenges_batch_id_delivery_batches_id_fk";
--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP CONSTRAINT "pickup_handoff_challenges_run_id_incident_fulfillment_runs_id_fk";
--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" DROP CONSTRAINT "delivery_location_proofs_incident_id_order_incidents_id_fk";
--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" DROP CONSTRAINT "delivery_location_proofs_run_id_incident_fulfillment_runs_id_fk";
--> statement-breakpoint
ALTER TABLE "incident_evidence" DROP CONSTRAINT "incident_evidence_incident_id_order_incidents_id_fk";
--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" DROP CONSTRAINT "incident_evidence_audit_incident_id_order_incidents_id_fk";
--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" DROP CONSTRAINT "rescue_transfer_challenges_run_id_incident_fulfillment_runs_id_fk";
--> statement-breakpoint
DROP TABLE "return_evidence_audit";--> statement-breakpoint
DROP TABLE "return_evidence";--> statement-breakpoint
DROP TABLE "delivery_batches";--> statement-breakpoint
DROP TABLE "incident_claim_components";--> statement-breakpoint
DROP TABLE "incident_fulfillment_items";--> statement-breakpoint
DROP TABLE "incident_fulfillment_orders";--> statement-breakpoint
DROP TABLE "incident_fulfillment_run_refusals";--> statement-breakpoint
DROP TABLE "incident_route_change_proposals";--> statement-breakpoint
DROP TABLE "order_incident_events";--> statement-breakpoint
DROP TABLE "incident_fulfillment_runs";--> statement-breakpoint
DROP TABLE "order_incidents";--> statement-breakpoint
ALTER TABLE "orders" DROP CONSTRAINT "orders_pickup_snapshot_coherent";--> statement-breakpoint
ALTER TABLE "upload_orphan_scan_state" DROP CONSTRAINT "upload_orphan_scan_scope_valid";--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP CONSTRAINT "pickup_handoff_challenges_resource_xor";--> statement-breakpoint
ALTER TABLE "order_conversations" DROP CONSTRAINT "order_conversations_driver_fields_coherent";--> statement-breakpoint
DROP INDEX "orders_store_status_idx";--> statement-breakpoint
DROP INDEX "orders_acceptance_deadline_idx";--> statement-breakpoint
DROP INDEX "orders_late_cancel_idx";--> statement-breakpoint
DROP INDEX "orders_driver_status_created_idx";--> statement-breakpoint
DROP INDEX "orders_general_offer_created_idx";--> statement-breakpoint
DROP INDEX "orders_batch_idx";--> statement-breakpoint
DROP INDEX "orders_shift_idx";--> statement-breakpoint
ALTER TABLE "order_events" ALTER COLUMN "status" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "status" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "status" SET DEFAULT 'PENDING'::text;--> statement-breakpoint
DROP TYPE "public"."order_status";--> statement-breakpoint
CREATE TYPE "public"."order_status" AS ENUM('AWAITING_PAYMENT', 'PENDING', 'ACCEPTED', 'PREPARING', 'READY', 'FULFILLING', 'DELIVERED', 'NOT_FULFILLED', 'CANCELLED');--> statement-breakpoint
ALTER TABLE "order_events" ALTER COLUMN "status" SET DATA TYPE "public"."order_status" USING "status"::"public"."order_status";--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "status" SET DEFAULT 'PENDING'::"public"."order_status";--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "status" SET DATA TYPE "public"."order_status" USING "status"::"public"."order_status";--> statement-breakpoint
CREATE INDEX "orders_store_status_idx" ON "orders" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "orders_acceptance_deadline_idx" ON "orders" USING btree ("status","store_acceptance_deadline_at");--> statement-breakpoint
CREATE INDEX "orders_late_cancel_idx" ON "orders" USING btree ("status","late_cancellation_eligible_at");--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_reason";--> statement-breakpoint
ALTER TABLE "return_obligations" DROP CONSTRAINT "return_obligations_damage_waiver_scope";--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "reason" SET DATA TYPE text;--> statement-breakpoint
DROP TYPE "public"."return_reason";--> statement-breakpoint
CREATE TYPE "public"."return_reason" AS ENUM('CUSTOMER_UNAVAILABLE', 'WRONG_ADDRESS', 'PAYMENT_REFUSED', 'ORDER_CANCELLED', 'ADDRESS_CHANGE_REFUSED', 'DRIVER_INTERRUPTED', 'CARGO_DAMAGED', 'UNSAFE_DELIVERY');--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "reason" SET DATA TYPE "public"."return_reason" USING "reason"::"public"."return_reason";--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_damage_waiver_scope" CHECK (not "return_obligations"."damage_waiver_allowed" or ("return_obligations"."reason"::text = 'CARGO_DAMAGED' and "return_obligations"."compensation_policy" = 'ZERO'));--> statement-breakpoint
DROP INDEX "handoff_code_attempts_order_scope_unique";--> statement-breakpoint
DROP INDEX "handoff_code_attempts_run_scope_unique";--> statement-breakpoint
DROP INDEX "pickup_handoff_challenges_active_order_unique";--> statement-breakpoint
DROP INDEX "pickup_handoff_challenges_active_batch_unique";--> statement-breakpoint
DROP INDEX "pickup_handoff_challenges_active_run_unique";--> statement-breakpoint
DROP INDEX "delivery_location_proofs_run_idx";--> statement-breakpoint
DROP INDEX "order_conversations_driver_identity_unique";--> statement-breakpoint
DROP INDEX "incident_evidence_expires_at_idx";--> statement-breakpoint
DROP INDEX "rescue_transfer_challenge_active_unique";--> statement-breakpoint
DROP INDEX "rescue_transfer_challenge_request_unique";--> statement-breakpoint
ALTER TABLE "incident_evidence" ALTER COLUMN "incident_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "incident_evidence" ALTER COLUMN "expires_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "fulfillment_task_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "delivery_assignment_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "return_obligation_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "funding_source" "ledger_funding_source";--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "rescue_source_wait_minutes" integer;--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD COLUMN "task_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" ADD COLUMN "job_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD COLUMN "fulfillment_task_id" uuid;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD COLUMN "delivery_assignment_id" uuid;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD COLUMN "assignment_id" uuid;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD COLUMN "draft_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD COLUMN "slot" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD COLUMN "transfer_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD COLUMN "source_assignment_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD COLUMN "attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_assignment_tasks_unique" ON "delivery_assignment_tasks" USING btree ("assignment_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_assignments_id_driver_unique" ON "delivery_assignments" USING btree ("id","driver_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_assignments_id_job_unique" ON "delivery_assignments" USING btree ("id","job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_jobs_id_store_unique" ON "delivery_jobs" USING btree ("id","store_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_tasks_id_order_unique" ON "fulfillment_tasks" USING btree ("id","order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_tasks_id_order_store_unique" ON "fulfillment_tasks" USING btree ("id","order_id","store_id");--> statement-breakpoint
ALTER TABLE "fulfillment_incident_events" ADD CONSTRAINT "fulfillment_incident_events_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incident_events" ADD CONSTRAINT "fulfillment_incident_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incident_events" ADD CONSTRAINT "fulfillment_incident_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_affected_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("affected_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_affected_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("affected_assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_origin_user_id_users_id_fk" FOREIGN KEY ("origin_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_current_deadline_id_workflow_deadlines_id_fk" FOREIGN KEY ("current_deadline_id") REFERENCES "public"."workflow_deadlines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_assignment_interruptions" ADD CONSTRAINT "incident_assignment_interruptions_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_assignment_interruptions" ADD CONSTRAINT "incident_assignment_interruptions_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_assignment_interruptions" ADD CONSTRAINT "incident_assignment_interruptions_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_cargo_damage" ADD CONSTRAINT "incident_cargo_damage_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_cargo_damage" ADD CONSTRAINT "incident_cargo_damage_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_contact_deadline_id_workflow_deadlines_id_fk" FOREIGN KEY ("contact_deadline_id") REFERENCES "public"."workflow_deadlines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_draft_claim_components" ADD CONSTRAINT "incident_draft_claim_components_draft_id_incident_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."incident_drafts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_draft_claim_components" ADD CONSTRAINT "incident_draft_claim_components_fulfillment_task_item_id_fulfillment_task_items_id_fk" FOREIGN KEY ("fulfillment_task_item_id") REFERENCES "public"."fulfillment_task_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_affected_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("affected_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_author_user_id_users_id_fk" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_drafts" ADD CONSTRAINT "incident_drafts_submitted_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("submitted_incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claim_components" ADD CONSTRAINT "incident_item_claim_components_claim_id_incident_item_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."incident_item_claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claim_components" ADD CONSTRAINT "incident_item_claim_components_fulfillment_task_item_id_fulfillment_task_items_id_fk" FOREIGN KEY ("fulfillment_task_item_id") REFERENCES "public"."fulfillment_task_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claims" ADD CONSTRAINT "incident_item_claims_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claims" ADD CONSTRAINT "incident_item_claims_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_refund_remedies" ADD CONSTRAINT "incident_refund_remedies_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_refund_remedies" ADD CONSTRAINT "incident_refund_remedies_payment_id_payments_id_fk" FOREIGN KEY ("payment_id") REFERENCES "public"."payments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_refund_remedies" ADD CONSTRAINT "incident_refund_remedies_payment_operation_id_payment_operations_id_fk" FOREIGN KEY ("payment_operation_id") REFERENCES "public"."payment_operations"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_remedies" ADD CONSTRAINT "incident_remedies_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_remedies" ADD CONSTRAINT "incident_remedies_remedy_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("remedy_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_remedies" ADD CONSTRAINT "incident_remedies_replaced_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("replaced_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_safety_reports" ADD CONSTRAINT "incident_safety_reports_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_safety_reports" ADD CONSTRAINT "incident_safety_reports_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_safety_reports" ADD CONSTRAINT "incident_safety_reports_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_source_driver_user_id_users_id_fk" FOREIGN KEY ("source_driver_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_source_location_proof_id_delivery_location_proofs_id_fk" FOREIGN KEY ("source_location_proof_id") REFERENCES "public"."delivery_location_proofs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_arrival_location_proof_id_delivery_location_proofs_id_fk" FOREIGN KEY ("arrival_location_proof_id") REFERENCES "public"."delivery_location_proofs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_interrupted_job_store_fk" FOREIGN KEY ("interrupted_job_id","store_id") REFERENCES "public"."delivery_jobs"("id","store_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_successor_job_store_fk" FOREIGN KEY ("successor_job_id","store_id") REFERENCES "public"."delivery_jobs"("id","store_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_source_assignment_driver_fk" FOREIGN KEY ("source_assignment_id","source_driver_user_id") REFERENCES "public"."delivery_assignments"("id","driver_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_rescuer_assignment_job_fk" FOREIGN KEY ("rescuer_assignment_id","successor_job_id") REFERENCES "public"."delivery_assignments"("id","job_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_handoffs" ADD CONSTRAINT "custody_handoffs_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_handoffs" ADD CONSTRAINT "custody_handoffs_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_handoffs" ADD CONSTRAINT "custody_handoffs_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_handoffs" ADD CONSTRAINT "custody_handoffs_from_user_id_users_id_fk" FOREIGN KEY ("from_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "custody_handoffs" ADD CONSTRAINT "custody_handoffs_to_user_id_users_id_fk" FOREIGN KEY ("to_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignment_tasks" ADD CONSTRAINT "delivery_assignment_tasks_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignment_tasks" ADD CONSTRAINT "delivery_assignment_tasks_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_shift_id_driver_shifts_id_fk" FOREIGN KEY ("shift_id") REFERENCES "public"."driver_shifts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_job_refusals" ADD CONSTRAINT "delivery_job_refusals_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_job_refusals" ADD CONSTRAINT "delivery_job_refusals_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_job_tasks" ADD CONSTRAINT "delivery_job_tasks_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_job_tasks" ADD CONSTRAINT "delivery_job_tasks_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_jobs" ADD CONSTRAINT "delivery_jobs_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_jobs" ADD CONSTRAINT "delivery_jobs_source_driver_user_id_users_id_fk" FOREIGN KEY ("source_driver_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_jobs" ADD CONSTRAINT "delivery_jobs_requested_driver_id_users_id_fk" FOREIGN KEY ("requested_driver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_jobs" ADD CONSTRAINT "delivery_jobs_predecessor_fk" FOREIGN KEY ("predecessor_job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_requests" ADD CONSTRAINT "fulfillment_address_change_requests_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_requests" ADD CONSTRAINT "fulfillment_address_change_requests_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_requests" ADD CONSTRAINT "fulfillment_address_change_requests_proposed_address_id_customer_addresses_id_fk" FOREIGN KEY ("proposed_address_id") REFERENCES "public"."customer_addresses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_request_id_fulfillment_address_change_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."fulfillment_address_change_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_deadline_id_workflow_deadlines_id_fk" FOREIGN KEY ("deadline_id") REFERENCES "public"."workflow_deadlines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_decided_by_driver_id_users_id_fk" FOREIGN KEY ("decided_by_driver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_events" ADD CONSTRAINT "fulfillment_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_events" ADD CONSTRAINT "fulfillment_events_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_events" ADD CONSTRAINT "fulfillment_events_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_events" ADD CONSTRAINT "fulfillment_events_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_events" ADD CONSTRAINT "fulfillment_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_task_items" ADD CONSTRAINT "fulfillment_task_items_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_task_items" ADD CONSTRAINT "fulfillment_task_items_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_task_items" ADD CONSTRAINT "fulfillment_task_items_order_item_option_id_order_item_options_id_fk" FOREIGN KEY ("order_item_option_id") REFERENCES "public"."order_item_options"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_dest_address_id_customer_addresses_id_fk" FOREIGN KEY ("dest_address_id") REFERENCES "public"."customer_addresses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_replaces_fk" FOREIGN KEY ("replaces_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_confirmed_by_user_id_users_id_fk" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_waived_by_user_id_users_id_fk" FOREIGN KEY ("waived_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_task_order_store_fk" FOREIGN KEY ("task_id","order_id","store_id") REFERENCES "public"."fulfillment_tasks"("id","order_id","store_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_assignment_driver_fk" FOREIGN KEY ("assignment_id","driver_user_id") REFERENCES "public"."delivery_assignments"("id","driver_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_assignment_task_fk" FOREIGN KEY ("assignment_id","task_id") REFERENCES "public"."delivery_assignment_tasks"("assignment_id","task_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fulfillment_incident_events_incident_idx" ON "fulfillment_incident_events" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_incident_events_request_key_unique" ON "fulfillment_incident_events" USING btree ("incident_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_incidents_conflict_open_unique" ON "fulfillment_incidents" USING btree ("conflict_key") WHERE "fulfillment_incidents"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_incidents_order_open_unique" ON "fulfillment_incidents" USING btree ("order_id") WHERE "fulfillment_incidents"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_order_idx" ON "fulfillment_incidents" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_store_family_idx" ON "fulfillment_incidents" USING btree ("store_id","family");--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_open_store_created_id_idx" ON "fulfillment_incidents" USING btree ("store_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "fulfillment_incidents"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_open_created_id_idx" ON "fulfillment_incidents" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "fulfillment_incidents"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_task_idx" ON "fulfillment_incidents" USING btree ("affected_task_id") WHERE "fulfillment_incidents"."affected_task_id" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_deadline_idx" ON "fulfillment_incidents" USING btree ("current_deadline_at") WHERE "fulfillment_incidents"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_incidents_current_deadline_unique" ON "fulfillment_incidents" USING btree ("current_deadline_id") WHERE "fulfillment_incidents"."current_deadline_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_assignment_interruptions_incident_unique" ON "incident_assignment_interruptions" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_assignment_interruptions_assignment_idx" ON "incident_assignment_interruptions" USING btree ("assignment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_cargo_damage_incident_unique" ON "incident_cargo_damage" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_cargo_damage_task_idx" ON "incident_cargo_damage" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_delivery_attempts_incident_unique" ON "incident_delivery_attempts" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_delivery_attempts_task_idx" ON "incident_delivery_attempts" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_draft_claim_components_unique" ON "incident_draft_claim_components" USING btree ("draft_id","fulfillment_task_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_drafts_author_request_unique" ON "incident_drafts" USING btree ("author_user_id","request_key");--> statement-breakpoint
CREATE INDEX "incident_drafts_author_status_idx" ON "incident_drafts" USING btree ("author_user_id","status","expires_at");--> statement-breakpoint
CREATE INDEX "incident_drafts_expiry_idx" ON "incident_drafts" USING btree ("expires_at") WHERE "incident_drafts"."status" = 'OPEN';--> statement-breakpoint
CREATE UNIQUE INDEX "incident_item_claim_components_unique" ON "incident_item_claim_components" USING btree ("claim_id","fulfillment_task_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_item_claims_incident_unique" ON "incident_item_claims" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_item_claims_task_idx" ON "incident_item_claims" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_refund_remedies_incident_unique" ON "incident_refund_remedies" USING btree ("incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_refund_remedies_operation_unique" ON "incident_refund_remedies" USING btree ("payment_operation_id");--> statement-breakpoint
CREATE INDEX "incident_refund_remedies_payment_idx" ON "incident_refund_remedies" USING btree ("payment_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_remedies_remedy_task_unique" ON "incident_remedies" USING btree ("remedy_task_id");--> statement-breakpoint
CREATE INDEX "incident_remedies_incident_idx" ON "incident_remedies" USING btree ("incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_safety_reports_incident_unique" ON "incident_safety_reports" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_safety_reports_task_idx" ON "incident_safety_reports" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfers_business_key_unique" ON "rescue_transfers" USING btree ("business_key");--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfers_successor_job_unique" ON "rescue_transfers" USING btree ("successor_job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfers_active_source_unique" ON "rescue_transfers" USING btree ("source_assignment_id") WHERE "rescue_transfers"."status" in ('OPEN', 'ASSIGNED', 'ARRIVED');--> statement-breakpoint
CREATE INDEX "rescue_transfers_incident_idx" ON "rescue_transfers" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE INDEX "rescue_transfers_store_status_idx" ON "rescue_transfers" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "rescue_transfers_active_source_driver_created_id_idx" ON "rescue_transfers" USING btree ("source_driver_user_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "rescue_transfers"."status" in ('ASSIGNED', 'ARRIVED');--> statement-breakpoint
CREATE INDEX "rescue_transfers_rescuer_idx" ON "rescue_transfers" USING btree ("rescuer_assignment_id") WHERE "rescue_transfers"."rescuer_assignment_id" is not null;--> statement-breakpoint
CREATE INDEX "custody_handoffs_task_idx" ON "custody_handoffs" USING btree ("task_id","occurred_at");--> statement-breakpoint
CREATE INDEX "custody_handoffs_assignment_idx" ON "custody_handoffs" USING btree ("assignment_id") WHERE "custody_handoffs"."assignment_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "custody_handoffs_request_unique" ON "custody_handoffs" USING btree ("task_id","request_key") WHERE "custody_handoffs"."request_key" is not null;--> statement-breakpoint
CREATE INDEX "delivery_assignment_tasks_task_idx" ON "delivery_assignment_tasks" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_assignments_active_job_unique" ON "delivery_assignments" USING btree ("job_id") WHERE "delivery_assignments"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "delivery_assignments_driver_idx" ON "delivery_assignments" USING btree ("driver_user_id","status");--> statement-breakpoint
CREATE INDEX "delivery_assignments_shift_idx" ON "delivery_assignments" USING btree ("shift_id") WHERE "delivery_assignments"."shift_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_job_refusals_driver_unique" ON "delivery_job_refusals" USING btree ("job_id","driver_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_job_refusals_request_unique" ON "delivery_job_refusals" USING btree ("job_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_job_tasks_job_task_unique" ON "delivery_job_tasks" USING btree ("job_id","task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_job_tasks_active_task_unique" ON "delivery_job_tasks" USING btree ("task_id") WHERE "delivery_job_tasks"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "delivery_job_tasks_job_idx" ON "delivery_job_tasks" USING btree ("job_id","route_sequence");--> statement-breakpoint
CREATE INDEX "delivery_job_tasks_task_idx" ON "delivery_job_tasks" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "delivery_jobs_store_status_idx" ON "delivery_jobs" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "delivery_jobs_status_idx" ON "delivery_jobs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "delivery_jobs_requested_driver_idx" ON "delivery_jobs" USING btree ("requested_driver_id") WHERE "delivery_jobs"."requested_driver_id" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_address_change_requests_order_idx" ON "fulfillment_address_change_requests" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_address_change_pending_unique" ON "fulfillment_address_change_tasks" USING btree ("task_id") WHERE "fulfillment_address_change_tasks"."status" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_address_change_accepted_unique" ON "fulfillment_address_change_tasks" USING btree ("task_id") WHERE "fulfillment_address_change_tasks"."status" = 'ACCEPTED';--> statement-breakpoint
CREATE INDEX "fulfillment_address_change_tasks_request_idx" ON "fulfillment_address_change_tasks" USING btree ("request_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_command_receipts_scope_unique" ON "fulfillment_command_receipts" USING btree ("actor_kind","actor_id","command_type","resource_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "fulfillment_command_receipts_created_idx" ON "fulfillment_command_receipts" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "fulfillment_events_order_idx" ON "fulfillment_events" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "fulfillment_events_task_idx" ON "fulfillment_events" USING btree ("task_id","created_at") WHERE "fulfillment_events"."task_id" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_events_job_idx" ON "fulfillment_events" USING btree ("job_id","created_at") WHERE "fulfillment_events"."job_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_events_request_unique" ON "fulfillment_events" USING btree ("order_id","request_key") WHERE "fulfillment_events"."request_key" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_task_items_task_idx" ON "fulfillment_task_items" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_task_items_full_unique" ON "fulfillment_task_items" USING btree ("task_id","order_item_id") WHERE "fulfillment_task_items"."order_item_option_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_task_items_option_unique" ON "fulfillment_task_items" USING btree ("task_id","order_item_id","order_item_option_id") WHERE "fulfillment_task_items"."order_item_option_id" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_order_idx" ON "fulfillment_tasks" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_store_status_idx" ON "fulfillment_tasks" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_store_status_created_id_idx" ON "fulfillment_tasks" USING btree ("store_id","status","created_at","id");--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_status_idx" ON "fulfillment_tasks" USING btree ("status");--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_replaces_idx" ON "fulfillment_tasks" USING btree ("replaces_task_id") WHERE "fulfillment_tasks"."replaces_task_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "return_obligations_business_key_unique" ON "return_obligations" USING btree ("business_key");--> statement-breakpoint
CREATE UNIQUE INDEX "return_obligations_open_task_unique" ON "return_obligations" USING btree ("task_id") WHERE "return_obligations"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "return_obligations_store_status_idx" ON "return_obligations" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "return_obligations_driver_idx" ON "return_obligations" USING btree ("driver_user_id","status");--> statement-breakpoint
CREATE INDEX "return_obligations_open_store_created_id_idx" ON "return_obligations" USING btree ("store_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "return_obligations"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "return_obligations_open_driver_created_id_idx" ON "return_obligations" USING btree ("driver_user_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST) WHERE "return_obligations"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_deadlines_business_key_unique" ON "workflow_deadlines" USING btree ("business_key");--> statement-breakpoint
CREATE INDEX "workflow_deadlines_due_idx" ON "workflow_deadlines" USING btree ("due_at") WHERE "workflow_deadlines"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "workflow_deadlines_lease_idx" ON "workflow_deadlines" USING btree ("leased_until") WHERE "workflow_deadlines"."lease_owner" is not null;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_fulfillment_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("fulfillment_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_delivery_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("delivery_assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_return_obligation_id_return_obligations_id_fk" FOREIGN KEY ("return_obligation_id") REFERENCES "public"."return_obligations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD CONSTRAINT "handoff_code_attempts_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" ADD CONSTRAINT "pickup_handoff_challenges_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_task_order_fk" FOREIGN KEY ("fulfillment_task_id","order_id") REFERENCES "public"."fulfillment_tasks"("id","order_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_assignment_driver_fk" FOREIGN KEY ("delivery_assignment_id","driver_user_id") REFERENCES "public"."delivery_assignments"("id","driver_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_assignment_task_fk" FOREIGN KEY ("delivery_assignment_id","fulfillment_task_id") REFERENCES "public"."delivery_assignment_tasks"("assignment_id","task_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD CONSTRAINT "delivery_location_proofs_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD CONSTRAINT "delivery_location_proofs_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_draft_id_incident_drafts_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."incident_drafts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_evidence_audit" ADD CONSTRAINT "incident_evidence_audit_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD CONSTRAINT "rescue_transfer_challenges_transfer_id_rescue_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."rescue_transfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD CONSTRAINT "rescue_transfer_challenges_source_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("source_assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "orders_store_status_created_id_idx" ON "orders" USING btree ("store_id","status","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "orders_customer_created_id_idx" ON "orders" USING btree ("customer_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "ledger_entries_task_idx" ON "ledger_entries" USING btree ("fulfillment_task_id") WHERE "ledger_entries"."fulfillment_task_id" is not null;--> statement-breakpoint
CREATE INDEX "ledger_entries_return_idx" ON "ledger_entries" USING btree ("return_obligation_id") WHERE "ledger_entries"."return_obligation_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "handoff_code_attempts_task_scope_unique" ON "handoff_code_attempts" USING btree ("task_id","purpose","actor_id","code_version");--> statement-breakpoint
CREATE UNIQUE INDEX "pickup_handoff_challenges_active_job_unique" ON "pickup_handoff_challenges" USING btree ("job_id","assignment_generation") WHERE "pickup_handoff_challenges"."consumed_at" is null;--> statement-breakpoint
CREATE INDEX "order_conversations_task_idx" ON "order_conversations" USING btree ("fulfillment_task_id") WHERE "order_conversations"."fulfillment_task_id" is not null;--> statement-breakpoint
CREATE INDEX "order_conversations_assignment_idx" ON "order_conversations" USING btree ("delivery_assignment_id") WHERE "order_conversations"."delivery_assignment_id" is not null;--> statement-breakpoint
CREATE INDEX "delivery_location_proofs_open_assignment_idx" ON "delivery_location_proofs" USING btree ("assignment_id") WHERE "delivery_location_proofs"."closed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_evidence_draft_slot_unique" ON "incident_evidence" USING btree ("draft_id","slot");--> statement-breakpoint
CREATE UNIQUE INDEX "order_conversations_driver_identity_unique" ON "order_conversations" USING btree ("kind","fulfillment_task_id","delivery_assignment_id") WHERE "order_conversations"."delivery_assignment_id" is not null;--> statement-breakpoint
CREATE INDEX "incident_evidence_expires_at_idx" ON "incident_evidence" USING btree ("expires_at") WHERE "incident_evidence"."deleted_at" is null and "incident_evidence"."expires_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfer_challenge_active_unique" ON "rescue_transfer_challenges" USING btree ("transfer_id","source_assignment_id") WHERE "rescue_transfer_challenges"."consumed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfer_challenge_request_unique" ON "rescue_transfer_challenges" USING btree ("transfer_id","request_key");--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_id";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "batch_id";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "shift_id";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_assignment_mode";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_assignment_pay_cents";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_requested_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_request_target";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "requested_driver_id";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_request_refused_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_assigned_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_arrived_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_pending_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_compensation_mode";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_base_pay_cents";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_bonus_percent";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_bonus_cents";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_total_pay_cents";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "returned_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_confirmed_by";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "driver_returned_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "fail_reason";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "pickup_confirmation_mode_snapshot";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "pickup_assignment_generation";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "communication_driver_generation";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "customer_handoff_confirm_available_at";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "customer_handoff_confirm_reason";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "active_recovery_run_id";--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "recovery_custody_generation";--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" DROP COLUMN "run_id";--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP COLUMN "order_id";--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP COLUMN "batch_id";--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP COLUMN "run_id";--> statement-breakpoint
ALTER TABLE "order_conversations" DROP COLUMN "driver_generation";--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" DROP COLUMN "run_id";--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" DROP COLUMN "run_id";--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" DROP COLUMN "custody_generation";--> statement-breakpoint
DELETE FROM "upload_orphan_scan_state" WHERE "scope" = 'PRIVATE_RETURN_EVIDENCE_V1';--> statement-breakpoint
INSERT INTO "upload_orphan_scan_state" ("scope")
VALUES ('PRIVATE_INCIDENT_EVIDENCE_V1')
ON CONFLICT ("scope") DO NOTHING;--> statement-breakpoint
ALTER TABLE "upload_orphan_scan_state" ADD CONSTRAINT "upload_orphan_scan_scope_valid" CHECK ("upload_orphan_scan_state"."scope" in ('PUBLIC_LOGOS_V1', 'PUBLIC_PRODUCTS_V1', 'PRIVATE_INCIDENT_EVIDENCE_V1'));--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_driver_fields_coherent" CHECK (("order_conversations"."kind" = 'CUSTOMER_STORE' and "order_conversations"."fulfillment_task_id" is null and "order_conversations"."delivery_assignment_id" is null and "order_conversations"."driver_user_id" is null and "order_conversations"."driver_access" is null)
        or ("order_conversations"."kind" <> 'CUSTOMER_STORE' and "order_conversations"."fulfillment_task_id" is not null and "order_conversations"."delivery_assignment_id" is not null and "order_conversations"."driver_user_id" is not null and "order_conversations"."driver_access" is not null));--> statement-breakpoint
ALTER TABLE "incident_evidence" ADD CONSTRAINT "incident_evidence_slot_valid" CHECK ("incident_evidence"."slot" between 1 and 3);--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD CONSTRAINT "rescue_transfer_challenge_attempt_count_valid" CHECK ("rescue_transfer_challenges"."attempt_count" >= 0 and "rescue_transfer_challenges"."attempt_count" <= 5);--> statement-breakpoint
DROP TYPE "public"."return_evidence_audit_action";--> statement-breakpoint
DROP TYPE "public"."return_evidence_audit_actor_role";--> statement-breakpoint
DROP TYPE "public"."return_evidence_audit_result";--> statement-breakpoint
DROP TYPE "public"."batch_status";--> statement-breakpoint
DROP TYPE "public"."claim_component_kind";--> statement-breakpoint
DROP TYPE "public"."fulfillment_leg_status";--> statement-breakpoint
DROP TYPE "public"."fulfillment_run_kind";--> statement-breakpoint
DROP TYPE "public"."fulfillment_run_status";--> statement-breakpoint
DROP TYPE "public"."incident_responsibility";--> statement-breakpoint
DROP TYPE "public"."recovery_pickup_mode";--> statement-breakpoint
DROP TYPE "public"."route_change_proposal_status";--> statement-breakpoint
DROP INDEX "order_messages_conversation_seq_idx";--> statement-breakpoint
DROP INDEX "order_support_escalations_status_idx";--> statement-breakpoint
CREATE INDEX "order_messages_conversation_seq_idx" ON "order_messages" USING btree ("conversation_id","sequence" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "order_support_escalations_status_idx" ON "order_support_escalations" USING btree ("status","opened_at" DESC NULLS FIRST);
