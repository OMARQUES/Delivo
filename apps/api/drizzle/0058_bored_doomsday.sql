CREATE TYPE "public"."incident_cargo_resolution" AS ENUM('REPLACEMENT', 'REFUND', 'WAIVED');--> statement-breakpoint
CREATE TYPE "public"."incident_remedy_kind" AS ENUM('CORRECTION', 'REPLACEMENT');--> statement-breakpoint
CREATE TABLE "incident_cargo_damage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"damage_category" "incident_damage_category",
	"resolution" "incident_cargo_resolution",
	"refund_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_cargo_damage_refund_valid" CHECK ("incident_cargo_damage"."refund_cents" is null or "incident_cargo_damage"."refund_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_item_claim_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"claim_id" uuid NOT NULL,
	"fulfillment_task_item_id" uuid NOT NULL,
	"quantity" integer NOT NULL,
	"unit_value_cents" integer NOT NULL,
	"component_total_cents" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_item_claim_components_quantity_positive" CHECK ("incident_item_claim_components"."quantity" > 0),
	CONSTRAINT "incident_item_claim_components_value_valid" CHECK ("incident_item_claim_components"."unit_value_cents" >= 0 and "incident_item_claim_components"."component_total_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_item_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"type" "incident_type" NOT NULL,
	"preference" "customer_remedy_preference" NOT NULL,
	"decision" "store_claim_decision",
	"disputed_at" timestamp with time zone,
	"refund_cents" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incident_item_claims_refund_valid" CHECK ("incident_item_claims"."refund_cents" is null or "incident_item_claims"."refund_cents" >= 0)
);
--> statement-breakpoint
CREATE TABLE "incident_remedies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"incident_id" uuid NOT NULL,
	"remedy_task_id" uuid NOT NULL,
	"replaced_task_id" uuid,
	"kind" "incident_remedy_kind" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fulfillment_tasks" ADD COLUMN "claim_window_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "incident_cargo_damage" ADD CONSTRAINT "incident_cargo_damage_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_cargo_damage" ADD CONSTRAINT "incident_cargo_damage_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claim_components" ADD CONSTRAINT "incident_item_claim_components_claim_id_incident_item_claims_id_fk" FOREIGN KEY ("claim_id") REFERENCES "public"."incident_item_claims"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claim_components" ADD CONSTRAINT "incident_item_claim_components_fulfillment_task_item_id_fulfillment_task_items_id_fk" FOREIGN KEY ("fulfillment_task_item_id") REFERENCES "public"."fulfillment_task_items"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claims" ADD CONSTRAINT "incident_item_claims_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_item_claims" ADD CONSTRAINT "incident_item_claims_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_remedies" ADD CONSTRAINT "incident_remedies_incident_id_fulfillment_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."fulfillment_incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_remedies" ADD CONSTRAINT "incident_remedies_remedy_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("remedy_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incident_remedies" ADD CONSTRAINT "incident_remedies_replaced_task_id_fulfillment_tasks_id_fk" FOREIGN KEY ("replaced_task_id") REFERENCES "public"."fulfillment_tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "incident_cargo_damage_incident_unique" ON "incident_cargo_damage" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_cargo_damage_task_idx" ON "incident_cargo_damage" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_item_claim_components_unique" ON "incident_item_claim_components" USING btree ("claim_id","fulfillment_task_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_item_claims_incident_unique" ON "incident_item_claims" USING btree ("incident_id");--> statement-breakpoint
CREATE INDEX "incident_item_claims_task_idx" ON "incident_item_claims" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "incident_remedies_remedy_task_unique" ON "incident_remedies" USING btree ("remedy_task_id");--> statement-breakpoint
CREATE INDEX "incident_remedies_incident_idx" ON "incident_remedies" USING btree ("incident_id");