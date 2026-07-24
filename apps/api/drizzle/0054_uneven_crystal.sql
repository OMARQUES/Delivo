DROP INDEX "handoff_code_attempts_order_scope_unique";--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD COLUMN "task_id" uuid;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD COLUMN "customer_confirm_available_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD COLUMN "customer_confirm_reason" text;--> statement-breakpoint
ALTER TABLE "handoff_code_attempts" ADD CONSTRAINT "handoff_code_attempts_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "handoff_code_attempts_task_scope_unique" ON "handoff_code_attempts" USING btree ("task_id","purpose","actor_id","code_version") WHERE "handoff_code_attempts"."task_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "handoff_code_attempts_order_scope_unique" ON "handoff_code_attempts" USING btree ("order_id","purpose","actor_id","code_version") WHERE "handoff_code_attempts"."run_id" is null and "handoff_code_attempts"."task_id" is null;--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_confirm_reason_bounded" CHECK ("fulfillment_tasks"."customer_confirm_reason" is null or char_length("fulfillment_tasks"."customer_confirm_reason") <= 64);