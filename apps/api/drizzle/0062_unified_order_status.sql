-- OPS-EXCEPTIONS-01 phase 10 step 4: commercial order status derived from the fulfillment
-- projection. Additive only — AWAITING_DRIVER / OUT_FOR_DELIVERY / DELIVERY_FAILED stay until the
-- phase-10 destructive step retires them. ALTER TYPE ... ADD VALUE cannot run inside a
-- transaction block, so each value is its own statement and is idempotent.
ALTER TYPE "public"."order_status" ADD VALUE IF NOT EXISTS 'FULFILLING' BEFORE 'DELIVERED';--> statement-breakpoint
ALTER TYPE "public"."order_status" ADD VALUE IF NOT EXISTS 'NOT_FULFILLED' AFTER 'DELIVERY_FAILED';
