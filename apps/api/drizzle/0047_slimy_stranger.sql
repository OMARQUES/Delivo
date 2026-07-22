ALTER TABLE "delivery_location_proofs" ADD COLUMN "delete_lease_owner" text;--> statement-breakpoint
ALTER TABLE "delivery_location_proofs" ADD COLUMN "delete_leased_until" timestamp with time zone;