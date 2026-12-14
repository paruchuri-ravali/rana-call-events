CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"key_prefix" text NOT NULL,
	"key_hash" text NOT NULL,
	"hash_version" smallint DEFAULT 1 NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_api_keys_prefix" UNIQUE("key_prefix"),
	CONSTRAINT "ck_api_keys_hash_hex" CHECK ("api_keys"."key_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ck_api_keys_prefix_length" CHECK (char_length("api_keys"."key_prefix") BETWEEN 8 AND 40)
);
--> statement-breakpoint
CREATE TABLE "calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider_account_id" uuid NOT NULL,
	"provider_call_id" text NOT NULL,
	"direction" text NOT NULL,
	"status" text NOT NULL,
	"from_number" text NOT NULL,
	"to_number" text NOT NULL,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"duration_seconds" integer,
	"provider_sequence" bigint DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"last_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_calls_account_call" UNIQUE("provider_account_id","provider_call_id"),
	CONSTRAINT "ux_calls_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "ck_calls_status" CHECK ("calls"."status" IN ('in_progress','completed','failed','no_answer','busy','canceled')),
	CONSTRAINT "ck_calls_direction" CHECK ("calls"."direction" IN ('inbound','outbound')),
	CONSTRAINT "ck_calls_duration_non_negative" CHECK ("calls"."duration_seconds" IS NULL OR "calls"."duration_seconds" >= 0),
	CONSTRAINT "ck_calls_sequence_non_negative" CHECK ("calls"."provider_sequence" >= 0),
	CONSTRAINT "ck_calls_revision_positive" CHECK ("calls"."revision" >= 1),
	CONSTRAINT "ck_calls_time_order" CHECK ("calls"."started_at" IS NULL OR "calls"."ended_at" IS NULL OR "calls"."ended_at" >= "calls"."started_at"),
	CONSTRAINT "ck_calls_from_number_length" CHECK (char_length("calls"."from_number") BETWEEN 1 AND 32),
	CONSTRAINT "ck_calls_to_number_length" CHECK (char_length("calls"."to_number") BETWEEN 1 AND 32)
);
--> statement-breakpoint
CREATE TABLE "provider_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_account_id" text NOT NULL,
	"signing_secret_encrypted" text NOT NULL,
	"signing_secret_key_version" smallint DEFAULT 1 NOT NULL,
	"signing_secret_last4" text NOT NULL,
	"previous_signing_secret_encrypted" text,
	"previous_secret_expires_at" timestamp with time zone,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_provider_accounts_provider_external" UNIQUE("provider","external_account_id"),
	CONSTRAINT "ux_provider_accounts_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "ck_provider_accounts_provider_format" CHECK ("provider_accounts"."provider" ~ '^[a-z][a-z0-9_]{1,31}$'),
	CONSTRAINT "ck_provider_accounts_secret_last4" CHECK (char_length("provider_accounts"."signing_secret_last4") = 4),
	CONSTRAINT "ck_provider_accounts_secret_envelope" CHECK ("provider_accounts"."signing_secret_encrypted" ~ '^v[0-9]+\.'),
	CONSTRAINT "ck_provider_accounts_previous_envelope" CHECK ("provider_accounts"."previous_signing_secret_encrypted" IS NULL OR "provider_accounts"."previous_signing_secret_encrypted" ~ '^v[0-9]+\.')
);
--> statement-breakpoint
CREATE TABLE "provider_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"provider_account_id" uuid NOT NULL,
	"provider_event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"provider_sequence" bigint,
	"payload" jsonb NOT NULL,
	"signature_timestamp" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'received' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"last_error" text,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_provider_events_account_event" UNIQUE("provider_account_id","provider_event_id"),
	CONSTRAINT "ux_provider_events_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "ck_provider_events_status" CHECK ("provider_events"."status" IN ('received','processing','processed','failed')),
	CONSTRAINT "ck_provider_events_type" CHECK ("provider_events"."event_type" IN ('call.completed')),
	CONSTRAINT "ck_provider_events_attempt_count" CHECK ("provider_events"."attempt_count" >= 0),
	CONSTRAINT "ck_provider_events_sequence_non_negative" CHECK ("provider_events"."provider_sequence" IS NULL OR "provider_events"."provider_sequence" >= 0),
	CONSTRAINT "ck_provider_events_processed_at" CHECK ("provider_events"."status" <> 'processed' OR "provider_events"."processed_at" IS NOT NULL),
	CONSTRAINT "ck_provider_events_locked_until" CHECK ("provider_events"."status" <> 'processing' OR "provider_events"."locked_until" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "usage_corrections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"usage_record_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"source_event_id" uuid NOT NULL,
	"old_duration_seconds" integer NOT NULL,
	"new_duration_seconds" integer NOT NULL,
	"delta_seconds" integer GENERATED ALWAYS AS ("new_duration_seconds" - "old_duration_seconds") STORED,
	"source_sequence" bigint NOT NULL,
	"reason" text NOT NULL,
	"actor" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_usage_corrections_record_event" UNIQUE("usage_record_id","source_event_id"),
	CONSTRAINT "ux_usage_corrections_record_sequence" UNIQUE("usage_record_id","source_sequence"),
	CONSTRAINT "ck_usage_corrections_old_non_negative" CHECK ("usage_corrections"."old_duration_seconds" >= 0),
	CONSTRAINT "ck_usage_corrections_new_non_negative" CHECK ("usage_corrections"."new_duration_seconds" >= 0),
	CONSTRAINT "ck_usage_corrections_changed" CHECK ("usage_corrections"."new_duration_seconds" <> "usage_corrections"."old_duration_seconds"),
	CONSTRAINT "ck_usage_corrections_sequence_non_negative" CHECK ("usage_corrections"."source_sequence" >= 0),
	CONSTRAINT "ck_usage_corrections_reason" CHECK ("usage_corrections"."reason" IN ('late_terminal_event','provider_correction','manual_adjustment'))
);
--> statement-breakpoint
CREATE TABLE "usage_records" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"call_id" uuid NOT NULL,
	"period" date NOT NULL,
	"base_duration_seconds" integer NOT NULL,
	"duration_seconds" integer NOT NULL,
	"billable_units" integer NOT NULL,
	"last_source_sequence" bigint DEFAULT 0 NOT NULL,
	"correction_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_usage_records_call" UNIQUE("call_id"),
	CONSTRAINT "ux_usage_records_workspace_id" UNIQUE("workspace_id","id"),
	CONSTRAINT "ck_usage_records_base_non_negative" CHECK ("usage_records"."base_duration_seconds" >= 0),
	CONSTRAINT "ck_usage_records_duration_non_negative" CHECK ("usage_records"."duration_seconds" >= 0),
	CONSTRAINT "ck_usage_records_units_non_negative" CHECK ("usage_records"."billable_units" >= 0),
	CONSTRAINT "ck_usage_records_sequence_non_negative" CHECK ("usage_records"."last_source_sequence" >= 0),
	CONSTRAINT "ck_usage_records_correction_count" CHECK ("usage_records"."correction_count" >= 0),
	CONSTRAINT "ck_usage_records_period_start" CHECK ("usage_records"."period" = date_trunc('month', "usage_records"."period")::date)
);
--> statement-breakpoint
CREATE TABLE "webhook_endpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"url" text NOT NULL,
	"secret_encrypted" text NOT NULL,
	"secret_key_version" smallint DEFAULT 1 NOT NULL,
	"secret_last4" text NOT NULL,
	"description" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"rotated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_webhook_endpoints_url" CHECK ("webhook_endpoints"."url" ~ '^https?://' AND char_length("webhook_endpoints"."url") <= 2048),
	CONSTRAINT "ck_webhook_endpoints_secret_last4" CHECK (char_length("webhook_endpoints"."secret_last4") = 4),
	CONSTRAINT "ck_webhook_endpoints_secret_envelope" CHECK ("webhook_endpoints"."secret_encrypted" ~ '^v[0-9]+\.')
);
--> statement-breakpoint
CREATE TABLE "workspaces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"slug" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ux_workspaces_slug" UNIQUE("slug"),
	CONSTRAINT "ck_workspaces_name_length" CHECK (char_length("workspaces"."name") BETWEEN 1 AND 200),
	CONSTRAINT "ck_workspaces_slug_format" CHECK ("workspaces"."slug" ~ '^[a-z0-9][a-z0-9-]{1,62}$')
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "fk_calls_account_workspace" FOREIGN KEY ("workspace_id","provider_account_id") REFERENCES "public"."provider_accounts"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "fk_calls_last_event_workspace" FOREIGN KEY ("workspace_id","last_event_id") REFERENCES "public"."provider_events"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_accounts" ADD CONSTRAINT "provider_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_events" ADD CONSTRAINT "fk_provider_events_account_workspace" FOREIGN KEY ("workspace_id","provider_account_id") REFERENCES "public"."provider_accounts"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_corrections" ADD CONSTRAINT "fk_usage_corrections_record_workspace" FOREIGN KEY ("workspace_id","usage_record_id") REFERENCES "public"."usage_records"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_corrections" ADD CONSTRAINT "fk_usage_corrections_call_workspace" FOREIGN KEY ("workspace_id","call_id") REFERENCES "public"."calls"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_corrections" ADD CONSTRAINT "fk_usage_corrections_event_workspace" FOREIGN KEY ("workspace_id","source_event_id") REFERENCES "public"."provider_events"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_records" ADD CONSTRAINT "fk_usage_records_call_workspace" FOREIGN KEY ("workspace_id","call_id") REFERENCES "public"."calls"("workspace_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD CONSTRAINT "webhook_endpoints_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_api_keys_workspace_active" ON "api_keys" USING btree ("workspace_id") WHERE "api_keys"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "ix_calls_workspace_ended" ON "calls" USING btree ("workspace_id","ended_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_calls_workspace_status" ON "calls" USING btree ("workspace_id","status");--> statement-breakpoint
CREATE INDEX "ix_provider_accounts_workspace" ON "provider_accounts" USING btree ("workspace_id");--> statement-breakpoint
CREATE INDEX "ix_provider_events_workspace_created" ON "provider_events" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_provider_events_pending" ON "provider_events" USING btree ("status","locked_until") WHERE "provider_events"."status" <> 'processed';--> statement-breakpoint
CREATE INDEX "ix_usage_corrections_workspace_created" ON "usage_corrections" USING btree ("workspace_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "ix_usage_corrections_call" ON "usage_corrections" USING btree ("call_id");--> statement-breakpoint
CREATE INDEX "ix_usage_records_workspace_period" ON "usage_records" USING btree ("workspace_id","period");--> statement-breakpoint
CREATE UNIQUE INDEX "ux_webhook_endpoints_one_active" ON "webhook_endpoints" USING btree ("workspace_id") WHERE "webhook_endpoints"."enabled";--> statement-breakpoint
CREATE INDEX "ix_webhook_endpoints_workspace_created" ON "webhook_endpoints" USING btree ("workspace_id","created_at" DESC NULLS LAST);