CREATE TYPE "public"."incident_interruption_kind" AS ENUM('NO_SHOW', 'CANNOT_CONTINUE');--> statement-breakpoint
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
ALTER TABLE "incident_assignment_interruptions" ADD CONSTRAINT "incident_assignment_interruptions_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_assignment_interruptions" ADD CONSTRAINT "incident_assignment_interruptions_job_id_delivery_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."delivery_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_assignment_interruptions" ADD CONSTRAINT "incident_assignment_interruptions_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_assignment_interruptions_incident_unique" ON "incident_assignment_interruptions" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_assignment_interruptions_assignment_idx" ON "incident_assignment_interruptions" USING btree ("assignment_id");