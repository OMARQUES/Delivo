ALTER TYPE "public"."fulfillment_run_status" ADD VALUE 'ARRIVED_STORE' BEFORE 'PICKED_UP';--> statement-breakpoint
ALTER TYPE "public"."fulfillment_run_status" ADD VALUE 'ARRIVED_CUSTOMER' BEFORE 'COMPLETED';--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" DROP CONSTRAINT "pickup_handoff_challenges_resource_xor";--> statement-breakpoint
DROP INDEX "handoff_code_attempts_scope_unique";--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD COLUMN "run_id" uuid;--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" ADD COLUMN "run_id" uuid;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_runs" ADD COLUMN "pickup_confirmation_mode_snapshot" "pickup_confirmation_mode";--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD CONSTRAINT "handoff_code_attempts_run_id_incident_fulfillment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."incident_fulfillment_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" ADD CONSTRAINT "pickup_handoff_challenges_run_id_incident_fulfillment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."incident_fulfillment_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "handoff_code_attempts_order_scope_unique" ON "handoff_code_attempts" USING btree ("order_id","purpose","actor_id","code_version") WHERE "handoff_code_attempts"."run_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "handoff_code_attempts_run_scope_unique" ON "handoff_code_attempts" USING btree ("run_id","purpose","actor_id","code_version") WHERE "handoff_code_attempts"."run_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "pickup_handoff_challenges_active_run_unique" ON "pickup_handoff_challenges" USING btree ("run_id","assignment_generation") WHERE "pickup_handoff_challenges"."consumed_at" is null and "pickup_handoff_challenges"."run_id" is not null;--> statement-breakpoint
ALTER TABLE "pickup_handoff_challenges" ADD CONSTRAINT "pickup_handoff_challenges_resource_xor" CHECK (num_nonnulls("pickup_handoff_challenges"."order_id", "pickup_handoff_challenges"."batch_id", "pickup_handoff_challenges"."run_id") = 1);