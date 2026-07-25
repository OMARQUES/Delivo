CREATE TYPE "public"."address_change_status" AS ENUM('PENDING', 'ACCEPTED', 'REFUSED', 'TIMED_OUT', 'REPLACED', 'CANCELLED');--> statement-breakpoint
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
ALTER TABLE "fulfillment_address_change_requests" ADD CONSTRAINT "fulfillment_address_change_requests_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_requests" ADD CONSTRAINT "fulfillment_address_change_requests_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_requests" ADD CONSTRAINT "fulfillment_address_change_requests_proposed_address_id_customer_addresses_id_fk" FOREIGN KEY ("proposed_address_id") REFERENCES "public"."customer_addresses"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_request_id_fulfillment_address_change_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."fulfillment_address_change_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_deadline_id_workflow_deadlines_id_fk" FOREIGN KEY ("deadline_id") REFERENCES "public"."workflow_deadlines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_address_change_tasks" ADD CONSTRAINT "fulfillment_address_change_tasks_decided_by_driver_id_users_id_fk" FOREIGN KEY ("decided_by_driver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fulfillment_address_change_requests_order_idx" ON "fulfillment_address_change_requests" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_address_change_pending_unique" ON "fulfillment_address_change_tasks" USING btree ("task_id") WHERE "fulfillment_address_change_tasks"."status" = 'PENDING';--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_address_change_accepted_unique" ON "fulfillment_address_change_tasks" USING btree ("task_id") WHERE "fulfillment_address_change_tasks"."status" = 'ACCEPTED';--> statement-breakpoint
CREATE INDEX "fulfillment_address_change_tasks_request_idx" ON "fulfillment_address_change_tasks" USING btree ("request_id");