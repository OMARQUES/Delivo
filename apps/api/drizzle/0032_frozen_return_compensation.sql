ALTER TYPE "public"."ledger_entry_type" ADD VALUE IF NOT EXISTS 'DRIVER_RETURN_ROUTE_CREDIT';--> statement-breakpoint
ALTER TYPE "public"."ledger_entry_type" ADD VALUE IF NOT EXISTS 'STORE_RETURN_ROUTE_DEBIT';--> statement-breakpoint
CREATE TYPE "public"."driver_assignment_mode" AS ENUM('GENERAL_POOL', 'SHIFT');--> statement-breakpoint
CREATE TYPE "public"."return_reason" AS ENUM('DELIVERY_FAILED', 'ORDER_CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."return_compensation_mode" AS ENUM('GENERAL_POOL', 'SHIFT');--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "driver_assignment_mode" "driver_assignment_mode";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "driver_assignment_pay_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_reason" "return_reason";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_compensation_mode" "return_compensation_mode";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_base_pay_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_bonus_percent" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_bonus_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "return_total_pay_cents" integer;--> statement-breakpoint
ALTER TABLE "orders" DROP COLUMN "return_driver_pay_cents";--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_driver_assignment_pay_nonnegative" CHECK ("driver_assignment_pay_cents" IS NULL OR "driver_assignment_pay_cents" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_return_pay_nonnegative" CHECK ("return_base_pay_cents" IS NULL OR "return_base_pay_cents" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_return_bonus_range" CHECK ("return_bonus_percent" IS NULL OR "return_bonus_percent" BETWEEN 0 AND 100);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_return_bonus_nonnegative" CHECK ("return_bonus_cents" IS NULL OR "return_bonus_cents" >= 0);--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_return_total_matches" CHECK ("return_total_pay_cents" IS NULL OR "return_total_pay_cents" = COALESCE("return_base_pay_cents", 0) + COALESCE("return_bonus_cents", 0));--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_shift_return_no_bonus" CHECK ("return_compensation_mode" <> 'SHIFT' OR (COALESCE("return_bonus_percent", 0) = 0 AND COALESCE("return_bonus_cents", 0) = 0));--> statement-breakpoint
