ALTER TABLE "delivery_location_proofs"
  ADD COLUMN "assignment_id" uuid;
--> statement-breakpoint
ALTER TABLE "delivery_location_proofs"
  ADD CONSTRAINT "delivery_location_proofs_assignment_id_delivery_assignments_id_fk"
  FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id")
  ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "delivery_location_proofs_open_assignment_idx"
  ON "delivery_location_proofs" USING btree ("assignment_id")
  WHERE "closed_at" is null;
--> statement-breakpoint
CREATE INDEX "orders_store_status_created_id_idx"
  ON "orders" USING btree ("store_id", "status", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "orders_customer_created_id_idx"
  ON "orders" USING btree ("customer_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "fulfillment_tasks_store_status_created_id_idx"
  ON "fulfillment_tasks" USING btree ("store_id", "status", "created_at", "id");
--> statement-breakpoint
CREATE INDEX "return_obligations_open_store_created_id_idx"
  ON "return_obligations" USING btree ("store_id", "created_at" DESC, "id" DESC)
  WHERE "closed_at" is null;
--> statement-breakpoint
CREATE INDEX "return_obligations_open_driver_created_id_idx"
  ON "return_obligations" USING btree ("driver_user_id", "created_at" DESC, "id" DESC)
  WHERE "closed_at" is null;
--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_open_store_created_id_idx"
  ON "fulfillment_incidents" USING btree ("store_id", "created_at" DESC, "id" DESC)
  WHERE "closed_at" is null;
--> statement-breakpoint
CREATE INDEX "fulfillment_incidents_open_created_id_idx"
  ON "fulfillment_incidents" USING btree ("created_at" DESC, "id" DESC)
  WHERE "closed_at" is null;
--> statement-breakpoint
CREATE INDEX "rescue_transfers_active_source_driver_created_id_idx"
  ON "rescue_transfers" USING btree ("source_driver_user_id", "created_at" DESC, "id" DESC)
  WHERE "status" in ('ASSIGNED', 'ARRIVED');
