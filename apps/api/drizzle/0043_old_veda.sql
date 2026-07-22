ALTER TABLE "order_support_escalations" DROP CONSTRAINT "order_support_escalations_note_purge_coherent";--> statement-breakpoint
ALTER TABLE "order_support_escalations" ADD CONSTRAINT "order_support_escalations_note_purge_coherent" CHECK (("order_support_escalations"."status" = 'OPEN' and "order_support_escalations"."internal_note" is null and "order_support_escalations"."resolution_note_purged_at" is null)
        or ("order_support_escalations"."status" = 'CLOSED' and (
          ("order_support_escalations"."internal_note" is not null and "order_support_escalations"."resolution_note_purged_at" is null)
          or ("order_support_escalations"."internal_note" is null and "order_support_escalations"."resolution_note_purged_at" is not null)
        )));