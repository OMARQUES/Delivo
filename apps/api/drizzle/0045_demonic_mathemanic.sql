DROP INDEX "order_incident_events_request_key_unique";--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD COLUMN "deadline_lease_owner" text;--> statement-breakpoint
ALTER TABLE "incident_route_change_proposals" ADD COLUMN "deadline_leased_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD COLUMN "deadline_lease_owner" text;--> statement-breakpoint
ALTER TABLE "order_incidents" ADD COLUMN "deadline_leased_until" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "order_incident_events_request_key_unique" ON "order_incident_events" USING btree ("incident_id","request_key");