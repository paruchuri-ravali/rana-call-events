import { createScopedSql } from "../../src/db/workspace-scope.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { createWebhookService } from "../../src/handlers/webhook-handler.js";
import { createCustomerWebhookService } from "../../src/services/customer-webhook.service.js";
import { createProviderEventWorker } from "../../src/services/provider-event-worker.service.js";
import { decodeEncryptionKey, secretLast4 } from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
import {
  createTestClient,
  encryptTestSecret,
  insertApiKey,
  insertCall,
  insertProviderEvent,
  insertUsageRecord,
  migrateTestDatabase,
  seedTenant,
  TEST_ACCOUNTS,
  TEST_SECRET_ENCRYPTION_KEY,
  TEST_WORKSPACES,
  truncateAll,
} from "../helpers/test-db.js";
import { TEST_SIGNING_SECRET } from "../helpers/webhook.js";

const client = createTestClient(10);
const sql = createScopedSql(client.sql);

function makeConfig(demoEnabled: boolean) {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: "postgres://user:pass@localhost:5432/rana_test",
    API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
    SECRET_ENCRYPTION_KEY: TEST_SECRET_ENCRYPTION_KEY,
    DEMO_TEST_EVENT_ENABLED: demoEnabled ? "true" : "false",
    DASHBOARD_ORIGIN: "http://localhost:5173",
  });
}

const logger = createLogger({
  level: "silent",
  serviceName: "rana-call-events",
  serviceVersion: "test",
});

const repository = createPostgresWebhookRepository(sql);
const encryptionKey = decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY);

function makeApp(demoEnabled: boolean) {
  return createApp({
    config: makeConfig(demoEnabled),
    logger,
    checkDatabase: async () => undefined,
    sql,
    repository,
    customerWebhooks: createCustomerWebhookService({
      sql,
      encryptionKey,
    }),
    webhooks: {
      service: createWebhookService({
        repository,
        encryptionKey,
        signatureToleranceSeconds: 300,
        now: () => new Date(),
      }),
      maxBodyBytes: 262_144,
    },
  });
}

const app = makeApp(true);
const appDemoDisabled = makeApp(false);

const KEY_A = "rk_dev_dashkeya_0123456789abcdef0123456789abcdef01";
const KEY_B = "rk_dev_dashkeyb_0123456789abcdef0123456789abcdef02";
const AUTH_A = { authorization: `Bearer ${KEY_A}` };
const AUTH_B = { authorization: `Bearer ${KEY_B}` };

const CALL_ID = "66666666-6666-4666-8666-666666666666";
const EVENT_1 = "11111111-1111-4111-8111-111111111111";
const EVENT_2 = "22222222-2222-4222-8222-222222222222";
const EVENT_3 = "33333333-3333-4333-8333-333333333333";
const EVENT_B = "44444444-4444-4444-8444-444444444444";
const ENDPOINT_ID = "55555555-5555-4555-8555-555555555555";
const USAGE_ID = "77777777-7777-4777-8777-777777777777";

async function setEventState(
  id: string,
  state: {
    status: string;
    failureCount?: number;
    payloadCallId?: string;
  },
) {
  await sql`
    UPDATE provider_events
    SET status = ${state.status},
        processed_at = CASE WHEN ${state.status} = 'processed' THEN now() ELSE processed_at END,
        failure_count = ${state.failureCount ?? 0},
        payload = ${JSON.stringify({ call: { id: state.payloadCallId ?? "call_seed" } })}::jsonb
    WHERE id = ${id}
  `;
}

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    signingSecret: TEST_SIGNING_SECRET,
    externalAccountId: "acct_acme_demo",
  });
  await seedTenant(sql, TEST_WORKSPACES.b, TEST_ACCOUNTS.b, "globex", {
    signingSecret: TEST_SIGNING_SECRET,
    externalAccountId: "acct_globex_demo",
  });
  await insertApiKey(sql, {
    id: "12121212-1212-4121-8121-121212121212",
    workspaceId: TEST_WORKSPACES.a,
    plaintext: KEY_A,
    pepper: "test-pepper-0123456789abcdef0123456789abcdef",
  });
  await insertApiKey(sql, {
    id: "23232323-2323-4232-8232-232323232323",
    workspaceId: TEST_WORKSPACES.b,
    plaintext: KEY_B,
    pepper: "test-pepper-0123456789abcdef0123456789abcdef",
  });

  for (const [id, pid] of [
    [EVENT_1, "evt_dash_1"],
    [EVENT_2, "evt_dash_2"],
    [EVENT_3, "evt_dash_3"],
  ] as const) {
    await insertProviderEvent(sql, {
      id,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: pid,
    });
  }
  await insertProviderEvent(sql, {
    id: EVENT_B,
    workspaceId: TEST_WORKSPACES.b,
    providerAccountId: TEST_ACCOUNTS.b,
    providerEventId: "evt_dash_b",
  });
});

afterAll(async () => {
  await client.close();
});

describe("dashboard stats", () => {
  it("aggregates event counts, DLQ, duration and deliveries for the workspace", async () => {
    await setEventState(EVENT_1, {
      status: "processed",
      payloadCallId: "call_dash",
    });
    await setEventState(EVENT_2, {
      status: "failed",
      failureCount: 9,
      payloadCallId: "call_dash",
    });
    await setEventState(EVENT_3, { status: "received" });

    await insertCall(sql, {
      id: CALL_ID,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerCallId: "call_dash",
      durationSeconds: 120,
      lastEventId: EVENT_1,
    });
    await insertUsageRecord(sql, {
      id: USAGE_ID,
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      baseDuration: 120,
      lastSequence: 100n,
    });
    await sql`
      INSERT INTO webhook_endpoints (id, workspace_id, url, secret_encrypted, secret_last4, enabled)
      VALUES (${ENDPOINT_ID}, ${TEST_WORKSPACES.a}, 'http://127.0.0.1:9/hook',
        ${encryptTestSecret("whsec_dash_endpoint_0123456789")},
        ${secretLast4("whsec_dash_endpoint_0123456789")}, true)
    `;
    await sql`
      INSERT INTO webhook_deliveries (
        id, workspace_id, endpoint_id, call_id, source_event_id, event_type,
        payload, status, attempt_number, response_status, signature
      ) VALUES (
        gen_random_uuid(), ${TEST_WORKSPACES.a}, ${ENDPOINT_ID}, ${CALL_ID},
        ${EVENT_1}, 'call.completed', '{}'::jsonb, 'delivered', 1, 200,
        ${"a".repeat(64)}
      )
    `;

    const response = await app.request("/v1/dashboard/stats", {
      headers: AUTH_A,
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.stats.events).toEqual({
      total: 3,
      received: 1,
      processing: 0,
      processed: 1,
      failed: 1,
    });
    expect(json.stats.dlq).toBe(1);
    expect(json.stats.totalDurationSeconds).toBe(120);
    expect(json.stats.totalBillableUnits).toBe(2);
    expect(json.stats.deliveries).toEqual({
      delivered: 1,
      failed: 0,
      deadLetter: 0,
    });

    // Workspace B sees only its own single event.
    const bResponse = await app.request("/v1/dashboard/stats", {
      headers: AUTH_B,
    });
    const bJson = (await bResponse.json()) as any;
    expect(bJson.stats.events.total).toBe(1);
    expect(bJson.stats.totalDurationSeconds).toBe(0);
  });

  it("requires authentication", async () => {
    const response = await app.request("/v1/dashboard/stats");
    expect(response.status).toBe(401);
  });
});

describe("event list and detail", () => {
  it("paginates and filters by status, scoped to the workspace", async () => {
    await setEventState(EVENT_1, {
      status: "processed",
      payloadCallId: "call_dash",
    });
    await setEventState(EVENT_2, { status: "failed", failureCount: 3 });

    const page1 = await app.request("/v1/events?limit=2&offset=0", {
      headers: AUTH_A,
    });
    const page1Json = (await page1.json()) as any;
    expect(page1Json.total).toBe(3);
    expect(page1Json.events).toHaveLength(2);

    const page2 = await app.request("/v1/events?limit=2&offset=2", {
      headers: AUTH_A,
    });
    const page2Json = (await page2.json()) as any;
    expect(page2Json.events).toHaveLength(1);

    const failed = await app.request("/v1/events?status=failed", {
      headers: AUTH_A,
    });
    const failedJson = (await failed.json()) as any;
    expect(failedJson.total).toBe(1);
    expect(failedJson.events[0].provider_event_id).toBe("evt_dash_2");
    expect(failedJson.events[0].failure_count).toBe(3);

    const bList = await app.request("/v1/events", { headers: AUTH_B });
    const bJson = (await bList.json()) as any;
    expect(bJson.total).toBe(1);
    expect(bJson.events[0].provider_event_id).toBe("evt_dash_b");
  });

  it("rejects an invalid status filter", async () => {
    const response = await app.request("/v1/events?status=bogus", {
      headers: AUTH_A,
    });
    expect(response.status).toBe(400);
  });

  it("returns detail with call, usage and deliveries; 404 cross-workspace", async () => {
    await setEventState(EVENT_1, {
      status: "processed",
      payloadCallId: "call_dash",
    });
    await insertCall(sql, {
      id: CALL_ID,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerCallId: "call_dash",
      durationSeconds: 120,
      lastEventId: EVENT_1,
    });
    await insertUsageRecord(sql, {
      id: USAGE_ID,
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      baseDuration: 120,
      lastSequence: 100n,
    });
    await sql`
      INSERT INTO webhook_endpoints (id, workspace_id, url, secret_encrypted, secret_last4, enabled)
      VALUES (${ENDPOINT_ID}, ${TEST_WORKSPACES.a}, 'http://127.0.0.1:9/hook',
        ${encryptTestSecret("whsec_dash_endpoint_0123456789")},
        ${secretLast4("whsec_dash_endpoint_0123456789")}, true)
    `;
    await sql`
      INSERT INTO webhook_deliveries (
        id, workspace_id, endpoint_id, call_id, source_event_id, event_type,
        payload, status, attempt_number, response_status
      ) VALUES (
        gen_random_uuid(), ${TEST_WORKSPACES.a}, ${ENDPOINT_ID}, ${CALL_ID},
        ${EVENT_1}, 'call.completed', '{}'::jsonb, 'failed', 1, 500
      )
    `;

    const response = await app.request(`/v1/events/${EVENT_1}`, {
      headers: AUTH_A,
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.event.provider_event_id).toBe("evt_dash_1");
    expect(json.event.provider_call_id).toBe("call_dash");
    expect(json.call.duration_seconds).toBe(120);
    expect(json.usage.duration_seconds).toBe(120);
    expect(json.deliveries).toHaveLength(1);
    expect(json.deliveries[0]).toMatchObject({
      status: "failed",
      attempt_number: 1,
      response_status: 500,
    });

    const cross = await app.request(`/v1/events/${EVENT_1}`, {
      headers: AUTH_B,
    });
    expect(cross.status).toBe(404);
  });
});

describe("deliveries list API", () => {
  it("lists with status filter and truncated signature only", async () => {
    await setEventState(EVENT_1, {
      status: "processed",
      payloadCallId: "call_dash",
    });
    await insertCall(sql, {
      id: CALL_ID,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerCallId: "call_dash",
      lastEventId: EVENT_1,
    });
    await sql`
      INSERT INTO webhook_endpoints (id, workspace_id, url, secret_encrypted, secret_last4, enabled)
      VALUES (${ENDPOINT_ID}, ${TEST_WORKSPACES.a}, 'http://127.0.0.1:9/hook',
        ${encryptTestSecret("whsec_dash_endpoint_0123456789")},
        ${secretLast4("whsec_dash_endpoint_0123456789")}, true)
    `;
    const fullSignature = "abcdef0123456789".repeat(4);
    await sql`
      INSERT INTO webhook_deliveries (
        id, workspace_id, endpoint_id, call_id, source_event_id, event_type,
        payload, status, attempt_number, response_status, signature
      ) VALUES (
        gen_random_uuid(), ${TEST_WORKSPACES.a}, ${ENDPOINT_ID}, ${CALL_ID},
        ${EVENT_1}, 'call.completed', '{}'::jsonb, 'delivered', 1, 200,
        ${fullSignature}
      )
    `;

    const response = await app.request(
      "/v1/customer-webhooks/deliveries?status=delivered",
      { headers: AUTH_A },
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain(fullSignature);
    const json = JSON.parse(text) as any;
    expect(json.total).toBe(1);
    expect(json.deliveries[0]).toMatchObject({
      status: "delivered",
      signed: true,
      signature_short: "abcdef01…",
    });

    const failedOnly = await app.request(
      "/v1/customer-webhooks/deliveries?status=failed",
      { headers: AUTH_A },
    );
    expect(((await failedOnly.json()) as any).total).toBe(0);

    const bList = await app.request("/v1/customer-webhooks/deliveries", {
      headers: AUTH_B,
    });
    expect(((await bList.json()) as any).total).toBe(0);
  });
});

describe("DLQ extended fields", () => {
  it("includes provider_call_id and created_at", async () => {
    await setEventState(EVENT_2, {
      status: "failed",
      failureCount: 9,
      payloadCallId: "call_dlq_dash",
    });

    const response = await app.request("/v1/dlq?max_failures=5", {
      headers: AUTH_A,
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.events).toHaveLength(1);
    expect(json.events[0]).toMatchObject({
      provider_event_id: "evt_dash_2",
      provider_call_id: "call_dlq_dash",
      failure_count: 9,
    });
    expect(json.events[0].created_at).not.toBeNull();
  });
});

describe("demo test event", () => {
  it("sends a real signed event that the worker then processes", async () => {
    const response = await app.request("/v1/demo/test-event", {
      method: "POST",
      headers: { ...AUTH_A, "content-type": "application/json" },
      body: JSON.stringify({ duration_seconds: 42 }),
    });
    expect(response.status).toBe(202);
    const json = (await response.json()) as any;
    expect(json.status).toBe("accepted");
    expect(json.event_id).toBeTruthy();
    expect(json.provider_event_id).toMatch(/^evt_demo_/);

    const text = JSON.stringify(json);
    expect(text).not.toContain(TEST_SIGNING_SECRET);

    const worker = createProviderEventWorker(sql, repository, { logger });
    const run = await worker.runOnce();
    expect(run.processed).toBeGreaterThanOrEqual(1);

    const detail = await app.request(`/v1/events/${json.event_id}`, {
      headers: AUTH_A,
    });
    const detailJson = (await detail.json()) as any;
    expect(detailJson.event.status).toBe("processed");
    expect(detailJson.call.duration_seconds).toBe(42);
  });

  it("is disabled (404) when the demo flag is off", async () => {
    const response = await appDemoDisabled.request("/v1/demo/test-event", {
      method: "POST",
      headers: { ...AUTH_A, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(404);
  });

  it("requires authentication", async () => {
    const response = await app.request("/v1/demo/test-event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(401);
  });
});

describe("CORS", () => {
  it("answers preflight for the configured dashboard origin", async () => {
    const response = await app.request("/v1/dashboard/stats", {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:5173",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    expect(response.headers.get("access-control-allow-origin")).toBe(
      "http://localhost:5173",
    );
  });
});

describe("calls and usage", () => {
  const CALL_A = "c1111111-1111-4111-8111-111111111111";
  const CALL_B = "c2222222-2222-4222-8222-222222222222";

  beforeEach(async () => {
    await insertCall(sql, {
      id: CALL_A,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerCallId: "call_a",
      durationSeconds: 90,
    });
    await insertUsageRecord(sql, {
      id: "e1111111-1111-4111-8111-111111111111",
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_A,
      baseDuration: 90,
      lastSequence: 10n,
    });
    await insertCall(sql, {
      id: CALL_B,
      workspaceId: TEST_WORKSPACES.b,
      providerAccountId: TEST_ACCOUNTS.b,
      providerCallId: "call_b",
    });
  });

  it("lists only the caller's calls with their usage", async () => {
    const app = makeApp(false);
    const res = await app.request("/v1/calls", { headers: AUTH_A });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.total).toBe(1);
    expect(body.calls[0]).toMatchObject({
      provider_call_id: "call_a",
      duration_seconds: 90,
      billable_units: 2,
    });
  });

  it("summarises usage per month, scoped to the workspace", async () => {
    const app = makeApp(false);
    const a = (await (await app.request("/v1/usage", { headers: AUTH_A })).json()) as any;
    expect(a.months).toEqual([
      {
        period: "2026-12-01",
        calls: 1,
        duration_seconds: 90,
        billable_units: 2,
        corrections: 0,
      },
    ]);
    const b = (await (await app.request("/v1/usage", { headers: AUTH_B })).json()) as any;
    expect(b.months).toEqual([]);
  });

  it("requires authentication", async () => {
    const app = makeApp(false);
    expect((await app.request("/v1/calls")).status).toBe(401);
    expect((await app.request("/v1/usage")).status).toBe(401);
  });
});

describe("demo scenario", () => {
  it("sends 10 calls + duplicates + late/stale updates and handles each correctly", async () => {
    const res = await app.request("/v1/demo/scenario", {
      method: "POST",
      headers: AUTH_A,
    });
    expect(res.status).toBe(202);
    const json = (await res.json()) as any;
    expect(json.steps).toHaveLength(15);

    const byKind = (k: string) => json.steps.filter((x: any) => x.kind === k);
    expect(byKind("new").every((x: any) => x.outcome === "accepted")).toBe(true);
    expect(byKind("duplicate")).toHaveLength(3);
    expect(byKind("duplicate").every((x: any) => x.outcome === "duplicate")).toBe(true);

    const worker = createProviderEventWorker(sql, repository, { logger });
    for (let i = 0; i < 5; i++) await worker.runOnce();

    const calls = (await (await app.request("/v1/calls?limit=50", { headers: AUTH_A })).json()) as any;
    // Duplicates and the stale event never create extra calls.
    expect(calls.total).toBe(10);
    const call2 = calls.calls.find((c: any) => c.provider_call_id.endsWith("_02"));
    // The late update (higher sequence) wins; the stale one (lower) does not.
    expect(call2.duration_seconds).toBe(200);
    expect(call2.revision).toBe(2);
  });
});

describe("demo examples", () => {
  it("creates one example of every state through the real pipeline", async () => {
    const res = await app.request("/v1/demo/examples", { method: "POST", headers: AUTH_A });
    expect(res.status).toBe(202);
    const json = (await res.json()) as any;
    expect(json.examples.map((e: any) => e.key)).toEqual([
      "success_inbound",
      "success_outbound",
      "webhook_retried",
      "webhook_dead_letter",
      "processing_retry_waiting",
      "event_dead_letter",
      "event_replayed",
    ]);

    const worker = createProviderEventWorker(sql, repository, { logger });
    const eventOf = async (key: string) => {
      const id = json.examples.find((e: any) => e.key === key).event_id;
      return ((await (await app.request(`/v1/events/${id}`, { headers: AUTH_A })).json()) as any).event;
    };

    // The failure steps run in the background once the worker has processed each event.
    const deadline = Date.now() + 15_000;
    let retrying: any, dead: any, replayed: any;
    while (Date.now() < deadline) {
      await worker.runOnce();
      retrying = await eventOf("processing_retry_waiting");
      dead = await eventOf("event_dead_letter");
      replayed = await eventOf("event_replayed");
      if (retrying.failure_count === 1 && dead.failure_count >= 5 && replayed.attempt_count >= 2) break;
      await new Promise((r) => setTimeout(r, 400));
    }
    await worker.runOnce();

    // Failed once, with a retry scheduled.
    expect(retrying.status).toBe("failed");
    expect(retrying.failure_count).toBe(1);
    expect(retrying.next_retry_at).not.toBeNull();
    // In the dead-letter queue.
    expect(dead.status).toBe("failed");
    expect(dead.failure_count).toBeGreaterThanOrEqual(5);
    const dlq = (await (await app.request("/v1/dlq", { headers: AUTH_A })).json()) as any;
    expect(dlq.events.map((e: any) => e.event_id)).toContain(dead.id);
    // Replayed through the real replay path and processed again.
    expect((await eventOf("event_replayed")).status).toBe("processed");
    expect((await eventOf("event_replayed")).attempt_count).toBeGreaterThanOrEqual(2);
    // Successes are processed.
    expect((await eventOf("success_inbound")).status).toBe("processed");
  });
});

describe("workspace, provider accounts and event search", () => {
  it("returns the caller's workspace and API keys without any key hash or secret", async () => {
    const res = await app.request("/v1/workspace", { headers: AUTH_A });
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.workspace.id).toBe(TEST_WORKSPACES.a);
    expect(body.workspace.api_keys[0].key_prefix).toBe("rk_dev_dashkeya");
    expect(text).not.toContain(KEY_A);
    expect(text).not.toMatch(/key_hash|[0-9a-f]{64}/);
  });

  it("lists only own provider accounts and never returns the signing secret", async () => {
    const res = await app.request("/v1/provider-accounts", { headers: AUTH_A });
    const text = await res.text();
    const body = JSON.parse(text);
    expect(body.provider_accounts).toHaveLength(1);
    expect(body.provider_accounts[0]).toMatchObject({
      provider: "demo",
      signing_secret_last4: secretLast4(TEST_SIGNING_SECRET),
    });
    expect(text).not.toContain(TEST_SIGNING_SECRET);
    expect(text).not.toMatch(/encrypted/);
    const other = await app.request("/v1/provider-accounts", { headers: AUTH_B });
    const otherBody = (await other.json()) as any;
    expect(otherBody.provider_accounts.every((a: any) => a.id !== body.provider_accounts[0].id)).toBe(true);
  });

  it("requires authentication", async () => {
    expect((await app.request("/v1/workspace")).status).toBe(401);
    expect((await app.request("/v1/provider-accounts")).status).toBe(401);
  });

  it("searches events by id and filters by type, with provider populated", async () => {
    await app.request("/v1/demo/test-event", {
      method: "POST",
      headers: { ...AUTH_A, "content-type": "application/json" },
      body: "{}",
    });
    const all = (await (await app.request("/v1/events", { headers: AUTH_A })).json()) as any;
    expect(all.events[0].provider).toBe("demo");
    const needle = all.events[0].provider_event_id.slice(-8);
    const hit = (await (await app.request(`/v1/events?q=${needle}`, { headers: AUTH_A })).json()) as any;
    expect(hit.total).toBe(1);
    const miss = (await (await app.request("/v1/events?q=zzz_nope", { headers: AUTH_A })).json()) as any;
    expect(miss.total).toBe(0);
    const typed = (await (await app.request("/v1/events?event_type=call.completed", { headers: AUTH_A })).json()) as any;
    expect(typed.total).toBeGreaterThanOrEqual(1);
    const wildcard = (await (await app.request("/v1/events?q=%25", { headers: AUTH_A })).json()) as any;
    expect(wildcard.total).toBe(0);
  });
});

describe("demo duplicate", () => {
  it("re-sends a stored event and the backend reports it as a duplicate", async () => {
    const first = (await (await app.request("/v1/demo/test-event", {
      method: "POST",
      headers: { ...AUTH_A, "content-type": "application/json" },
      body: "{}",
    })).json()) as any;
    const res = await app.request("/v1/demo/duplicate", {
      method: "POST",
      headers: { ...AUTH_A, "content-type": "application/json" },
      body: JSON.stringify({ event_id: first.event_id }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.status).toBe("duplicate");
    expect(json.event_id).toBe(first.event_id);
  });

  it("cannot duplicate another workspace's event", async () => {
    const first = (await (await app.request("/v1/demo/test-event", {
      method: "POST",
      headers: { ...AUTH_A, "content-type": "application/json" },
      body: "{}",
    })).json()) as any;
    const res = await app.request("/v1/demo/duplicate", {
      method: "POST",
      headers: { ...AUTH_B, "content-type": "application/json" },
      body: JSON.stringify({ event_id: first.event_id }),
    });
    expect(res.status).toBe(404);
  });
});
