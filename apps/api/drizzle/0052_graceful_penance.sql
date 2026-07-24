CREATE TYPE "public"."custody_handoff_policy" AS ENUM('STORE_TO_DRIVER', 'DRIVER_TO_DRIVER', 'DRIVER_TO_CUSTOMER', 'STORE_TO_CUSTOMER');--> statement-breakpoint
CREATE TYPE "public"."delivery_assignment_status" AS ENUM('ACTIVE', 'RELEASED', 'TRANSFERRED', 'COMPLETED', 'FAILED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."delivery_job_status" AS ENUM('PENDING', 'OFFERED', 'ASSIGNED', 'AT_PICKUP', 'IN_ROUTE', 'COMPLETED', 'FAILED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_task_origin" AS ENUM('ORIGINAL', 'REMEDY');--> statement-breakpoint
CREATE TYPE "public"."fulfillment_task_status" AS ENUM('PLANNED', 'READY', 'ACTIVE', 'AWAITING_RETURN', 'DELIVERED', 'FAILED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."pickup_source" AS ENUM('STORE', 'DRIVER');--> statement-breakpoint
CREATE TYPE "public"."return_obligation_status" AS ENUM('OPEN', 'AWAITING_CONFIRMATION', 'CONFIRMED', 'WAIVED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."workflow_deadline_status" AS ENUM('PENDING', 'DONE', 'CANCELLED');--> statement-breakpoint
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
	"fulfillment" "fulfillment_type" NOT NULL,
	"dest_address_id" uuid,
	"dest_address_text" text,
	"dest_address_reference" text,
	"dest_lat" double precision,
	"dest_lng" double precision,
	"distance_km" real,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "fulfillment_tasks_closed_coherent" CHECK (("fulfillment_tasks"."closed_at" is null) = ("fulfillment_tasks"."status" not in ('DELIVERED', 'FAILED', 'CANCELLED'))),
	CONSTRAINT "fulfillment_tasks_dest_coords_pair" CHECK (("fulfillment_tasks"."dest_lat" is null) = ("fulfillment_tasks"."dest_lng" is null))
);
--> statement-breakpoint
CREATE TABLE "return_obligations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"driver_user_id" uuid NOT NULL,
	"assignment_id" uuid,
	"status" "return_obligation_status" DEFAULT 'OPEN' NOT NULL,
	"reason" "return_reason",
	"compensation_mode" "return_compensation_mode",
	"base_pay_cents" integer,
	"bonus_percent" integer,
	"bonus_cents" integer,
	"total_pay_cents" integer,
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
	CONSTRAINT "return_obligations_base_pay_valid" CHECK ("return_obligations"."base_pay_cents" is null or "return_obligations"."base_pay_cents" >= 0),
	CONSTRAINT "return_obligations_total_pay_valid" CHECK ("return_obligations"."total_pay_cents" is null or "return_obligations"."total_pay_cents" >= 0),
	CONSTRAINT "return_obligations_bonus_cents_valid" CHECK ("return_obligations"."bonus_cents" is null or "return_obligations"."bonus_cents" >= 0)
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
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_confirmed_by_user_id_users_id_fk" FOREIGN KEY ("confirmed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_waived_by_user_id_users_id_fk" FOREIGN KEY ("waived_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deadlines" ADD CONSTRAINT "workflow_deadlines_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "custody_handoffs_task_idx" ON "custody_handoffs" USING btree ("task_id","occurred_at");--> statement-breakpoint
CREATE INDEX "custody_handoffs_assignment_idx" ON "custody_handoffs" USING btree ("assignment_id") WHERE "custody_handoffs"."assignment_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "custody_handoffs_request_unique" ON "custody_handoffs" USING btree ("task_id","request_key") WHERE "custody_handoffs"."request_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_assignment_tasks_unique" ON "delivery_assignment_tasks" USING btree ("assignment_id","task_id");--> statement-breakpoint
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
CREATE INDEX "fulfillment_events_order_idx" ON "fulfillment_events" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "fulfillment_events_task_idx" ON "fulfillment_events" USING btree ("task_id","created_at") WHERE "fulfillment_events"."task_id" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_events_job_idx" ON "fulfillment_events" USING btree ("job_id","created_at") WHERE "fulfillment_events"."job_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_events_request_unique" ON "fulfillment_events" USING btree ("order_id","request_key") WHERE "fulfillment_events"."request_key" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_task_items_task_idx" ON "fulfillment_task_items" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_task_items_full_unique" ON "fulfillment_task_items" USING btree ("task_id","order_item_id") WHERE "fulfillment_task_items"."order_item_option_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_task_items_option_unique" ON "fulfillment_task_items" USING btree ("task_id","order_item_id","order_item_option_id") WHERE "fulfillment_task_items"."order_item_option_id" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_order_idx" ON "fulfillment_tasks" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_store_status_idx" ON "fulfillment_tasks" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_status_idx" ON "fulfillment_tasks" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "return_obligations_business_key_unique" ON "return_obligations" USING btree ("business_key");--> statement-breakpoint
CREATE UNIQUE INDEX "return_obligations_open_task_unique" ON "return_obligations" USING btree ("task_id") WHERE "return_obligations"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "return_obligations_store_status_idx" ON "return_obligations" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "return_obligations_driver_idx" ON "return_obligations" USING btree ("driver_user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_deadlines_business_key_unique" ON "workflow_deadlines" USING btree ("business_key");--> statement-breakpoint
CREATE INDEX "workflow_deadlines_due_idx" ON "workflow_deadlines" USING btree ("due_at") WHERE "workflow_deadlines"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "workflow_deadlines_lease_idx" ON "workflow_deadlines" USING btree ("leased_until") WHERE "workflow_deadlines"."lease_owner" is not null;