CREATE TYPE "public"."incident_family" AS ENUM('ITEM_CLAIM', 'DELIVERY_ATTEMPT', 'ASSIGNMENT_INTERRUPTION', 'CARGO_DAMAGE', 'SAFETY');--> statement-breakpoint
CREATE TYPE "public"."incident_visibility" AS ENUM('INTERNAL', 'CUSTOMER');--> statement-breakpoint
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
	"conflict_key" text NOT NULL,
	"holds_store_proceeds" boolean DEFAULT false NOT NULL,
	"current_deadline_at" timestamp with time zone,
	"public_reason_code" text,
	"private_note" text,
	"outcome" "incident_outcome",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "fulfillment_incidents_outcome_coherent" CHECK (("fulfillment_incidents"."outcome" is null) = ("fulfillment_incidents"."closed_at" is null)),
	CONSTRAINT "fulfillment_incidents_public_reason_bounded" CHECK ("fulfillment_incidents"."public_reason_code" is null or char_length("fulfillment_incidents"."public_reason_code") <= 64),
	CONSTRAINT "fulfillment_incidents_private_note_bounded" CHECK ("fulfillment_incidents"."private_note" is null or char_length("fulfillment_incidents"."private_note") <= 1000)
);
--> statement-breakpoint
ALTER TABLE "fulfillment_incident_events" ADD CONSTRAINT "fulfillment_incident_events_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incident_events" ADD CONSTRAINT "fulfillment_incident_events_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incident_events" ADD CONSTRAINT "fulfillment_incident_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_affected_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("affected_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_affected_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("affected_assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_customer_id_users_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fulfillment_incidents" ADD CONSTRAINT "fulfillment_incidents_origin_user_id_users_id_fk" FOREIGN KEY ("origin_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fulfillment_incident_events_incident_idx" ON "fulfillment_incident_events" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_incident_events_request_key_unique" ON "fulfillment_incident_events" USING btree ("incident_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "fulfillment_incidents_conflict_open_unique" ON "fulfillment_incidents" USING btree ("conflict_key") WHERE "fulfillment_incidents"."closed_at" is null;--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_order_idx" ON "fulfillment_incidents" USING btree ("order_id","created_at");--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_store_family_idx" ON "fulfillment_incidents" USING btree ("store_id","family");--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_task_idx" ON "fulfillment_incidents" USING btree ("affected_task_id") WHERE "fulfillment_incidents"."affected_task_id" is not null;--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_deadline_idx" ON "fulfillment_incidents" USING btree ("current_deadline_at") WHERE "fulfillment_incidents"."closed_at" is null;