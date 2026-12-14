import type { DatabaseSql } from "../client.js";

/**
 * Persistence for inbound provider events.
 *
 * The retry strategy is three atomic statements rather than one long
 * transaction:
 *
 *   1. INSERT ... ON CONFLICT DO NOTHING        -> new event
 *   2. UPDATE ... WHERE status = 'failed' ...   -> requeue the same row
 *   3. SELECT id, status                        -> classify a duplicate
 *
 * Each statement is atomic and the unique index plus row locks decide the
 * winner. `attempt_count` is never written here: Phase 3 uses it as a claim
 * fence. `received`, `processing` and `processed` rows are never modified.
 */

export interface ProviderAccountRecord {
  id: string;
  workspaceId: string;
  signingSecretEncrypted: string;
  previousSigningSecretEncrypted: string | null;
  previousSecretExpiresAt: Date | null;
  enabled: boolean;
}

export interface RecordEventInput {
  workspaceId: string;
  providerAccountId: string;
  providerEventId: string;
  occurredAt: Date;
  providerSequence: bigint | null;
  payload: Record<string, unknown>;
  signatureTimestamp: Date;
}

export type RecordEventResult =
  | { outcome: "accepted"; eventId: string; retried: boolean }
  | { outcome: "duplicate"; eventId: string };

/**
 * The row stayed `failed` after the bounded second rewrite attempt. This is a
 * concurrency invariant violation, not a client error; the caller should retry.
 */
export class ProviderEventRetryInvariantError extends Error {
  constructor() {
    super("Provider event remained failed after retry attempts");
    this.name = "ProviderEventRetryInvariantError";
  }
}

export interface WebhookRepository {
  findProviderAccount(
    provider: string,
    externalAccountId: string,
  ): Promise<ProviderAccountRecord | null>;
  recordEvent(input: RecordEventInput): Promise<RecordEventResult>;
}

interface ProviderAccountRow {
  id: string;
  workspace_id: string;
  signing_secret_encrypted: string;
  previous_signing_secret_encrypted: string | null;
  // Drizzle installs a transparent timestamptz parser on the shared
  // postgres.js client, so raw queries receive the text representation.
  previous_secret_expires_at: string | Date | null;
  enabled: boolean;
}

export function createPostgresWebhookRepository(sql: DatabaseSql): WebhookRepository {
  return {
    async findProviderAccount(provider, externalAccountId) {
      const [row] = await sql<ProviderAccountRow[]>`
        SELECT
          id,
          workspace_id,
          signing_secret_encrypted,
          previous_signing_secret_encrypted,
          previous_secret_expires_at,
          enabled
        FROM provider_accounts
        WHERE provider = ${provider}
          AND external_account_id = ${externalAccountId}
      `;

      if (!row) return null;

      return {
        id: row.id,
        workspaceId: row.workspace_id,
        signingSecretEncrypted: row.signing_secret_encrypted,
        previousSigningSecretEncrypted: row.previous_signing_secret_encrypted,
        previousSecretExpiresAt: row.previous_secret_expires_at
          ? new Date(row.previous_secret_expires_at)
          : null,
        enabled: row.enabled,
      };
    },

    async recordEvent(input) {
      const payloadJson = JSON.stringify(input.payload);
      const sequence = input.providerSequence === null ? null : input.providerSequence.toString();
      // Pass timestamps as ISO strings with an explicit cast. Drizzle installs
      // a transparent serializer for timestamptz on the shared postgres.js
      // client, so a raw `Date` parameter is not converted to text for us.
      const occurredAt = input.occurredAt.toISOString();
      const signatureTimestamp = input.signatureTimestamp.toISOString();

      let inserted: { id: string }[];
      try {
        inserted = await sql<{ id: string }[]>`
          INSERT INTO provider_events (
            workspace_id, provider_account_id, provider_event_id, event_type,
            occurred_at, provider_sequence, payload, signature_timestamp, status
          )
          VALUES (
            ${input.workspaceId},
            ${input.providerAccountId},
            ${input.providerEventId},
            'call.completed',
            ${occurredAt}::timestamptz,
            ${sequence}::bigint,
            ${payloadJson}::jsonb,
            ${signatureTimestamp}::timestamptz,
            'received'
          )
          ON CONFLICT (provider_account_id, provider_event_id) DO NOTHING
          RETURNING id
        `;
      } catch (error) {
        // Defensive fallback: if a future constraint turns the insert into a
        // unique violation, classify it as a duplicate instead of a 500.
        if (!isUniqueViolation(error)) throw error;
        inserted = [];
      }

      const insertedRow = inserted[0];
      if (insertedRow) {
        return { outcome: "accepted", eventId: insertedRow.id, retried: false };
      }

      // The row already exists. It is retryable only while it is failed and
      // has not been processed; every content field and the state change are
      // written by one statement so a concurrent retry cannot see a mixed row.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const updated = await sql<{ id: string }[]>`
          UPDATE provider_events
          SET
            payload = ${payloadJson}::jsonb,
            occurred_at = ${occurredAt}::timestamptz,
            provider_sequence = ${sequence}::bigint,
            signature_timestamp = ${signatureTimestamp}::timestamptz,
            status = 'received',
            locked_until = NULL,
            last_error = NULL
          WHERE provider_account_id = ${input.providerAccountId}
            AND provider_event_id = ${input.providerEventId}
            AND status = 'failed'
            AND processed_at IS NULL
          RETURNING id
        `;

        const updatedRow = updated[0];
        if (updatedRow) {
          return { outcome: "accepted", eventId: updatedRow.id, retried: true };
        }

        const [existing] = await sql<{ id: string; status: string }[]>`
          SELECT id, status
          FROM provider_events
          WHERE provider_account_id = ${input.providerAccountId}
            AND provider_event_id = ${input.providerEventId}
        `;

        if (!existing) {
          throw new Error("provider event disappeared during duplicate classification");
        }

        if (existing.status !== "failed") {
          return { outcome: "duplicate", eventId: existing.id };
        }

        // The row was still failed after our UPDATE missed it (for example a
        // concurrent worker transitioned it between statements). One bounded
        // second attempt is allowed; after that the caller receives a
        // retryable error rather than a false success.
      }

      throw new ProviderEventRetryInvariantError();
    },
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}
