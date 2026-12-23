import type { DatabaseSql } from "../client.js";

/**
 * Persistence for customer webhook endpoints and delivery attempts.
 *
 * Every read and write is scoped by workspace_id: an endpoint or delivery
 * belonging to another tenant is indistinguishable from a missing one, and
 * composite foreign keys in the schema enforce the same rule at rest.
 */

export interface WebhookEndpointRecord {
  id: string;
  workspaceId: string;
  url: string;
  secretEncrypted: string;
  secretLast4: string;
  description: string | null;
  enabled: boolean;
}

export type DeliveryStatus = "delivered" | "failed" | "dead_letter";

export interface WebhookDeliveryRecord {
  id: string;
  workspaceId: string;
  endpointId: string;
  callId: string | null;
  sourceEventId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  status: DeliveryStatus;
  attemptNumber: number;
  responseStatus: number | null;
  error: string | null;
  signature: string | null;
  nextRetryAt: Date | null;
  retryClaimedUntil: Date | null;
  attemptedAt: Date;
}

export interface RecordDeliveryInput {
  workspaceId: string;
  endpointId: string;
  callId: string | null;
  sourceEventId: string | null;
  eventType: string;
  payload: Record<string, unknown>;
  status: DeliveryStatus;
  attemptNumber: number;
  responseStatus: number | null;
  error: string | null;
  signature: string | null;
  nextRetryAt?: Date | null;
}

export interface CreateEndpointInput {
  workspaceId: string;
  url: string;
  secretEncrypted: string;
  secretLast4: string;
  description?: string | null;
  enabled?: boolean;
}

export interface UpdateEndpointInput {
  url?: string;
  description?: string | null;
  enabled?: boolean;
  secretEncrypted?: string;
  secretLast4?: string;
}

export interface CustomerWebhookRepository {
  findActiveEndpoint(
    workspaceId: string,
  ): Promise<WebhookEndpointRecord | null>;
  findEndpointById(
    workspaceId: string,
    endpointId: string,
  ): Promise<WebhookEndpointRecord | null>;
  createEndpoint(input: CreateEndpointInput): Promise<WebhookEndpointRecord>;
  listEndpoints(workspaceId: string): Promise<WebhookEndpointRecord[]>;
  updateEndpoint(
    workspaceId: string,
    endpointId: string,
    input: UpdateEndpointInput,
  ): Promise<WebhookEndpointRecord | null>;
  countAttempts(
    endpointId: string,
    sourceEventId: string | null,
  ): Promise<number>;
  recordDelivery(input: RecordDeliveryInput): Promise<{ id: string }>;
  findDelivery(
    workspaceId: string,
    deliveryId: string,
  ): Promise<WebhookDeliveryRecord | null>;
  listDeliveries(
    workspaceId: string,
    limit?: number,
  ): Promise<WebhookDeliveryRecord[]>;
  listDeliveriesFiltered(input: {
    workspaceId: string;
    status?: string;
    endpointId?: string;
    sourceEventId?: string;
    /** One row per delivery (its newest attempt) instead of every attempt. */
    latestOnly?: boolean;
    limit: number;
    offset: number;
  }): Promise<{ items: WebhookDeliveryRecord[]; total: number }>;
  /**
   * Atomically claim up to `limit` due failed deliveries for retry:
   * sets a claim lease and clears next_retry_at so concurrent workers
   * cannot claim the same attempt. Returns the claimed rows.
   */
  claimDueDeliveries(input: {
    nowIso: string;
    leaseUntilIso: string;
    limit: number;
    workspaceId?: string;
  }): Promise<WebhookDeliveryRecord[]>;
}

type EndpointRow = {
  id: string;
  workspace_id: string;
  url: string;
  secret_encrypted: string;
  secret_last4: string;
  description: string | null;
  enabled: boolean;
};

type DeliveryRow = {
  id: string;
  workspace_id: string;
  endpoint_id: string;
  call_id: string | null;
  source_event_id: string | null;
  event_type: string;
  payload: Record<string, unknown>;
  status: string;
  attempt_number: number;
  response_status: number | null;
  error: string | null;
  signature: string | null;
  next_retry_at: string | Date | null;
  retry_claimed_until: string | Date | null;
  attempted_at: string | Date;
};

function mapEndpoint(row: EndpointRow): WebhookEndpointRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    url: row.url,
    secretEncrypted: row.secret_encrypted,
    secretLast4: row.secret_last4,
    description: row.description,
    enabled: row.enabled,
  };
}

function mapDelivery(row: DeliveryRow): WebhookDeliveryRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    endpointId: row.endpoint_id,
    callId: row.call_id,
    sourceEventId: row.source_event_id,
    eventType: row.event_type,
    payload: row.payload,
    status:
      row.status === "delivered" || row.status === "dead_letter"
        ? row.status
        : "failed",
    attemptNumber: row.attempt_number,
    responseStatus: row.response_status,
    error: row.error,
    signature: row.signature,
    nextRetryAt: row.next_retry_at ? new Date(row.next_retry_at) : null,
    retryClaimedUntil: row.retry_claimed_until
      ? new Date(row.retry_claimed_until)
      : null,
    attemptedAt: new Date(row.attempted_at),
  };
}

export function createPostgresCustomerWebhookRepository(
  sql: DatabaseSql,
): CustomerWebhookRepository {
  return {
    async findActiveEndpoint(workspaceId) {
      const [row] = await sql<EndpointRow[]>`
        SELECT id, workspace_id, url, secret_encrypted, secret_last4, description, enabled
        FROM webhook_endpoints
        WHERE workspace_id = ${workspaceId}
          AND enabled = true
        ORDER BY created_at DESC
        LIMIT 1
      `;
      return row ? mapEndpoint(row) : null;
    },

    async findEndpointById(workspaceId, endpointId) {
      const [row] = await sql<EndpointRow[]>`
        SELECT id, workspace_id, url, secret_encrypted, secret_last4, description, enabled
        FROM webhook_endpoints
        WHERE workspace_id = ${workspaceId}
          AND id = ${endpointId}
      `;
      return row ? mapEndpoint(row) : null;
    },

    async createEndpoint(input) {
      const [row] = await sql<EndpointRow[]>`
        INSERT INTO webhook_endpoints (
          id, workspace_id, url, secret_encrypted, secret_key_version,
          secret_last4, description, enabled, created_at, updated_at
        )
        VALUES (
          gen_random_uuid(),
          ${input.workspaceId},
          ${input.url},
          ${input.secretEncrypted},
          1,
          ${input.secretLast4},
          ${input.description ?? null},
          ${input.enabled ?? true},
          now(), now()
        )
        RETURNING id, workspace_id, url, secret_encrypted, secret_last4, description, enabled
      `;
      if (!row) throw new Error("Failed to create webhook endpoint");
      return mapEndpoint(row);
    },

    async listEndpoints(workspaceId) {
      const rows = await sql<EndpointRow[]>`
        SELECT id, workspace_id, url, secret_encrypted, secret_last4, description, enabled
        FROM webhook_endpoints
        WHERE workspace_id = ${workspaceId}
        ORDER BY created_at DESC
      `;
      return rows.map(mapEndpoint);
    },

    async updateEndpoint(workspaceId, endpointId, input) {
      const [row] = await sql<EndpointRow[]>`
        UPDATE webhook_endpoints
        SET
          url = COALESCE(${input.url ?? null}::text, url),
          description = COALESCE(${input.description ?? null}::text, description),
          enabled = COALESCE(${input.enabled ?? null}::boolean, enabled),
          secret_encrypted = COALESCE(${input.secretEncrypted ?? null}::text, secret_encrypted),
          secret_last4 = COALESCE(${input.secretLast4 ?? null}::text, secret_last4),
          rotated_at = CASE WHEN ${input.secretEncrypted ?? null}::text IS NOT NULL THEN now() ELSE rotated_at END,
          updated_at = now()
        WHERE workspace_id = ${workspaceId}
          AND id = ${endpointId}
        RETURNING id, workspace_id, url, secret_encrypted, secret_last4, description, enabled
      `;
      return row ? mapEndpoint(row) : null;
    },

    async countAttempts(endpointId, sourceEventId) {
      const [row] = sourceEventId
        ? await sql<{ count: number }[]>`
            SELECT count(*)::int AS count
            FROM webhook_deliveries
            WHERE endpoint_id = ${endpointId}
              AND source_event_id = ${sourceEventId}
          `
        : await sql<{ count: number }[]>`
            SELECT count(*)::int AS count
            FROM webhook_deliveries
            WHERE endpoint_id = ${endpointId}
          `;
      return row?.count ?? 0;
    },

    async recordDelivery(input) {
      const [row] = await sql<{ id: string }[]>`
        INSERT INTO webhook_deliveries (
          id, workspace_id, endpoint_id, call_id, source_event_id,
          event_type, payload, status, attempt_number, response_status,
          error, signature, next_retry_at, attempted_at, created_at, updated_at
        )
        VALUES (
          gen_random_uuid(),
          ${input.workspaceId},
          ${input.endpointId},
          ${input.callId},
          ${input.sourceEventId},
          ${input.eventType},
          ${JSON.stringify(input.payload)}::jsonb,
          ${input.status},
          ${input.attemptNumber},
          ${input.responseStatus},
          ${input.error},
          ${input.signature},
          ${input.nextRetryAt ? input.nextRetryAt.toISOString() : null}::timestamptz,
          now(), now(), now()
        )
        RETURNING id
      `;
      if (!row) throw new Error("Failed to record webhook delivery");
      return { id: row.id };
    },

    async findDelivery(workspaceId, deliveryId) {
      const [row] = await sql<DeliveryRow[]>`
        SELECT
          id, workspace_id, endpoint_id, call_id, source_event_id, event_type,
          payload, status, attempt_number, response_status, error, signature,
          next_retry_at, retry_claimed_until, attempted_at
        FROM webhook_deliveries
        WHERE workspace_id = ${workspaceId}
          AND id = ${deliveryId}
      `;
      return row ? mapDelivery(row) : null;
    },

    async listDeliveries(workspaceId, limit = 20) {
      const rows = await sql<DeliveryRow[]>`
        SELECT
          id, workspace_id, endpoint_id, call_id, source_event_id, event_type,
          payload, status, attempt_number, response_status, error, signature,
          next_retry_at, retry_claimed_until, attempted_at
        FROM webhook_deliveries
        WHERE workspace_id = ${workspaceId}
        ORDER BY created_at DESC
        LIMIT ${limit}
      `;
      return rows.map(mapDelivery);
    },

    async listDeliveriesFiltered(input) {
      const statusClause = input.status
        ? sql`AND status = ${input.status}`
        : sql``;
      const endpointClause = input.endpointId
        ? sql`AND endpoint_id = ${input.endpointId}`
        : sql``;
      const sourceClause = input.sourceEventId
        ? sql`AND source_event_id = ${input.sourceEventId}`
        : sql``;
      // Each attempt is its own row. A delivery's current state is its newest
      // attempt, so older failed attempts (already retried) are left out.
      const latestClause = input.latestOnly
        ? sql`AND NOT EXISTS (
            SELECT 1 FROM webhook_deliveries newer
            WHERE newer.workspace_id = webhook_deliveries.workspace_id
              AND newer.source_event_id = webhook_deliveries.source_event_id
              AND newer.endpoint_id = webhook_deliveries.endpoint_id
              AND newer.attempt_number > webhook_deliveries.attempt_number
          )`
        : sql``;

      const [countRow] = await sql<{ total: number }[]>`
        SELECT count(*)::int AS total
        FROM webhook_deliveries
        WHERE workspace_id = ${input.workspaceId}
          ${statusClause}
          ${endpointClause}
          ${sourceClause}
          ${latestClause}
      `;

      const rows = await sql<DeliveryRow[]>`
        SELECT
          id, workspace_id, endpoint_id, call_id, source_event_id, event_type,
          payload, status, attempt_number, response_status, error, signature,
          next_retry_at, retry_claimed_until, attempted_at
        FROM webhook_deliveries
        WHERE workspace_id = ${input.workspaceId}
          ${statusClause}
          ${endpointClause}
          ${sourceClause}
          ${latestClause}
        ORDER BY created_at DESC
        LIMIT ${input.limit}
        OFFSET ${input.offset}
      `;
      return { items: rows.map(mapDelivery), total: countRow?.total ?? 0 };
    },

    async claimDueDeliveries(input) {
      const rows = await sql<DeliveryRow[]>`
        WITH due AS (
          SELECT id
          FROM webhook_deliveries
          WHERE status = 'failed'
            AND next_retry_at IS NOT NULL
            AND next_retry_at <= ${input.nowIso}::timestamptz
            AND (retry_claimed_until IS NULL OR retry_claimed_until < ${input.nowIso}::timestamptz)
            ${input.workspaceId ? sql`AND workspace_id = ${input.workspaceId}` : sql``}
          ORDER BY next_retry_at ASC
          FOR UPDATE SKIP LOCKED
          LIMIT ${input.limit}
        )
        UPDATE webhook_deliveries AS d
        SET
          retry_claimed_until = ${input.leaseUntilIso}::timestamptz,
          next_retry_at = NULL,
          updated_at = now()
        FROM due
        WHERE d.id = due.id
          AND d.status = 'failed'
        RETURNING
          d.id, d.workspace_id, d.endpoint_id, d.call_id, d.source_event_id,
          d.event_type, d.payload, d.status, d.attempt_number,
          d.response_status, d.error, d.signature, d.next_retry_at,
          d.retry_claimed_until, d.attempted_at
      `;
      return rows.map(mapDelivery);
    },
  };
}
