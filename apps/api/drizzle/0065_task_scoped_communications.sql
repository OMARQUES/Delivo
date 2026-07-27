ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_id_order_unique" UNIQUE("id","order_id");--> statement-breakpoint
ALTER TABLE "delivery_assignments" ADD CONSTRAINT "delivery_assignments_id_driver_unique" UNIQUE("id","driver_user_id");--> statement-breakpoint
ALTER TABLE "order_conversations" ADD COLUMN "fulfillment_task_id" uuid;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD COLUMN "delivery_assignment_id" uuid;--> statement-breakpoint
ALTER TABLE "order_conversations" DROP CONSTRAINT "order_conversations_driver_fields_coherent";--> statement-breakpoint
DROP INDEX "order_conversations_driver_identity_unique";--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_task_order_fk" FOREIGN KEY ("fulfillment_task_id","order_id") REFERENCES "public"."fulfillment_tasks"("id","order_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_assignment_driver_fk" FOREIGN KEY ("delivery_assignment_id","driver_user_id") REFERENCES "public"."delivery_assignments"("id","driver_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_assignment_task_fk" FOREIGN KEY ("delivery_assignment_id","fulfillment_task_id") REFERENCES "public"."delivery_assignment_tasks"("assignment_id","task_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_conversations" ADD CONSTRAINT "order_conversations_driver_fields_coherent" CHECK (("kind" = 'CUSTOMER_STORE' and "fulfillment_task_id" is null and "delivery_assignment_id" is null and "driver_user_id" is null and "driver_access" is null)
        or ("kind" <> 'CUSTOMER_STORE' and "fulfillment_task_id" is not null and "delivery_assignment_id" is not null and "driver_user_id" is not null and "driver_access" is not null));--> statement-breakpoint
CREATE INDEX "order_conversations_task_idx" ON "order_conversations" USING btree ("fulfillment_task_id") WHERE "fulfillment_task_id" is not null;--> statement-breakpoint
CREATE INDEX "order_conversations_assignment_idx" ON "order_conversations" USING btree ("delivery_assignment_id") WHERE "delivery_assignment_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "order_conversations_driver_identity_unique" ON "order_conversations" USING btree ("kind","fulfillment_task_id","delivery_assignment_id") WHERE "delivery_assignment_id" is not null;
