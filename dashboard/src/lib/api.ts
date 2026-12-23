/**
 * Typed client for the RANA Call Events backend.
 *
 * Base URL: VITE_API_BASE_URL when set (direct API origin, needs the
 * backend CORS allowlist), otherwise "/api" (Vite dev proxy rewrites it
 * to the backend — see vite.config.ts).
 *
 * The workspace API key lives only in sessionStorage and is sent as a
 * Bearer token. Provider signing secrets never reach the browser: the
 * "Send Test Event" flow is signed server-side by the backend demo
 * endpoint.
 */

import { recordApiCall } from "@/lib/api-log";

const SESSION_KEY = "rana_dashboard_api_key";

export function getStoredApiKey(): string | null {
  try {
    return sessionStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

export function storeApiKey(key: string): void {
  try {
    sessionStorage.setItem(SESSION_KEY, key.trim());
  } catch {
    // storage unavailable (private mode) — key lives in memory only
  }
}

export function clearStoredApiKey(): void {
  try {
    sessionStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

export const BASE_URL =
  (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(
    /\/$/,
    "",
  ) || "/api";

export interface ExamplesResponse {
  status: string;
  run_id: string;
  examples: {
    key: string;
    label: string;
    provider_call_id: string;
    provider_event_id: string;
    event_id: string;
  }[];
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface ApiRequestOptions {
  method?: string;
  body?: unknown;
}

export async function apiFetch<T>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { accept: "application/json" };
  const key = getStoredApiKey();
  if (key) headers.authorization = `Bearer ${key}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";

  const startedAt = performance.now();
  const log = (status: number, response: unknown) =>
    recordApiCall({
      at: Date.now(),
      method,
      path,
      status,
      ms: Math.round(performance.now() - startedAt),
      requestBody: options.body,
      response,
    });

  let response: Response;
  try {
    response = await fetch(`${BASE_URL}${path}`, {
      method,
      headers,
      body:
        options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    log(0, { error: "network_error" });
    throw new ApiError(
      0,
      "network_error",
      "Could not reach the backend. Is the server running?",
    );
  }

  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  log(response.status, parsed ?? text);

  if (!response.ok) {
    const errObj =
      parsed !== null && typeof parsed === "object" && "error" in parsed
        ? (parsed as { error: { code?: string; message?: string } }).error
        : undefined;
    throw new ApiError(
      response.status,
      errObj?.code ?? "request_failed",
      errObj?.message ?? `Request failed (${response.status})`,
    );
  }

  return parsed as T;
}

/* ------------------------------- Types ------------------------------- */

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

export interface StatsResponse {
  status: string;
  stats: DashboardStats;
}

export interface ProviderEventSummary {
  id: string;
  provider?: string | null;
  provider_event_id: string;
  provider_call_id: string | null;
  event_type: string;
  status: string;
  provider_sequence: string | null;
  attempt_count: number;
  failure_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  occurred_at: string;
  created_at: string;
  processed_at: string | null;
  locked_until: string | null;
}

export interface EventsResponse {
  status: string;
  total: number;
  limit: number;
  offset: number;
  events: ProviderEventSummary[];
}

export interface EventDelivery {
  id: string;
  endpoint_id: string;
  status: string;
  attempt_number: number;
  response_status: number | null;
  error: string | null;
  next_retry_at: string | null;
  attempted_at: string;
}

export interface EventDetailResponse {
  status: string;
  event: ProviderEventSummary & {
    signature_timestamp: string | null;
    payload: Record<string, unknown>;
  };
  call: {
    id: string;
    provider_call_id: string;
    direction: string;
    status: string;
    from_number: string;
    to_number: string;
    started_at: string | null;
    ended_at: string | null;
    duration_seconds: number | null;
    provider_sequence: string;
    revision: number;
  } | null;
  usage: {
    id: string;
    period: string;
    base_duration_seconds: number;
    duration_seconds: number;
    billable_units: number;
    correction_count: number;
    last_source_sequence: string;
    updated_at: string;
  } | null;
  deliveries: EventDelivery[];
}

export interface DeliverySummary {
  id: string;
  endpoint_id: string;
  call_id: string | null;
  source_event_id: string | null;
  event_type: string;
  status: string;
  attempt_number: number;
  response_status: number | null;
  error: string | null;
  signature_short: string | null;
  signed: boolean;
  next_retry_at: string | null;
  attempted_at: string | null;
}

export interface DeliveriesResponse {
  status: string;
  total: number;
  limit: number;
  offset: number;
  deliveries: DeliverySummary[];
}

export interface DlqEvent {
  event_id: string;
  provider_event_id: string;
  provider_call_id: string | null;
  failure_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  created_at: string | null;
}

export interface DlqResponse {
  status: string;
  count: number;
  events: DlqEvent[];
}

export interface WebhookEndpointPublic {
  id: string;
  workspaceId: string;
  url: string;
  description: string | null;
  enabled: boolean;
  secretLast4: string;
}

export interface EndpointsResponse {
  status: string;
  count: number;
  endpoints: WebhookEndpointPublic[];
}

export interface TestEventResponse {
  status: string;
  outcome?: string;
  event_id: string;
  duplicate: boolean;
  provider_event_id: string;
}

/* ------------------------------ Endpoints ------------------------------ */

export interface CallSummary {
  id: string;
  provider_call_id: string;
  direction: string;
  status: string;
  from_number: string;
  to_number: string;
  started_at: string | null;
  ended_at: string | null;
  duration_seconds: number | null;
  revision: number;
  billable_units: number | null;
  usage_duration_seconds: number | null;
  correction_count: number | null;
  updated_at: string;
}

export interface CallsResponse {
  status: "ok";
  total: number;
  limit: number;
  offset: number;
  calls: CallSummary[];
}

export interface UsageMonth {
  period: string;
  calls: number;
  duration_seconds: number;
  billable_units: number;
  corrections: number;
}

export interface UsageCorrection {
  id: string;
  provider_call_id: string;
  old_duration_seconds: number;
  new_duration_seconds: number;
  delta_seconds: number;
  reason: string;
  created_at: string;
}

export interface UsageResponse {
  status: "ok";
  months: UsageMonth[];
  corrections: UsageCorrection[];
}

export interface ScenarioStep {
  step: number;
  kind: "new" | "duplicate" | "late_update" | "stale";
  call_label: string;
  provider_call_id: string;
  provider_event_id: string;
  sequence: string;
  duration_seconds: number;
  outcome: string;
  event_id: string;
}

export interface ScenarioResponse {
  status: string;
  run_id: string;
  steps: ScenarioStep[];
}

export interface WorkspaceApiKey {
  id: string;
  name: string;
  key_prefix: string;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
  active: boolean;
}

export interface WorkspaceResponse {
  status: "ok";
  workspace: {
    id: string;
    name: string;
    slug: string;
    created_at: string;
    api_keys: WorkspaceApiKey[];
  };
}

export interface ProviderAccount {
  id: string;
  provider: string;
  external_account_id: string;
  enabled: boolean;
  signing_secret_last4: string;
  rotation_in_progress: boolean;
  previous_secret_expires_at: string | null;
  event_count: number;
  last_event_at: string | null;
  ingest_path: string;
}

export interface ProviderAccountsResponse {
  status: "ok";
  provider_accounts: ProviderAccount[];
}

export interface SystemHealth {
  apiUp: boolean;
  databaseUp: boolean;
  uptimeSeconds: number | null;
  version: string | null;
}

/** Unauthenticated liveness/readiness probes (GET /health, GET /ready). */
export async function fetchSystemHealth(): Promise<SystemHealth> {
  const out: SystemHealth = {
    apiUp: false,
    databaseUp: false,
    uptimeSeconds: null,
    version: null,
  };
  try {
    const h = await fetch(`${BASE_URL}/health`);
    if (h.ok) {
      const j = (await h.json()) as { uptime_seconds?: number; version?: string };
      out.apiUp = true;
      out.uptimeSeconds = j.uptime_seconds ?? null;
      out.version = j.version ?? null;
    }
    const r = await fetch(`${BASE_URL}/ready`);
    out.databaseUp = r.ok;
  } catch {
    /* leave defaults: API unreachable */
  }
  return out;
}

export const api = {
  stats: () => apiFetch<StatsResponse>("/v1/dashboard/stats"),
  events: (params: {
    status?: string;
    q?: string;
    eventType?: string;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.q) qs.set("q", params.q);
    if (params.eventType) qs.set("event_type", params.eventType);
    qs.set("limit", String(params.limit ?? 25));
    qs.set("offset", String(params.offset ?? 0));
    return apiFetch<EventsResponse>(`/v1/events?${qs.toString()}`);
  },
  calls: (params: { limit?: number; offset?: number }) =>
    apiFetch<CallsResponse>(
      `/v1/calls?limit=${params.limit ?? 25}&offset=${params.offset ?? 0}`,
    ),
  failEvent: (eventId: string, errorMessage: string) =>
    apiFetch<{ status: string }>(
      `/v1/events/${encodeURIComponent(eventId)}/fail`,
      { method: "POST", body: { error_message: errorMessage } },
    ),
  workspace: () => apiFetch<WorkspaceResponse>("/v1/workspace"),
  providerAccounts: () =>
    apiFetch<ProviderAccountsResponse>("/v1/provider-accounts"),
  usage: () => apiFetch<UsageResponse>("/v1/usage"),
  eventDetail: (eventId: string) =>
    apiFetch<EventDetailResponse>(`/v1/events/${encodeURIComponent(eventId)}`),
  deliveries: (params: {
    status?: string;
    /** One row per delivery (its newest attempt) instead of every attempt. */
    latest?: boolean;
    limit?: number;
    offset?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.latest) qs.set("latest", "true");
    qs.set("limit", String(params.limit ?? 25));
    qs.set("offset", String(params.offset ?? 0));
    return apiFetch<DeliveriesResponse>(
      `/v1/customer-webhooks/deliveries?${qs.toString()}`,
    );
  },
  dlq: () => apiFetch<DlqResponse>("/v1/dlq?max_failures=5"),
  replayEvent: (eventId: string) =>
    apiFetch(`/v1/dlq/${encodeURIComponent(eventId)}/replay`, {
      method: "POST",
      body: {},
    }),
  scheduleRetry: (eventId: string) =>
    apiFetch(`/v1/events/${encodeURIComponent(eventId)}/retry`, {
      method: "POST",
      body: {},
    }),
  endpoints: () =>
    apiFetch<EndpointsResponse>("/v1/customer-webhooks/endpoints"),
  createEndpoint: (body: {
    url: string;
    secret: string;
    description?: string;
    enabled?: boolean;
  }) =>
    apiFetch<{ status: string; endpoint: WebhookEndpointPublic }>(
      "/v1/customer-webhooks/endpoints",
      {
        method: "POST",
        body,
      },
    ),
  updateEndpoint: (
    endpointId: string,
    body: {
      url?: string;
      description?: string;
      enabled?: boolean;
      secret?: string;
    },
  ) =>
    apiFetch<{ status: string; endpoint: WebhookEndpointPublic }>(
      `/v1/customer-webhooks/endpoints/${encodeURIComponent(endpointId)}`,
      { method: "PATCH", body },
    ),
  disableEndpoint: (endpointId: string) =>
    apiFetch(
      `/v1/customer-webhooks/endpoints/${encodeURIComponent(endpointId)}/disable`,
      {
        method: "POST",
        body: {},
      },
    ),
  retryDelivery: (deliveryId: string) =>
    apiFetch(
      `/v1/customer-webhooks/deliveries/${encodeURIComponent(deliveryId)}/retry`,
      {
        method: "POST",
        body: {},
      },
    ),
  replayDelivery: (deliveryId: string) =>
    apiFetch(
      `/v1/customer-webhooks/deliveries/${encodeURIComponent(deliveryId)}/replay`,
      {
        method: "POST",
        body: {},
      },
    ),
  sendDuplicate: (eventId: string) =>
    apiFetch<{ status: string; outcome: string; event_id: string }>(
      "/v1/demo/duplicate",
      { method: "POST", body: { event_id: eventId } },
    ),
  sendExamples: () =>
    apiFetch<ExamplesResponse>("/v1/demo/examples", { method: "POST" }),
  sendScenario: () =>
    apiFetch<ScenarioResponse>("/v1/demo/scenario", { method: "POST" }),
  sendTestEvent: (body: { duration_seconds?: number; status?: string } = {}) =>
    apiFetch<TestEventResponse>("/v1/demo/test-event", {
      method: "POST",
      body,
    }),
};
