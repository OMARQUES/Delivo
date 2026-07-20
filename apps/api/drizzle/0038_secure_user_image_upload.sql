-- SEC-UPLOAD-01 precondition: no backfill is allowed. Fail clearly if legacy non-canonical
-- media keys still exist, instead of surfacing an opaque CHECK violation. The disposable
-- database is reset before validation; this guard never mutates or copies data.
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM "stores" WHERE "logo_key" IS NOT NULL AND "logo_key" !~ '^logos/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$')
		OR EXISTS (SELECT 1 FROM "products" WHERE "photo_key" IS NOT NULL AND "photo_key" !~ '^products/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$')
		OR EXISTS (SELECT 1 FROM "return_evidence" WHERE "object_key" IS NOT NULL AND "object_key" !~ '^return-evidence/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$') THEN
		RAISE EXCEPTION 'SEC-UPLOAD-01: legacy non-canonical media keys present; reset the disposable database before applying canonical constraints (no backfill allowed)';
	END IF;
END $$;
--> statement-breakpoint
CREATE TABLE "upload_orphan_scan_state" (
	"scope" text PRIMARY KEY NOT NULL,
	"cursor" text,
	"lease_owner" text,
	"leased_until" timestamp with time zone,
	"last_failure" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "upload_orphan_scan_scope_valid" CHECK ("upload_orphan_scan_state"."scope" in ('PUBLIC_LOGOS_V1', 'PUBLIC_PRODUCTS_V1', 'PRIVATE_RETURN_EVIDENCE_V1')),
	CONSTRAINT "upload_orphan_scan_last_failure_bounded" CHECK ("upload_orphan_scan_state"."last_failure" is null or char_length("upload_orphan_scan_state"."last_failure") <= 64)
);
--> statement-breakpoint
ALTER TABLE "return_evidence" DROP CONSTRAINT "return_evidence_content_type_allowed";--> statement-breakpoint
ALTER TABLE "stores" ADD COLUMN "logo_size_bytes" integer;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "photo_size_bytes" integer;--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_logo_key_size_coherent" CHECK (("stores"."logo_key" is null and "stores"."logo_size_bytes" is null) or ("stores"."logo_key" is not null and "stores"."logo_size_bytes" is not null));--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_logo_size_bytes_valid" CHECK ("stores"."logo_size_bytes" is null or "stores"."logo_size_bytes" between 1 and 2097152);--> statement-breakpoint
ALTER TABLE "stores" ADD CONSTRAINT "stores_logo_key_canonical" CHECK ("stores"."logo_key" is null or "stores"."logo_key" ~ '^logos/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$');--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_photo_key_size_coherent" CHECK (("products"."photo_key" is null and "products"."photo_size_bytes" is null) or ("products"."photo_key" is not null and "products"."photo_size_bytes" is not null));--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_photo_size_bytes_valid" CHECK ("products"."photo_size_bytes" is null or "products"."photo_size_bytes" between 1 and 2097152);--> statement-breakpoint
ALTER TABLE "products" ADD CONSTRAINT "products_photo_key_canonical" CHECK ("products"."photo_key" is null or "products"."photo_key" ~ '^products/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$');--> statement-breakpoint
ALTER TABLE "return_evidence" ADD CONSTRAINT "return_evidence_object_key_canonical" CHECK ("return_evidence"."object_key" is null or "return_evidence"."object_key" ~ '^return-evidence/v1/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$');--> statement-breakpoint
ALTER TABLE "return_evidence" ADD CONSTRAINT "return_evidence_content_type_allowed" CHECK ("return_evidence"."content_type" = 'image/webp');--> statement-breakpoint
-- SEC-UPLOAD-01: seed exactly one cursor/lease row per orphan-scan scope (idempotent).
INSERT INTO "upload_orphan_scan_state" ("scope") VALUES
	('PUBLIC_LOGOS_V1'), ('PUBLIC_PRODUCTS_V1'), ('PRIVATE_RETURN_EVIDENCE_V1')
ON CONFLICT ("scope") DO NOTHING;