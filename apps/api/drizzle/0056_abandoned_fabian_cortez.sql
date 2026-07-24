CREATE TYPE "public"."ledger_funding_source" AS ENUM('PLATFORM', 'STORE', 'DRIVER', 'CUSTOMER');--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "fulfillment_task_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "delivery_assignment_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "return_obligation_id" uuid;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD COLUMN "funding_source" "ledger_funding_source";--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_fulfillment_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("fulfillment_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_delivery_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("delivery_assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_return_obligation_id_return_obligations_id_fk" FOREIGN KEY ("return_obligation_id") REFERENCES "public"."return_obligations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ledger_entries_task_idx" ON "ledger_entries" USING btree ("fulfillment_task_id") WHERE "ledger_entries"."fulfillment_task_id" is not null;--> statement-breakpoint
CREATE INDEX "ledger_entries_return_idx" ON "ledger_entries" USING btree ("return_obligation_id") WHERE "ledger_entries"."return_obligation_id" is not null;