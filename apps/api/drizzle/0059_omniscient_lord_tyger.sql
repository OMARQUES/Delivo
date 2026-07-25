CREATE TYPE "public"."incident_attempt_resolution" AS ENUM('RESUMED', 'FAILED');--> statement-breakpoint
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
CREATE TABLE "incident_safety_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"assignment_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_delivery_attempts" ADD CONSTRAINT "incident_delivery_attempts_contact_deadline_id_workflow_deadlines_id_fk" FOREIGN KEY ("contact_deadline_id") REFERENCES "public"."workflow_deadlines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_safety_reports" ADD CONSTRAINT "incident_safety_reports_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_safety_reports" ADD CONSTRAINT "incident_safety_reports_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_safety_reports" ADD CONSTRAINT "incident_safety_reports_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_delivery_attempts_incident_unique" ON "incident_delivery_attempts" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_delivery_attempts_task_idx" ON "incident_delivery_attempts" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_safety_reports_incident_unique" ON "incident_safety_reports" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_safety_reports_task_idx" ON "incident_safety_reports" USING btree ("task_id");