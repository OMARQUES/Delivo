CREATE TABLE "rescue_transfer_challenges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"custody_generation" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD CONSTRAINT "rescue_transfer_challenges_run_id_incident_fulfillment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."incident_fulfillment_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfer_challenge_active_unique" ON "rescue_transfer_challenges" USING btree ("run_id","custody_generation") WHERE "rescue_transfer_challenges"."consumed_at" is null;--> statement-breakpoint
CREATE INDEX "rescue_transfer_challenge_expiry_idx" ON "rescue_transfer_challenges" USING btree ("expires_at");