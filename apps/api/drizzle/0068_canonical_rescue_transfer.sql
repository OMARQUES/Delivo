CREATE TYPE "public"."rescue_transfer_status" AS ENUM(
  'OPEN',
  'ASSIGNED',
  'ARRIVED',
  'COMPLETED',
  'SOURCE_UNAVAILABLE',
  'CANCELLED'
);--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "rescue_source_wait_minutes" integer;--> statement-breakpoint
ALTER TABLE "delivery_jobs" ADD CONSTRAINT "delivery_jobs_id_store_unique" UNIQUE("id","store_id");--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_id_job_unique" UNIQUE("id","job_id");--> statement-breakpoint
DROP TABLE "rescue_transfer_challenges" CASCADE;--> statement-breakpoint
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
  CONSTRAINT "rescue_transfers_rescuer_state_coherent" CHECK (
    ("status" = 'OPEN' and "rescuer_assignment_id" is null)
    or ("status" in ('ASSIGNED', 'ARRIVED', 'COMPLETED', 'SOURCE_UNAVAILABLE') and "rescuer_assignment_id" is not null)
    or "status" = 'CANCELLED'
  ),
  CONSTRAINT "rescue_transfers_arrival_coherent" CHECK (
    ("status" in ('ARRIVED', 'COMPLETED', 'SOURCE_UNAVAILABLE')
      and "arrival_location_proof_id" is not null
      and "arrived_at" is not null
      and "source_unavailable_after" is not null)
    or ("status" in ('OPEN', 'ASSIGNED')
      and "arrival_location_proof_id" is null
      and "arrived_at" is null
      and "source_unavailable_after" is null)
    or ("status" = 'CANCELLED'
      and (("arrival_location_proof_id" is null
          and "arrived_at" is null
          and "source_unavailable_after" is null)
        or ("arrival_location_proof_id" is not null
          and "arrived_at" is not null
          and "source_unavailable_after" is not null)))
  ),
  CONSTRAINT "rescue_transfers_completed_coherent" CHECK (
    ("status" = 'COMPLETED') = ("completed_at" is not null)
  )
);--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_incident_id_fulfillment_incidents_id_fk"
  FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_store_id_stores_id_fk"
  FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_source_driver_user_id_users_id_fk"
  FOREIGN KEY ("source_driver_user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_source_location_proof_id_delivery_location_proofs_id_fk"
  FOREIGN KEY ("source_location_proof_id") REFERENCES "public"."delivery_location_proofs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_arrival_location_proof_id_delivery_location_proofs_id_fk"
  FOREIGN KEY ("arrival_location_proof_id") REFERENCES "public"."delivery_location_proofs"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_interrupted_job_store_fk"
  FOREIGN KEY ("interrupted_job_id","store_id") REFERENCES "public"."delivery_jobs"("id","store_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_successor_job_store_fk"
  FOREIGN KEY ("successor_job_id","store_id") REFERENCES "public"."delivery_jobs"("id","store_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_source_assignment_driver_fk"
  FOREIGN KEY ("source_assignment_id","source_driver_user_id") REFERENCES "public"."delivery_assignments"("id","driver_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfers" ADD CONSTRAINT "rescue_transfers_rescuer_assignment_job_fk"
  FOREIGN KEY ("rescuer_assignment_id","successor_job_id") REFERENCES "public"."delivery_assignments"("id","job_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfers_business_key_unique" ON "rescue_transfers" USING btree ("business_key");--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfers_successor_job_unique" ON "rescue_transfers" USING btree ("successor_job_id");--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfers_active_source_unique" ON "rescue_transfers" USING btree ("source_assignment_id")
  WHERE "status" in ('OPEN', 'ASSIGNED', 'ARRIVED');--> statement-breakpoint
CREATE INDEX "rescue_transfers_incident_idx" ON "rescue_transfers" USING btree ("incident_id","created_at");--> statement-breakpoint
CREATE INDEX "rescue_transfers_store_status_idx" ON "rescue_transfers" USING btree ("store_id","status");--> statement-breakpoint
CREATE INDEX "rescue_transfers_rescuer_idx" ON "rescue_transfers" USING btree ("rescuer_assignment_id")
  WHERE "rescuer_assignment_id" is not null;--> statement-breakpoint
CREATE TABLE "rescue_transfer_challenges" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "transfer_id" uuid NOT NULL,
  "source_assignment_id" uuid NOT NULL,
  "request_key" text NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "consumed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "rescue_transfer_challenge_attempt_count_valid"
    CHECK ("attempt_count" >= 0 and "attempt_count" <= 5)
);--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD CONSTRAINT "rescue_transfer_challenges_transfer_id_rescue_transfers_id_fk"
  FOREIGN KEY ("transfer_id") REFERENCES "public"."rescue_transfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD CONSTRAINT "rescue_transfer_challenges_source_assignment_id_delivery_assignments_id_fk"
  FOREIGN KEY ("source_assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfer_challenge_active_unique" ON "rescue_transfer_challenges" USING btree ("transfer_id","source_assignment_id")
  WHERE "consumed_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfer_challenge_request_unique" ON "rescue_transfer_challenges" USING btree ("transfer_id","request_key");--> statement-breakpoint
CREATE INDEX "rescue_transfer_challenge_expiry_idx" ON "rescue_transfer_challenges" USING btree ("expires_at");
