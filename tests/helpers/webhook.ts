import { createHmac } from "node:crypto";
import type { Hono } from "hono";
import type { DatabaseSql } from "../../src/db/client.js";
import type { AppEnv } from "../../src/types.js";

/**
 * Shared helpers for Phase 2 webhook tests.
 *
 * Signing is deliberately done with `node:crypto` here, not by calling the
 * implementation, so the tests prove the wire format rather than merely
 * mirroring production code.
 */

export const TEST_PROVIDER = "demo";
export const TEST_SIGNING_SECRET = "whsec_test_acme_0123456789abcdef";
export const TEST_PREVIOUS_SECRET = "whsec_test_acme_previous_fedcba9876543210";
export const TEST_NOW = new Date("2026-12-14T10:00:00.000Z");
export const TEST_NOW_SECONDS = Math.floor(TEST_NOW.getTime() / 1000);

export interface SignWebhookOptions {
  secret: string;
  timestamp: number;
  body: string | Uint8Array;
}

export function signWebhookHeader(options: SignWebhookOptions): string {
  const body =
    typeof options.body === "string"
      ? Buffer.from(options.body, "utf8")
      : options.body;

  const hmac = createHmac("sha256", options.secret);
  hmac.update(`${options.timestamp}.`, "utf8");
  hmac.update(body);

  return `t=${options.timestamp},v1=${hmac.digest("hex")}`;
}

export interface CompletedEventOptions {
  id?: string;
  type?: string;
  occurredAt?: string;
  sequence?: unknown;
  call?: Record<string, unknown>;
}

export function buildCompletedEvent(
  options: CompletedEventOptions = {},
): Record<string, unknown> {
  return {
    id: options.id ?? "evt_test",
    type: options.type ?? "call.completed",
    occurred_at: options.occurredAt ?? "2026-12-14T10:00:00.000Z",
    sequence: options.sequence ?? "100",
    call: {
      id: "call_test",
      direction: "inbound",
      status: "completed",
      from: "+15550000001",
      to: "+15550000002",
      started_at: "2026-12-14T09:58:00.000Z",
      ended_at: "2026-12-14T10:00:00.000Z",
      duration_seconds: 120,
      ...options.call,
    },
  };
}

export interface DeliverWebhookOptions {
  app: Hono<AppEnv>;
  body: string | Record<string, unknown>;
  secret: string;
  provider?: string;
  externalAccountId?: string;
  timestamp?: number;
  /** `null` omits the header; `undefined` signs the body automatically. */
  signatureHeader?: string | null;
  /** `null` omits the header; defaults to `application/json`. */
  contentType?: string | null;
  headers?: Record<string, string>;
}

export async function deliverWebhook(
  options: DeliverWebhookOptions,
): Promise<Response> {
  const rawBody =
    typeof options.body === "string"
      ? options.body
      : JSON.stringify(options.body);
  const timestamp = options.timestamp ?? TEST_NOW_SECONDS;

  const headers: Record<string, string> = {};

  if (options.contentType !== null) {
    headers["content-type"] = options.contentType ?? "application/json";
  }

  if (options.signatureHeader !== null) {
    headers["x-provider-signature"] =
      options.signatureHeader ??
      signWebhookHeader({ secret: options.secret, timestamp, body: rawBody });
  }

  Object.assign(headers, options.headers);

  const provider = options.provider ?? TEST_PROVIDER;
  const account = options.externalAccountId ?? "acct_acme_demo";

  return options.app.request(
    `/v1/webhooks/providers/${encodeURIComponent(provider)}/${encodeURIComponent(account)}`,
    {
      method: "POST",
      headers,
      body: rawBody,
    },
  );
}

export interface ForcedEventState {
  status: "received" | "processing" | "processed" | "failed";
  attemptCount?: number;
  lockedUntil?: Date | null;
  processedAt?: Date | null;
  lastError?: string | null;
}

export async function forceEventState(
  sql: DatabaseSql,
  eventId: string,
  state: ForcedEventState,
): Promise<void> {
  const lockedUntil = state.lockedUntil
    ? state.lockedUntil.toISOString()
    : null;
  const processedAt = state.processedAt
    ? state.processedAt.toISOString()
    : null;

  await sql`
    UPDATE provider_events
    SET
      status = ${state.status},
      attempt_count = ${state.attemptCount ?? 0},
      locked_until = ${lockedUntil}::timestamptz,
      processed_at = ${processedAt}::timestamptz,
      last_error = ${state.lastError ?? null}
    WHERE id = ${eventId}
  `;
}

export interface ProviderEventRow {
  id: string;
  workspace_id: string;
  provider_account_id: string;
  provider_event_id: string;
  event_type: string;
  occurred_at: Date;
  provider_sequence: string | null;
  payload: Record<string, unknown>;
  signature_timestamp: Date;
  status: string;
  attempt_count: number;
  locked_until: Date | null;
  last_error: string | null;
  processed_at: Date | null;
}

interface RawProviderEventRow extends Omit<
  ProviderEventRow,
  "occurred_at" | "signature_timestamp" | "locked_until" | "processed_at"
> {
  occurred_at: string | Date;
  signature_timestamp: string | Date;
  locked_until: string | Date | null;
  processed_at: string | Date | null;
}

export async function getProviderEvent(
  sql: DatabaseSql,
  eventId: string,
): Promise<ProviderEventRow | null> {
  const [row] = await sql<RawProviderEventRow[]>`
    SELECT
      id, workspace_id, provider_account_id, provider_event_id, event_type,
      occurred_at, provider_sequence, payload, signature_timestamp,
      status, attempt_count, locked_until, last_error, processed_at
    FROM provider_events
    WHERE id = ${eventId}
  `;

  if (!row) return null;

  return {
    ...row,
    occurred_at: new Date(row.occurred_at),
    signature_timestamp: new Date(row.signature_timestamp),
    locked_until: row.locked_until ? new Date(row.locked_until) : null,
    processed_at: row.processed_at ? new Date(row.processed_at) : null,
  };
}
