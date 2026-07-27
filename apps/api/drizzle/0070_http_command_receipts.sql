ALTER TABLE "fulfillment_command_receipts"
  ADD COLUMN "http_status" integer,
  ADD COLUMN "result_body" text,
  ADD COLUMN "result_content_type" text;--> statement-breakpoint
ALTER TABLE "fulfillment_command_receipts"
  DROP CONSTRAINT "fulfillment_command_receipts_completed_coherent";--> statement-breakpoint
ALTER TABLE "fulfillment_command_receipts"
  ADD CONSTRAINT "fulfillment_command_receipts_completed_coherent"
  CHECK (("status" = 'COMPLETED') =
    ("completed_at" is not null
      and "result_code" is not null
      and "http_status" between 200 and 299
      and "result_body" is not null));--> statement-breakpoint
ALTER TABLE "fulfillment_command_receipts"
  ADD CONSTRAINT "fulfillment_command_receipts_result_body_bounded"
  CHECK ("result_body" is null or octet_length("result_body") <= 262144);--> statement-breakpoint
ALTER TABLE "fulfillment_command_receipts"
  ADD CONSTRAINT "fulfillment_command_receipts_result_content_type_bounded"
  CHECK ("result_content_type" is null or char_length("result_content_type") between 1 and 100);
