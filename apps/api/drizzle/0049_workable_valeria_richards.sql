CREATE TABLE "incident_fulfillment_run_refusals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"driver_user_id" uuid NOT NULL,
	"request_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD COLUMN "request_key" text;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD COLUMN "decision_request_key" text;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD COLUMN "decided_by_driver_id" uuid;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD COLUMN "correction_address_id" uuid;--> statement-breakpoint
ALTER TABLE "rescue_transfer_challenges" ADD COLUMN "request_key" text NOT NULL;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_run_refusals" ADD CONSTRAINT "incident_fulfillment_run_refusals_run_id_incident_fulfillment_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."incident_fulfillment_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_fulfillment_run_refusals" ADD CONSTRAINT "incident_fulfillment_run_refusals_driver_user_id_users_id_fk" FOREIGN KEY ("driver_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_fulfillment_run_refusals_driver_unique" ON "incident_fulfillment_run_refusals" USING btree ("run_id","driver_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_fulfillment_run_refusals_request_unique" ON "incident_fulfillment_run_refusals" USING btree ("run_id","request_key");--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD CONSTRAINT "incident_route_change_proposals_decided_by_driver_id_users_id_fk" FOREIGN KEY ("decided_by_driver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD CONSTRAINT "order_incidents_correction_address_id_customer_addresses_id_fk" FOREIGN KEY ("correction_address_id") REFERENCES "public"."customer_addresses"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_location_proofs_request_unique" ON "delivery_location_proofs" USING btree ("actor_user_id","purpose","request_key") WHERE "delivery_location_proofs"."request_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "rescue_transfer_challenge_request_unique" ON "rescue_transfer_challenges" USING btree ("run_id","request_key");