ALTER TABLE "provider_events" ADD COLUMN IF NOT EXISTS "failure_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_events" ADD COLUMN IF NOT EXISTS "next_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "ux_webhook_endpoints_workspace_id" UNIQUE("workspace_id","id");--> statement-breakpoint
CREATE TABLE "webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"endpoint_id" uuid NOT NULL,
	"call_id" uuid,
	"source_event_id" uuid,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempt_number" integer NOT NULL,
	"response_status" integer,
	"error" text,
	"signature" text,
	"attempted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_webhook_deliveries_endpoint_event_attempt" UNIQUE("endpoint_id","source_event_id","attempt_number"),
	CONSTRAINT "ck_webhook_deliveries_status" CHECK ("webhook_deliveries"."status" IN ('delivered','failed')),
	CONSTRAINT "ck_webhook_deliveries_attempt_number" CHECK ("webhook_deliveries"."attempt_number" >= 1),
	CONSTRAINT "ck_webhook_deliveries_response_status" CHECK ("webhook_deliveries"."response_status" IS NULL OR ("webhook_deliveries"."response_status" >= 100 AND "webhook_deliveries"."response_status" <= 599)),
	CONSTRAINT "ck_webhook_deliveries_event_type_length" CHECK (char_length("webhook_deliveries"."event_type") BETWEEN 1 AND 64)
);
--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "fk_webhook_deliveries_endpoint_workspace" FOREIGN KEY ("workspace_id","endpoint_id") REFERENCES "public"."webhook_endpoints"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "fk_webhook_deliveries_call_workspace" FOREIGN KEY ("workspace_id","call_id") REFERENCES "public"."calls"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "fk_webhook_deliveries_event_workspace" FOREIGN KEY ("workspace_id","source_event_id") REFERENCES "public"."provider_events"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_webhook_deliveries_workspace_created" ON "webhook_deliveries" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_webhook_deliveries_endpoint_created" ON "webhook_deliveries" USING btree ("endpoint_id","created_at" DESC NULLS LAST);