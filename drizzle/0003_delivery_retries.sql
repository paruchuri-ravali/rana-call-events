ALTER TABLE "webhook_deliveries" DROP CONSTRAINT "ck_webhook_deliveries_status";--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "next_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD COLUMN "retry_claimed_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "ix_webhook_deliveries_due_retry" ON "webhook_deliveries" USING btree ("next_retry_at") WHERE "webhook_deliveries"."status" = 'failed' AND "webhook_deliveries"."next_retry_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "ck_webhook_deliveries_status" CHECK ("webhook_deliveries"."status" IN ('delivered','failed','dead_letter'));