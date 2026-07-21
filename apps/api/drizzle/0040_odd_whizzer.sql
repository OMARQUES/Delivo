CREATE INDEX "orders_driver_status_created_idx" ON "orders" USING btree ("driver_id","status","created_at" DESC NULLS LAST) WHERE "orders"."driver_id" is not null;--> statement-breakpoint
CREATE INDEX "orders_general_offer_created_idx" ON "orders" USING btree ("created_at" DESC NULLS LAST) WHERE "orders"."driver_requested_at" is not null
        and "orders"."driver_request_target" = 'GENERAL'
        and "orders"."driver_id" is null
        and "orders"."batch_id" is null
        and "orders"."fulfillment" = 'DELIVERY'
        and "orders"."status" in ('ACCEPTED', 'PREPARING', 'READY', 'AWAITING_DRIVER');