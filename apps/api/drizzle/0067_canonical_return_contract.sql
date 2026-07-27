CREATE TYPE "public"."return_compensation_policy" AS ENUM('STANDARD', 'ZERO');--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD CONSTRAINT "fulfillment_tasks_id_order_store_unique" UNIQUE("id","order_id","store_id");--> statement-breakpoint
ALTER TABLE "return_obligations" ADD COLUMN "post_return_task_status" "fulfillment_task_status" NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD COLUMN "compensation_policy" "return_compensation_policy" NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD COLUMN "damage_waiver_allowed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "assignment_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "reason" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "compensation_mode" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "base_pay_cents" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "bonus_percent" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "bonus_cents" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" ALTER COLUMN "total_pay_cents" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "return_obligations" DROP CONSTRAINT "return_obligations_assignment_id_delivery_assignments_id_fk";--> statement-breakpoint
ALTER TABLE "return_obligations" DROP CONSTRAINT "return_obligations_base_pay_valid";--> statement-breakpoint
ALTER TABLE "return_obligations" DROP CONSTRAINT "return_obligations_total_pay_valid";--> statement-breakpoint
ALTER TABLE "return_obligations" DROP CONSTRAINT "return_obligations_bonus_cents_valid";--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_assignment_id_delivery_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."delivery_assignments"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_task_order_store_fk" FOREIGN KEY ("task_id","order_id","store_id") REFERENCES "public"."fulfillment_tasks"("id","order_id","store_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_assignment_driver_fk" FOREIGN KEY ("assignment_id","driver_user_id") REFERENCES "public"."delivery_assignments"("id","driver_user_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_assignment_task_fk" FOREIGN KEY ("assignment_id","task_id") REFERENCES "public"."delivery_assignment_tasks"("assignment_id","task_id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_post_status_valid" CHECK ("post_return_task_status" in ('READY', 'AWAITING_RESOLUTION', 'FAILED', 'CANCELLED'));--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_base_pay_valid" CHECK ("base_pay_cents" >= 0);--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_total_pay_valid" CHECK ("total_pay_cents" >= 0);--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_bonus_percent_valid" CHECK ("bonus_percent" between 0 and 100);--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_bonus_cents_valid" CHECK ("bonus_cents" >= 0);--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_total_pay_coherent" CHECK ("total_pay_cents" = "base_pay_cents" + "bonus_cents");--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_zero_policy_coherent" CHECK ("compensation_policy" <> 'ZERO' or ("base_pay_cents" = 0 and "bonus_percent" = 0 and "bonus_cents" = 0 and "total_pay_cents" = 0));--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_damage_waiver_scope" CHECK (not "damage_waiver_allowed" or ("reason"::text = 'CARGO_DAMAGED' and "compensation_policy" = 'ZERO'));--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_resolution_actor_coherent" CHECK (
  ("status" = 'CONFIRMED' and "confirmed_by_user_id" is not null and "confirmed_at" is not null and "waived_by_user_id" is null and "waived_at" is null)
  or ("status" = 'WAIVED' and "damage_waiver_allowed" and "waived_by_user_id" is not null and "waived_at" is not null and "confirmed_by_user_id" is null and "confirmed_at" is null)
  or ("status" in ('OPEN', 'AWAITING_CONFIRMATION', 'CANCELLED') and "confirmed_by_user_id" is null and "confirmed_at" is null and "waived_by_user_id" is null and "waived_at" is null)
);--> statement-breakpoint
ALTER TABLE "return_obligations" ADD CONSTRAINT "return_obligations_driver_declaration_coherent" CHECK ("status" <> 'AWAITING_CONFIRMATION' or "driver_returned_at" is not null);
