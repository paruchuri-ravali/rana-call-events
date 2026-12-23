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
  /** Populated by repository lookups; optional for hand-built test records. */
  provider?: string;
  externalAccountId?: string;
  signingSecretEncrypted: string;
  previousSigningSecretEncrypted: string | null;
  previousSecretExpiresAt: Date | null;
  enabled: boolean;
}

export interface DashboardStats {
  events: {
    total: number;
    received: number;
    processing: number;
    processed: number;
    failed: number;
  };
  dlq: number;
  totalDurationSeconds: number;
  totalBillableUnits: number;
  deliveries: { delivered: number; failed: number; deadLetter: number };
}

export interface ProviderEventListItem {
  id: string;
  provider?: string | null;
  providerEventId: string;
  providerCallId: string | null;
  eventType: string;
  status: string;
  providerSequence: string | null;
  attemptCount: number;
  failureCount: number;
  nextRetryAt: Date | null;
  lastError: string | null;
  occurredAt: Date;
  createdAt: Date;
  processedAt: Date | null;
  lockedUntil: Date | null;
}

export interface ProviderEventDetail {
  event: ProviderEventListItem & {
    payload: Record<string, unknown>;
    signatureTimestamp: Date;
  };
  call: {
    id: string;
    providerCallId: string;
    direction: string;
    status: string;
    fromNumber: string;
    toNumber: string;
    startedAt: Date | null;
    endedAt: Date | null;
    durationSeconds: number | null;
    providerSequence: string;
    revision: number;
  } | null;
  usage: {
    id: string;
    period: string;
    baseDurationSeconds: number;
    durationSeconds: number;
    billableUnits: number;
    correctionCount: number;
    lastSourceSequence: string;
    updatedAt: Date;
  } | null;
  deliveries: Array<{
    id: string;
    endpointId: string;
    status: string;
    attemptNumber: number;
    responseStatus: number | null;
    error: string | null;
    nextRetryAt: Date | null;
    attemptedAt: Date;
  }>;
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
  claimEvent(workspaceId: string): Promise<{
    id: string;
    fence: number;
    payload: Record<string, unknown>;
    workspaceId: string;
    providerAccountId: string;
    providerEventId: string;
    providerSequence: string | null;
  } | null>;
  listExpiredProcessingEvents(
    workspaceId: string,
    limit?: number,
  ): Promise<Array<{ id: string; fence: number }>>;
  listWorkspacesWithPendingEvents(): Promise<string[]>;
  reclaimEvent(
    eventId: string,
    oldFence: number,
    workspaceId?: string,
  ): Promise<boolean>;
  recordProcessingFailure(
    eventId: string,
    errorMessage: string,
    workspaceId?: string,
  ): Promise<void>;
  scheduleRequeue(
    eventId: string,
    nextRetryAt: Date | null,
    workspaceId?: string,
  ): Promise<void>;
  getEventFailureCount(
    eventId: string,
    workspaceId?: string,
  ): Promise<{ failure_count: number } | null>;
  getDeadLetterEvents(
    maxFailures: number,
    workspaceId?: string,
  ): Promise<
    Array<{
      id: string;
      provider_event_id: string;
      provider_call_id: string | null;
      failure_count: number;
      next_retry_at: Date | null;
      last_error: string | null;
      created_at: Date;
    }>
  >;
  replayDeadLetterEvent(eventId: string, workspaceId?: string): Promise<void>;
  getDashboardStats(
    workspaceId: string,
    dlqThreshold: number,
  ): Promise<DashboardStats>;
  listEvents(input: {
    workspaceId: string;
    status?: string;
    eventType?: string;
    /** Case-insensitive match on provider event id or provider call id. */
    search?: string;
    limit: number;
    offset: number;
  }): Promise<{ items: ProviderEventListItem[]; total: number }>;
  listCalls(input: {
    workspaceId: string;
    limit: number;
    offset: number;
  }): Promise<{ items: CallListItem[]; total: number }>;
  getUsageOverview(workspaceId: string): Promise<UsageOverview>;
  getWorkspaceOverview(workspaceId: string): Promise<WorkspaceOverview | null>;
  listProviderAccountsForDashboard(
    workspaceId: string,
  ): Promise<ProviderAccountSummary[]>;
  getEventDetail(
    workspaceId: string,
    eventId: string,
  ): Promise<ProviderEventDetail | null>;
  findFirstProviderAccountByWorkspace(
    workspaceId: string,
  ): Promise<ProviderAccountRecord | null>;
}

export interface CallListItem {
  id: string;
  providerCallId: string;
  direction: string;
  status: string;
  fromNumber: string;
  toNumber: string;
  startedAt: Date | string | null;
  endedAt: Date | string | null;
  durationSeconds: number | null;
  revision: number;
  billableUnits: number | null;
  usageDurationSeconds: number | null;
  correctionCount: number | null;
  updatedAt: Date | string;
}

export interface WorkspaceOverview {
  id: string;
  name: string;
  slug: string;
  createdAt: Date | string;
  apiKeys: Array<{
    id: string;
    name: string;
    keyPrefix: string;
    lastUsedAt: Date | string | null;
    revokedAt: Date | string | null;
    createdAt: Date | string;
  }>;
}

export interface ProviderAccountSummary {
  id: string;
  provider: string;
  externalAccountId: string;
  enabled: boolean;
  signingSecretLast4: string;
  rotationInProgress: boolean;
  previousSecretExpiresAt: Date | string | null;
  eventCount: number;
  lastEventAt: Date | string | null;
}

export interface UsageOverview {
  months: Array<{
    period: string;
    calls: number;
    durationSeconds: number;
    billableUnits: number;
    corrections: number;
  }>;
  corrections: Array<{
    id: string;
    providerCallId: string;
    oldDurationSeconds: number;
    newDurationSeconds: number;
    deltaSeconds: number;
    reason: string;
    createdAt: Date | string;
  }>;
}

interface ProviderAccountRow {
  id: string;
  workspace_id: string;
  provider: string;
  external_account_id: string;
  signing_secret_encrypted: string;
  previous_signing_secret_encrypted: string | null;
  // Drizzle installs a transparent timestamptz parser on the shared
  // postgres.js client, so raw queries receive the text representation.
  previous_secret_expires_at: string | Date | null;
  enabled: boolean;
}

export function createPostgresWebhookRepository(
  sql: DatabaseSql,
): WebhookRepository {
  return {
    async findProviderAccount(provider, externalAccountId) {
      const [row] = await sql<ProviderAccountRow[]>`
        SELECT
          id,
          workspace_id,
          provider,
          external_account_id,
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
        provider: row.provider,
        externalAccountId: row.external_account_id,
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
      const sequence =
        input.providerSequence === null
          ? null
          : input.providerSequence.toString();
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
          throw new Error(
            "provider event disappeared during duplicate classification",
          );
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

    async claimEvent(workspaceId) {
      const [claimed] = await sql<
        {
          id: string;
          attempt_count: number;
          payload: Record<string, unknown>;
          workspace_id: string;
          provider_account_id: string;
          provider_event_id: string;
          provider_sequence: string | null;
        }[]
      >`
        UPDATE provider_events
        SET
          status = 'processing',
          attempt_count = attempt_count + 1,
          locked_until = now() + interval '30 seconds',
          updated_at = now()
        WHERE id = (
          SELECT id
          FROM provider_events
          WHERE status = 'received'
            AND workspace_id = ${workspaceId}
          ORDER BY created_at ASC
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        RETURNING
          id, attempt_count, payload, workspace_id, provider_account_id,
          provider_event_id, provider_sequence
      `;

      if (!claimed) return null;

      return {
        id: claimed.id,
        fence: claimed.attempt_count,
        payload: claimed.payload,
        workspaceId: claimed.workspace_id,
        providerAccountId: claimed.provider_account_id,
        providerEventId: claimed.provider_event_id,
        providerSequence: claimed.provider_sequence,
      };
    },

    async listExpiredProcessingEvents(workspaceId, limit = 20) {
      const rows = await sql<{ id: string; attempt_count: number }[]>`
        SELECT id, attempt_count
        FROM provider_events
        WHERE workspace_id = ${workspaceId}
          AND status = 'processing'
          AND locked_until IS NOT NULL
          AND locked_until < now()
        ORDER BY locked_until ASC
        LIMIT ${limit}
      `;
      return rows.map((row) => ({ id: row.id, fence: row.attempt_count }));
    },

    async listWorkspacesWithPendingEvents() {
      const rows = await sql<{ workspace_id: string }[]>`
        SELECT DISTINCT workspace_id
        FROM provider_events
        WHERE status = 'received'
           OR (status = 'processing' AND locked_until IS NOT NULL AND locked_until < now())
      `;
      return rows.map((row) => row.workspace_id);
    },

    async reclaimEvent(eventId, oldFence, workspaceId) {
      const [reclaimed] = await sql<{ id: string }[]>`
        UPDATE provider_events
        SET
          status = 'received',
          locked_until = NULL,
          updated_at = now()
        WHERE id = ${eventId}
          AND status = 'processing'
          AND attempt_count = ${oldFence}
          AND locked_until < now()
          ${workspaceId ? sql`AND workspace_id = ${workspaceId}` : sql``}
        RETURNING id
      `;

      return reclaimed !== undefined;
    },

    async recordProcessingFailure(eventId, errorMessage, workspaceId) {
      await sql`
        UPDATE provider_events
        SET
          status = 'failed',
          failure_count = failure_count + 1,
          last_error = ${errorMessage},
          locked_until = NULL,
          updated_at = now()
        WHERE id = ${eventId}
          ${workspaceId ? sql`AND workspace_id = ${workspaceId}` : sql``}
      `;
    },

    async scheduleRequeue(eventId, nextRetryAt, workspaceId) {
      await sql`
        UPDATE provider_events
        SET
          next_retry_at = ${nextRetryAt ? nextRetryAt.toISOString() : null},
          updated_at = now()
        WHERE id = ${eventId}
          ${workspaceId ? sql`AND workspace_id = ${workspaceId}` : sql``}
      `;
    },

    async getEventFailureCount(eventId, workspaceId) {
      const [row] = await sql<{ failure_count: number }[]>`
        SELECT failure_count
        FROM provider_events
        WHERE id = ${eventId}
          ${workspaceId ? sql`AND workspace_id = ${workspaceId}` : sql``}
      `;
      return row ?? null;
    },

    async getDeadLetterEvents(maxFailures, workspaceId) {
      const rows = workspaceId
        ? await sql<
            {
              id: string;
              provider_event_id: string;
              provider_call_id: string | null;
              failure_count: number;
              next_retry_at: string | null;
              last_error: string | null;
              created_at: string | Date;
            }[]
          >`
          SELECT id, provider_event_id, payload->'call'->>'id' AS provider_call_id, failure_count, next_retry_at, last_error, created_at
          FROM provider_events
          WHERE status = 'failed'
            AND failure_count >= ${maxFailures}
            AND workspace_id = ${workspaceId}
          ORDER BY failure_count DESC, next_retry_at ASC NULLS FIRST
        `
        : await sql<
            {
              id: string;
              provider_event_id: string;
              provider_call_id: string | null;
              failure_count: number;
              next_retry_at: string | null;
              last_error: string | null;
              created_at: string | Date;
            }[]
          >`
          SELECT id, provider_event_id, payload->'call'->>'id' AS provider_call_id, failure_count, next_retry_at, last_error, created_at
          FROM provider_events
          WHERE status = 'failed'
            AND failure_count >= ${maxFailures}
          ORDER BY failure_count DESC, next_retry_at ASC NULLS FIRST
        `;

      return rows.map((row) => ({
        id: row.id,
        provider_event_id: row.provider_event_id,
        provider_call_id: row.provider_call_id,
        failure_count: row.failure_count,
        next_retry_at: row.next_retry_at ? new Date(row.next_retry_at) : null,
        last_error: row.last_error,
        created_at: new Date(row.created_at),
      }));
    },

    async replayDeadLetterEvent(eventId, workspaceId) {
      await sql`
        UPDATE provider_events
        SET
          status = 'received',
          failure_count = 0,
          next_retry_at = NULL,
          last_error = NULL,
          locked_until = NULL,
          updated_at = now()
        WHERE id = ${eventId}
          AND status = 'failed'
          ${workspaceId ? sql`AND workspace_id = ${workspaceId}` : sql``}
      `;
    },

    async getDashboardStats(workspaceId, dlqThreshold) {
      const [events] = await sql<
        {
          total: number;
          received: number;
          processing: number;
          processed: number;
          failed: number;
          dlq: number;
        }[]
      >`
        SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE status = 'received')::int AS received,
          count(*) FILTER (WHERE status = 'processing')::int AS processing,
          count(*) FILTER (WHERE status = 'processed')::int AS processed,
          count(*) FILTER (WHERE status = 'failed')::int AS failed,
          count(*) FILTER (
            WHERE status = 'failed' AND failure_count >= ${dlqThreshold}
          )::int AS dlq
        FROM provider_events
        WHERE workspace_id = ${workspaceId}
      `;

      const [usage] = await sql<{ duration: number; units: number }[]>`
        SELECT
          COALESCE(SUM(duration_seconds), 0)::int AS duration,
          COALESCE(SUM(billable_units), 0)::int AS units
        FROM usage_records
        WHERE workspace_id = ${workspaceId}
      `;

      const [deliveries] = await sql<
        { delivered: number; failed: number; dead_letter: number }[]
      >`
        SELECT
          count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
          count(*) FILTER (WHERE status = 'failed')::int AS failed,
          count(*) FILTER (WHERE status = 'dead_letter')::int AS dead_letter
        FROM webhook_deliveries
        WHERE workspace_id = ${workspaceId}
          AND NOT EXISTS (
            SELECT 1 FROM webhook_deliveries newer
            WHERE newer.workspace_id = webhook_deliveries.workspace_id
              AND newer.source_event_id = webhook_deliveries.source_event_id
              AND newer.endpoint_id = webhook_deliveries.endpoint_id
              AND newer.attempt_number > webhook_deliveries.attempt_number
          )
      `;

      return {
        events: {
          total: events?.total ?? 0,
          received: events?.received ?? 0,
          processing: events?.processing ?? 0,
          processed: events?.processed ?? 0,
          failed: events?.failed ?? 0,
        },
        dlq: events?.dlq ?? 0,
        totalDurationSeconds: usage?.duration ?? 0,
        totalBillableUnits: usage?.units ?? 0,
        deliveries: {
          delivered: deliveries?.delivered ?? 0,
          failed: deliveries?.failed ?? 0,
          deadLetter: deliveries?.dead_letter ?? 0,
        },
      };
    },

    async listEvents(input) {
      const statusClause = input.status
        ? sql`AND status = ${input.status}`
        : sql``;

      const typeClause = input.eventType
        ? sql`AND event_type = ${input.eventType}`
        : sql``;
      const searchClause = input.search
        ? sql`AND (provider_event_id ILIKE ${"%" + input.search.replace(/[%_\\]/g, "\\$&") + "%"}
            OR payload->'call'->>'id' ILIKE ${"%" + input.search.replace(/[%_\\]/g, "\\$&") + "%"})`
        : sql``;

      const [countRow] = await sql<{ total: number }[]>`
        SELECT count(*)::int AS total
        FROM provider_events
        WHERE workspace_id = ${input.workspaceId}
          ${statusClause}
          ${typeClause}
          ${searchClause}
      `;

      const rows = await sql<
        {
          id: string;
          provider: string | null;
          provider_event_id: string;
          provider_call_id: string | null;
          event_type: string;
          status: string;
          provider_sequence_text: string | null;
          attempt_count: number;
          failure_count: number;
          next_retry_at: string | Date | null;
          last_error: string | null;
          occurred_at: string | Date;
          created_at: string | Date;
          processed_at: string | Date | null;
          locked_until: string | Date | null;
        }[]
      >`
        SELECT
          id,
          (SELECT pa.provider FROM provider_accounts pa
            WHERE pa.id = provider_events.provider_account_id) AS provider,
          provider_event_id,
          payload->'call'->>'id' AS provider_call_id,
          event_type,
          status,
          provider_sequence::text AS provider_sequence_text,
          attempt_count,
          failure_count,
          next_retry_at,
          last_error,
          occurred_at,
          created_at,
          processed_at,
          locked_until
        FROM provider_events
        WHERE workspace_id = ${input.workspaceId}
          ${statusClause}
          ${typeClause}
          ${searchClause}
        ORDER BY created_at DESC
        LIMIT ${input.limit}
        OFFSET ${input.offset}
      `;

      return {
        items: rows.map((row) => ({
          id: row.id,
          provider: row.provider,
          providerEventId: row.provider_event_id,
          providerCallId: row.provider_call_id,
          eventType: row.event_type,
          status: row.status,
          providerSequence: row.provider_sequence_text,
          attemptCount: row.attempt_count,
          failureCount: row.failure_count,
          nextRetryAt: row.next_retry_at ? new Date(row.next_retry_at) : null,
          lastError: row.last_error,
          occurredAt: new Date(row.occurred_at),
          createdAt: new Date(row.created_at),
          processedAt: row.processed_at ? new Date(row.processed_at) : null,
          lockedUntil: row.locked_until ? new Date(row.locked_until) : null,
        })),
        total: countRow?.total ?? 0,
      };
    },

    async listCalls(input) {
      const [countRow] = await sql<{ total: number }[]>`
        SELECT count(*)::int AS total FROM calls
        WHERE workspace_id = ${input.workspaceId}
      `;
      const rows = await sql<
        {
          id: string;
          provider_call_id: string;
          direction: string;
          status: string;
          from_number: string;
          to_number: string;
          started_at: Date | string | null;
          ended_at: Date | string | null;
          duration_seconds: number | null;
          revision: number;
          billable_units: number | null;
          usage_duration_seconds: number | null;
          correction_count: number | null;
          updated_at: Date | string;
        }[]
      >`
        SELECT c.id, c.provider_call_id, c.direction, c.status,
               c.from_number, c.to_number, c.started_at, c.ended_at,
               c.duration_seconds, c.revision, c.updated_at,
               u.billable_units,
               u.duration_seconds AS usage_duration_seconds,
               u.correction_count
        FROM calls c
        LEFT JOIN usage_records u ON u.call_id = c.id
        WHERE c.workspace_id = ${input.workspaceId}
        ORDER BY c.updated_at DESC
        LIMIT ${input.limit} OFFSET ${input.offset}
      `;
      return {
        total: countRow?.total ?? 0,
        items: rows.map((r) => ({
          id: r.id,
          providerCallId: r.provider_call_id,
          direction: r.direction,
          status: r.status,
          fromNumber: r.from_number,
          toNumber: r.to_number,
          startedAt: r.started_at,
          endedAt: r.ended_at,
          durationSeconds: r.duration_seconds,
          revision: r.revision,
          billableUnits: r.billable_units,
          usageDurationSeconds: r.usage_duration_seconds,
          correctionCount: r.correction_count,
          updatedAt: r.updated_at,
        })),
      };
    },

    async getUsageOverview(workspaceId) {
      const months = await sql<
        {
          period: string;
          calls: number;
          duration_seconds: number;
          billable_units: number;
          corrections: number;
        }[]
      >`
        SELECT period::text AS period,
               count(*)::int AS calls,
               coalesce(sum(duration_seconds), 0)::int AS duration_seconds,
               coalesce(sum(billable_units), 0)::int AS billable_units,
               coalesce(sum(correction_count), 0)::int AS corrections
        FROM usage_records
        WHERE workspace_id = ${workspaceId}
        GROUP BY period
        ORDER BY period DESC
        LIMIT 12
      `;
      const corrections = await sql<
        {
          id: string;
          provider_call_id: string;
          old_duration_seconds: number;
          new_duration_seconds: number;
          delta_seconds: number;
          reason: string;
          created_at: Date | string;
        }[]
      >`
        SELECT uc.id, c.provider_call_id, uc.old_duration_seconds,
               uc.new_duration_seconds, uc.delta_seconds, uc.reason,
               uc.created_at
        FROM usage_corrections uc
        JOIN calls c ON c.id = uc.call_id
        WHERE uc.workspace_id = ${workspaceId}
        ORDER BY uc.created_at DESC
        LIMIT 20
      `;
      return {
        months: months.map((m) => ({
          period: m.period,
          calls: m.calls,
          durationSeconds: m.duration_seconds,
          billableUnits: m.billable_units,
          corrections: m.corrections,
        })),
        corrections: corrections.map((r) => ({
          id: r.id,
          providerCallId: r.provider_call_id,
          oldDurationSeconds: r.old_duration_seconds,
          newDurationSeconds: r.new_duration_seconds,
          deltaSeconds: r.delta_seconds,
          reason: r.reason,
          createdAt: r.created_at,
        })),
      };
    },

    async getWorkspaceOverview(workspaceId) {
      const [ws] = await sql<
        { id: string; name: string; slug: string; created_at: Date | string }[]
      >`SELECT id, name, slug, created_at FROM workspaces WHERE id = ${workspaceId}`;
      if (!ws) return null;
      // Never selects key_hash: only the public prefix is exposed.
      const keys = await sql<
        {
          id: string;
          name: string;
          key_prefix: string;
          last_used_at: Date | string | null;
          revoked_at: Date | string | null;
          created_at: Date | string;
        }[]
      >`
        SELECT id, name, key_prefix, last_used_at, revoked_at, created_at
        FROM api_keys WHERE workspace_id = ${workspaceId}
        ORDER BY created_at
      `;
      return {
        id: ws.id,
        name: ws.name,
        slug: ws.slug,
        createdAt: ws.created_at,
        apiKeys: keys.map((k) => ({
          id: k.id,
          name: k.name,
          keyPrefix: k.key_prefix,
          lastUsedAt: k.last_used_at,
          revokedAt: k.revoked_at,
          createdAt: k.created_at,
        })),
      };
    },

    async listProviderAccountsForDashboard(workspaceId) {
      // Never selects the encrypted secrets: only the last 4 characters.
      const rows = await sql<
        {
          id: string;
          provider: string;
          external_account_id: string;
          enabled: boolean;
          signing_secret_last4: string;
          rotating: boolean;
          previous_secret_expires_at: Date | string | null;
          event_count: number;
          last_event_at: Date | string | null;
        }[]
      >`
        SELECT pa.id, pa.provider, pa.external_account_id, pa.enabled,
               pa.signing_secret_last4,
               (pa.previous_signing_secret_encrypted IS NOT NULL
                 AND (pa.previous_secret_expires_at IS NULL
                      OR pa.previous_secret_expires_at > now())) AS rotating,
               pa.previous_secret_expires_at,
               (SELECT count(*)::int FROM provider_events e
                  WHERE e.provider_account_id = pa.id) AS event_count,
               (SELECT max(e.created_at) FROM provider_events e
                  WHERE e.provider_account_id = pa.id) AS last_event_at
        FROM provider_accounts pa
        WHERE pa.workspace_id = ${workspaceId}
        ORDER BY pa.created_at
      `;
      return rows.map((r) => ({
        id: r.id,
        provider: r.provider,
        externalAccountId: r.external_account_id,
        enabled: r.enabled,
        signingSecretLast4: r.signing_secret_last4,
        rotationInProgress: r.rotating,
        previousSecretExpiresAt: r.previous_secret_expires_at,
        eventCount: r.event_count,
        lastEventAt: r.last_event_at,
      }));
    },

    async getEventDetail(workspaceId, eventId) {
      const [row] = await sql<
        {
          id: string;
          provider_account_id: string;
          provider_event_id: string;
          provider_call_id: string | null;
          event_type: string;
          status: string;
          provider_sequence_text: string | null;
          attempt_count: number;
          failure_count: number;
          next_retry_at: string | Date | null;
          last_error: string | null;
          occurred_at: string | Date;
          created_at: string | Date;
          processed_at: string | Date | null;
          locked_until: string | Date | null;
          signature_timestamp: string | Date;
          payload: Record<string, unknown>;
        }[]
      >`
        SELECT
          id,
          provider_account_id,
          provider_event_id,
          payload->'call'->>'id' AS provider_call_id,
          event_type,
          status,
          provider_sequence::text AS provider_sequence_text,
          attempt_count,
          failure_count,
          next_retry_at,
          last_error,
          occurred_at,
          created_at,
          processed_at,
          locked_until,
          signature_timestamp,
          payload
        FROM provider_events
        WHERE workspace_id = ${workspaceId}
          AND id = ${eventId}
      `;

      if (!row) return null;

      const [call] = row.provider_call_id
        ? await sql<
            {
              id: string;
              provider_call_id: string;
              direction: string;
              status: string;
              from_number: string;
              to_number: string;
              started_at: string | Date | null;
              ended_at: string | Date | null;
              duration_seconds: number | null;
              provider_sequence_text: string;
              revision: number;
            }[]
          >`
            SELECT
              id, provider_call_id, direction, status, from_number, to_number,
              started_at, ended_at, duration_seconds,
              provider_sequence::text AS provider_sequence_text, revision
            FROM calls
            WHERE workspace_id = ${workspaceId}
              AND provider_account_id = ${row.provider_account_id}
              AND provider_call_id = ${row.provider_call_id}
          `
        : [];

      const [usage] = call
        ? await sql<
            {
              id: string;
              period: string;
              base_duration_seconds: number;
              duration_seconds: number;
              billable_units: number;
              correction_count: number;
              last_source_sequence_text: string;
              updated_at: string | Date;
            }[]
          >`
            SELECT
              id, period, base_duration_seconds, duration_seconds,
              billable_units, correction_count,
              last_source_sequence::text AS last_source_sequence_text,
              updated_at
            FROM usage_records
            WHERE workspace_id = ${workspaceId}
              AND call_id = ${call.id}
          `
        : [];

      const deliveries = await sql<
        {
          id: string;
          endpoint_id: string;
          status: string;
          attempt_number: number;
          response_status: number | null;
          error: string | null;
          next_retry_at: string | Date | null;
          attempted_at: string | Date;
        }[]
      >`
        SELECT
          id, endpoint_id, status, attempt_number, response_status, error,
          next_retry_at, attempted_at
        FROM webhook_deliveries
        WHERE workspace_id = ${workspaceId}
          AND source_event_id = ${eventId}
        ORDER BY attempted_at ASC
      `;

      return {
        event: {
          id: row.id,
          providerEventId: row.provider_event_id,
          providerCallId: row.provider_call_id,
          eventType: row.event_type,
          status: row.status,
          providerSequence: row.provider_sequence_text,
          attemptCount: row.attempt_count,
          failureCount: row.failure_count,
          nextRetryAt: row.next_retry_at ? new Date(row.next_retry_at) : null,
          lastError: row.last_error,
          occurredAt: new Date(row.occurred_at),
          createdAt: new Date(row.created_at),
          processedAt: row.processed_at ? new Date(row.processed_at) : null,
          lockedUntil: row.locked_until ? new Date(row.locked_until) : null,
          signatureTimestamp: new Date(row.signature_timestamp),
          payload: row.payload,
        },
        call: call
          ? {
              id: call.id,
              providerCallId: call.provider_call_id,
              direction: call.direction,
              status: call.status,
              fromNumber: call.from_number,
              toNumber: call.to_number,
              startedAt: call.started_at ? new Date(call.started_at) : null,
              endedAt: call.ended_at ? new Date(call.ended_at) : null,
              durationSeconds: call.duration_seconds,
              providerSequence: call.provider_sequence_text,
              revision: call.revision,
            }
          : null,
        usage: usage
          ? {
              id: usage.id,
              period: usage.period,
              baseDurationSeconds: usage.base_duration_seconds,
              durationSeconds: usage.duration_seconds,
              billableUnits: usage.billable_units,
              correctionCount: usage.correction_count,
              lastSourceSequence: usage.last_source_sequence_text,
              updatedAt: new Date(usage.updated_at),
            }
          : null,
        deliveries: deliveries.map((d) => ({
          id: d.id,
          endpointId: d.endpoint_id,
          status: d.status,
          attemptNumber: d.attempt_number,
          responseStatus: d.response_status,
          error: d.error,
          nextRetryAt: d.next_retry_at ? new Date(d.next_retry_at) : null,
          attemptedAt: new Date(d.attempted_at),
        })),
      };
    },

    async findFirstProviderAccountByWorkspace(workspaceId) {
      const [row] = await sql<ProviderAccountRow[]>`
        SELECT
          id,
          workspace_id,
          provider,
          external_account_id,
          signing_secret_encrypted,
          previous_signing_secret_encrypted,
          previous_secret_expires_at,
          enabled
        FROM provider_accounts
        WHERE workspace_id = ${workspaceId}
          AND enabled = true
        ORDER BY created_at ASC
        LIMIT 1
      `;

      if (!row) return null;

      return {
        id: row.id,
        workspaceId: row.workspace_id,
        provider: row.provider,
        externalAccountId: row.external_account_id,
        signingSecretEncrypted: row.signing_secret_encrypted,
        previousSigningSecretEncrypted: row.previous_signing_secret_encrypted,
        previousSecretExpiresAt: row.previous_secret_expires_at
          ? new Date(row.previous_secret_expires_at)
          : null,
        enabled: row.enabled,
      };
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
