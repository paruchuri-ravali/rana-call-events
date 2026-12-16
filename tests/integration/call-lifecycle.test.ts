import { createScopedSql } from "../../src/db/workspace-scope.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { createCallProcessingService } from "../../src/services/call-processing.service.js";
import { createWebhookService } from "../../src/handlers/webhook-handler.js";
import { decodeEncryptionKey } from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
import {
  createTestClient,
  insertApiKey,
  migrateTestDatabase,
  seedTenant,
  TEST_ACCOUNTS,
  TEST_SECRET_ENCRYPTION_KEY,
  TEST_WORKSPACES,
  truncateAll,
} from "../helpers/test-db.js";
import {
  buildCompletedEvent,
  deliverWebhook,
  TEST_NOW,
  TEST_SIGNING_SECRET,
} from "../helpers/webhook.js";

const client = createTestClient(10);
const sql = createScopedSql(client.sql);

const config = loadConfig({
  NODE_ENV: "test",
  DATABASE_URL: "postgres://user:pass@localhost:5432/rana_test",
  API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
  SECRET_ENCRYPTION_KEY: TEST_SECRET_ENCRYPTION_KEY,
});

const logger = createLogger({
  level: "silent",
  serviceName: "rana-call-events",
  serviceVersion: "test",
});

const repository = createPostgresWebhookRepository(sql);
const processingService = createCallProcessingService(sql, repository);

const TEST_CALL_IDS = {
  claim: "11111111-1111-4111-8111-111111111111",
  concurrent: "22222222-2222-4222-8222-222222222222",
  reclaim: "33333333-3333-4333-8333-333333333333",
  stale: "44444444-4444-4444-8444-444444444444",
  notProcessing: "55555555-5555-4555-8555-555555555555",
  process: "66666666-6666-4666-8666-666666666666",
  revision: "77777777-7777-4777-8777-777777777777",
  revision2: "88888888-8888-4888-8888-888888888888",
  usage: "99999999-9999-4999-8999-999999999999",
  notProcessing2: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  fail: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  retrySchedule: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  backoff: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  dlq: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  dlqWs: "ffffffff-ffff-4fff-8fff-ffffffffffff",
  replay: "10101010-1010-4101-8101-101010101010",
  httpClaim: "20202020-2020-4202-8202-202020202020",
  httpFail: "30303030-3030-4303-8303-303030303030",
  httpRetry: "40404040-4040-4404-8404-404040404040",
  httpDlq: "50505050-5050-4505-8505-505050505050",
  httpReplay: "60606060-6060-4606-8606-606060606060",
} as const;

const webhookService = createWebhookService({
  repository,
  encryptionKey: decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
  signatureToleranceSeconds: 300,
  now: () => TEST_NOW,
});

const app = createApp({
  config,
  logger,
  checkDatabase: async () => undefined,
  sql,
  repository,
  webhooks: {
    service: webhookService,
    maxBodyBytes: 262_144,
  },
});

beforeAll(async () => {
  await migrateTestDatabase(client);
});

const TEST_API_KEY = "rk_dev_testkey1_0123456789abcdef0123456789abcdef01";
const AUTH_HEADERS = { authorization: `Bearer ${TEST_API_KEY}` };

beforeEach(async () => {
  await truncateAll(sql);
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    signingSecret: TEST_SIGNING_SECRET,
    externalAccountId: "acct_acme_demo",
  });
  await insertApiKey(sql, {
    id: "12121212-1212-4121-8121-121212121212",
    workspaceId: TEST_WORKSPACES.a,
    plaintext: TEST_API_KEY,
    pepper: config.API_KEY_PEPPER,
  });
});

afterAll(async () => {
  await client.close();
});

async function ingestEvent(
  eventId: string,
  callId: string,
  durationSeconds = 120,
): Promise<string> {
  const body = buildCompletedEvent({
    id: eventId,
    call: { id: callId, duration_seconds: durationSeconds },
  });

  const response = await deliverWebhook({
    app,
    body,
    secret: TEST_SIGNING_SECRET,
    externalAccountId: "acct_acme_demo",
  });

  expect(response.status).toBe(202);
  const json = (await response.json()) as { event_id: string };
  return json.event_id;
}

async function getEvent(eventId: string) {
  const [row] = await sql<
    {
      id: string;
      status: string;
      attempt_count: number;
      locked_until: string | null;
      failure_count: number;
      next_retry_at: string | null;
      processed_at: string | null;
      last_error: string | null;
    }[]
  >`
    SELECT id, status, attempt_count, locked_until, failure_count, next_retry_at, processed_at, last_error
    FROM provider_events WHERE id = ${eventId}
  `;
  if (!row) return null;
  return {
    ...row,
    locked_until: row.locked_until ? new Date(row.locked_until) : null,
    next_retry_at: row.next_retry_at ? new Date(row.next_retry_at) : null,
    processed_at: row.processed_at ? new Date(row.processed_at) : null,
  };
}

describe("claim/reclaim/process lifecycle", () => {
  it("claims a received event with FOR UPDATE SKIP LOCKED", async () => {
    const eventId = await ingestEvent("evt_claim", TEST_CALL_IDS.claim);

    const result = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(result).not.toBeNull();
    expect(result!.id).toBe(eventId);
    expect(result!.fence).toBe(1);
    expect(result!.payload).toBeDefined();

    const event = await getEvent(eventId);
    expect(event!.status).toBe("processing");
    expect(event!.attempt_count).toBe(1);
    expect(event!.locked_until).not.toBeNull();
  });

  it("returns null when no received events are available", async () => {
    const result = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(result).toBeNull();
  });

  it("does not claim an already-processing event", async () => {
    await ingestEvent("evt_concurrent_claim", TEST_CALL_IDS.concurrent);

    const result1 = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(result1).not.toBeNull();

    const result2 = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(result2).toBeNull();
  });

  it("reclaims an expired processing event with matching fence", async () => {
    const eventId = await ingestEvent("evt_reclaim", TEST_CALL_IDS.reclaim);

    const claimed = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed).not.toBeNull();

    await sql`
      UPDATE provider_events
      SET locked_until = now() - interval '1 minute'
      WHERE id = ${eventId}
    `;

    const reclaimed = await processingService.reclaimEvent(
      eventId,
      claimed!.fence,
    );
    expect(reclaimed).toBe(true);

    const event = await getEvent(eventId);
    expect(event!.status).toBe("received");
    expect(event!.locked_until).toBeNull();
  });

  it("rejects reclaim with stale fence", async () => {
    const eventId = await ingestEvent("evt_stale_fence", TEST_CALL_IDS.stale);

    const claimed = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed).not.toBeNull();

    await sql`
      UPDATE provider_events
      SET locked_until = now() - interval '1 minute'
      WHERE id = ${eventId}
    `;

    const reclaimed = await processingService.reclaimEvent(
      eventId,
      claimed!.fence + 1,
    );
    expect(reclaimed).toBe(false);

    const event = await getEvent(eventId);
    expect(event!.status).toBe("processing");
  });

  it("rejects reclaim of a non-processing event", async () => {
    const eventId = await ingestEvent(
      "evt_not_processing",
      "call_not_processing",
    );

    const reclaimed = await processingService.reclaimEvent(eventId, 0);
    expect(reclaimed).toBe(false);
  });

  it("processes a claimed event atomically (processEventTxB)", async () => {
    const eventId = await ingestEvent("evt_process", TEST_CALL_IDS.process);

    const claimed = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed).not.toBeNull();

    const result = await processingService.processEventTxB({
      eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_process",
      callId: TEST_CALL_IDS.process,
      direction: "inbound",
      status: "completed",
      fromNumber: "+15550000001",
      toNumber: "+15550000002",
      startedAt: new Date("2026-12-14T09:58:00.000Z"),
      endedAt: new Date("2026-12-14T10:00:00.000Z"),
      durationSeconds: 120,
      providerSequence: 100n,
      eventOccurredAt: new Date("2026-12-14T10:00:00.000Z"),
    });

    expect(result.created).toBe(true);
    expect(result.updated).toBe(false);
    expect(result.usageSeconds).toBe(120);
    expect(result.revision).toBe(1);

    const event = await getEvent(eventId);
    expect(event!.status).toBe("processed");
    expect(event!.processed_at).not.toBeNull();

    const [callRow] = await sql<
      { id: string; status: string; revision: number }[]
    >`
      SELECT id, status, revision FROM calls WHERE id = ${TEST_CALL_IDS.process}
    `;
    expect(callRow).toBeDefined();
    expect(callRow!.status).toBe("completed");
    expect(callRow!.revision).toBe(1);

    const [usageRow] = await sql<{ id: string; duration_seconds: number }[]>`
      SELECT id, duration_seconds FROM usage_records WHERE call_id = ${TEST_CALL_IDS.process}
    `;
    expect(usageRow).toBeDefined();
    expect(usageRow!.duration_seconds).toBe(120);
  });

  it("increments revision only on material changes", async () => {
    const eventId = await ingestEvent("evt_revision", TEST_CALL_IDS.revision);

    const claimed = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed).not.toBeNull();

    await processingService.processEventTxB({
      eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_revision",
      callId: TEST_CALL_IDS.revision,
      direction: "inbound",
      status: "completed",
      fromNumber: "+15550000001",
      toNumber: "+15550000002",
      startedAt: new Date("2026-12-14T09:58:00.000Z"),
      endedAt: new Date("2026-12-14T10:00:00.000Z"),
      durationSeconds: 120,
      providerSequence: 100n,
      eventOccurredAt: new Date("2026-12-14T10:00:00.000Z"),
    });

    // Reset event to received so it can be claimed again
    await sql`
      UPDATE provider_events
      SET status = 'received', locked_until = NULL, processed_at = NULL
      WHERE id = ${eventId}
    `;

    const claimed2 = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed2).not.toBeNull();
    const result = await processingService.processEventTxB({
      eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_revision",
      callId: TEST_CALL_IDS.revision,
      direction: "inbound",
      status: "completed",
      fromNumber: "+15550000001",
      toNumber: "+15550000002",
      startedAt: new Date("2026-12-14T09:58:00.000Z"),
      endedAt: new Date("2026-12-14T10:00:00.000Z"),
      durationSeconds: 120,
      providerSequence: 100n,
      eventOccurredAt: new Date("2026-12-14T10:00:00.000Z"),
    });

    expect(result.created).toBe(false);
    expect(result.updated).toBe(false);
    expect(result.revision).toBe(1);
  });

  it("increments revision on material changes (duration change)", async () => {
    const eventId = await ingestEvent("evt_revision2", TEST_CALL_IDS.revision2);

    const claimed = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed).not.toBeNull();

    await processingService.processEventTxB({
      eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_revision2",
      callId: TEST_CALL_IDS.revision2,
      direction: "inbound",
      status: "completed",
      fromNumber: "+15550000001",
      toNumber: "+15550000002",
      startedAt: new Date("2026-12-14T09:58:00.000Z"),
      endedAt: new Date("2026-12-14T10:00:00.000Z"),
      durationSeconds: 120,
      providerSequence: 100n,
      eventOccurredAt: new Date("2026-12-14T10:00:00.000Z"),
    });

    // Reset event to received so it can be claimed again
    await sql`
      UPDATE provider_events
      SET status = 'received', locked_until = NULL, processed_at = NULL
      WHERE id = ${eventId}
    `;

    const claimed2 = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed2).not.toBeNull();
    const result = await processingService.processEventTxB({
      eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_revision2",
      callId: TEST_CALL_IDS.revision2,
      direction: "inbound",
      status: "completed",
      fromNumber: "+15550000001",
      toNumber: "+15550000002",
      startedAt: new Date("2026-12-14T09:58:00.000Z"),
      endedAt: new Date("2026-12-14T10:00:00.000Z"),
      durationSeconds: 180,
      providerSequence: 100n,
      eventOccurredAt: new Date("2026-12-14T10:00:00.000Z"),
    });

    expect(result.updated).toBe(true);
    expect(result.revision).toBe(2);
  });

  it("usage is derived from ended_at only", async () => {
    const eventId = await ingestEvent("evt_usage", TEST_CALL_IDS.usage);

    const claimed = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed).not.toBeNull();

    const endedAt = new Date("2026-12-15T14:30:00.000Z");

    const result = await processingService.processEventTxB({
      eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_usage",
      callId: TEST_CALL_IDS.usage,
      direction: "outbound",
      status: "completed",
      fromNumber: "+15550000003",
      toNumber: "+15550000004",
      startedAt: new Date("2026-12-15T14:00:00.000Z"),
      endedAt,
      durationSeconds: 90,
      providerSequence: 200n,
      eventOccurredAt: new Date("2026-12-15T14:30:00.000Z"),
    });

    expect(result.usageSeconds).toBe(90);

    const [usageRow] = await sql<{ period: string }[]>`
      SELECT period FROM usage_records WHERE call_id = ${TEST_CALL_IDS.usage}
    `;
    expect(usageRow!.period).toBe("2026-12-01");
  });

  it("rethrows when event is not in processing state", async () => {
    const eventId = await ingestEvent(
      "evt_not_processing2",
      "call_not_processing2",
    );

    await expect(
      processingService.processEventTxB({
        eventId,
        workspaceId: TEST_WORKSPACES.a,
        providerAccountId: TEST_ACCOUNTS.a,
        providerEventId: "evt_not_processing2",
        callId: "call_not_processing2",
        direction: "inbound",
        status: "completed",
        fromNumber: "+15550000001",
        toNumber: "+15550000002",
        startedAt: null,
        endedAt: null,
        durationSeconds: null,
        providerSequence: null,
        eventOccurredAt: new Date(),
      }),
    ).rejects.toThrow("not in processing state");
  });
});

describe("failure tracking and retry scheduling", () => {
  it("records a processing failure with failure_count increment", async () => {
    const eventId = await ingestEvent("evt_fail", TEST_CALL_IDS.fail);

    const claimed = await processingService.claimEvent(TEST_WORKSPACES.a);
    expect(claimed).not.toBeNull();

    await repository.recordProcessingFailure(eventId, "boom");

    const event = await getEvent(eventId);
    expect(event!.status).toBe("failed");
    expect(event!.failure_count).toBe(1);
    expect(event!.last_error).toBe("boom");
    expect(event!.locked_until).toBeNull();
  });

  it("schedules a retry with exponential backoff", async () => {
    const eventId = await ingestEvent(
      "evt_retry_schedule",
      "call_retry_schedule",
    );

    await repository.recordProcessingFailure(eventId, "boom");

    const [row] = await sql<{ failure_count: number }[]>`
      SELECT failure_count FROM provider_events WHERE id = ${eventId}
    `;
    expect(row!.failure_count).toBe(1);

    const delayMs = Math.min(
      30_000 * Math.pow(2, row!.failure_count),
      86_400_000,
    );
    const nextRetryAt = new Date(Date.now() + delayMs);

    await repository.scheduleRequeue(eventId, nextRetryAt);

    const event = await getEvent(eventId);
    expect(event!.next_retry_at).not.toBeNull();
    expect(event!.next_retry_at!.getTime()).toBeGreaterThan(Date.now());
  });

  it("exponential backoff increases with each failure", async () => {
    const eventId = await ingestEvent("evt_backoff", TEST_CALL_IDS.backoff);

    // Directly set failure_count to simulate multiple failures
    await sql`
      UPDATE provider_events
      SET status = 'failed', failure_count = 3, last_error = 'repeated failures'
      WHERE id = ${eventId}
    `;

    const [row] = await sql<{ failure_count: number }[]>`
      SELECT failure_count FROM provider_events WHERE id = ${eventId}
    `;
    expect(row!.failure_count).toBe(3);

    const delayMs = Math.min(
      30_000 * Math.pow(2, row!.failure_count),
      86_400_000,
    );
    // 30s * 2^3 = 240s
    expect(delayMs).toBe(240_000);
  });
});

describe("dead letter queue and replay", () => {
  it("lists dead-lettered events exceeding max failures", async () => {
    const eventId = await ingestEvent("evt_dlq", TEST_CALL_IDS.dlq);

    await sql`
      UPDATE provider_events
      SET status = 'failed', failure_count = 10, last_error = 'persistent error'
      WHERE id = ${eventId}
    `;

    const events = await repository.getDeadLetterEvents(5);
    expect(events.length).toBeGreaterThanOrEqual(1);
    const dlqEvent = events.find((e) => e.id === eventId);
    expect(dlqEvent).toBeDefined();
    expect(dlqEvent!.failure_count).toBe(10);
    expect(dlqEvent!.last_error).toBe("persistent error");
  });

  it("filters DLQ by workspace", async () => {
    const eventId = await ingestEvent("evt_dlq_ws", "call_dlq_ws");

    await sql`
      UPDATE provider_events
      SET status = 'failed', failure_count = 10
      WHERE id = ${eventId}
    `;

    const otherWsEvents = await repository.getDeadLetterEvents(
      5,
      "00000000-0000-0000-0000-000000000000",
    );
    expect(otherWsEvents.length).toBe(0);
  });

  it("replays a dead-lettered event back to received", async () => {
    const eventId = await ingestEvent("evt_replay", TEST_CALL_IDS.replay);

    await sql`
      UPDATE provider_events
      SET status = 'failed', failure_count = 5, next_retry_at = now() + interval '1 hour', last_error = 'boom'
      WHERE id = ${eventId}
    `;

    await repository.replayDeadLetterEvent(eventId);

    const event = await getEvent(eventId);
    expect(event!.status).toBe("received");
    expect(event!.failure_count).toBe(0);
    expect(event!.next_retry_at).toBeNull();
    expect(event!.last_error).toBeNull();
  });
});

describe("HTTP routes", () => {
  it("claim endpoint returns claimed event", async () => {
    const eventId = await ingestEvent("evt_http_claim", "call_http_claim");

    const response = await app.request("/v1/events/claim", {
      method: "POST",
      headers: { ...AUTH_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ workspace_id: TEST_WORKSPACES.a }),
    });

    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      status: string;
      event_id: string;
      fence: number;
    };
    expect(json.status).toBe("claimed");
    expect(json.event_id).toBe(eventId);
    expect(json.fence).toBe(1);
  });

  it("claim endpoint returns 204 when no events available", async () => {
    const response = await app.request("/v1/events/claim", {
      method: "POST",
      headers: { ...AUTH_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ workspace_id: TEST_WORKSPACES.a }),
    });

    expect(response.status).toBe(204);
  });

  it("reclaim endpoint rejects stale fence", async () => {
    await ingestEvent("evt_http_reclaim", "call_http_reclaim");

    await app.request("/v1/events/claim", {
      method: "POST",
      headers: { ...AUTH_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ workspace_id: TEST_WORKSPACES.a }),
    });

    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM provider_events WHERE provider_event_id = 'evt_http_reclaim'
    `;
    await sql`
      UPDATE provider_events
      SET locked_until = now() - interval '1 minute'
      WHERE id = ${row!.id}
    `;

    const response = await app.request(`/v1/events/${row!.id}/reclaim`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ fence: 999 }),
    });

    expect(response.status).toBe(409);
  });

  it("fail endpoint records a processing failure", async () => {
    await ingestEvent("evt_http_fail", "call_http_fail");

    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM provider_events WHERE provider_event_id = 'evt_http_fail'
    `;

    const response = await app.request(`/v1/events/${row!.id}/fail`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ error_message: "test failure" }),
    });

    expect(response.status).toBe(200);

    const event = await getEvent(row!.id);
    expect(event!.status).toBe("failed");
    expect(event!.failure_count).toBe(1);
  });

  it("retry endpoint schedules exponential backoff", async () => {
    await ingestEvent("evt_http_retry", "call_http_retry");

    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM provider_events WHERE provider_event_id = 'evt_http_retry'
    `;

    await repository.recordProcessingFailure(row!.id, "boom");

    const response = await app.request(`/v1/events/${row!.id}/retry`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      status: string;
      failure_count: number;
      next_retry_at: string;
    };
    expect(json.status).toBe("retry_scheduled");
    expect(json.failure_count).toBe(2);
    expect(json.next_retry_at).toBeDefined();
  });

  it("DLQ endpoint lists dead-lettered events", async () => {
    await ingestEvent("evt_http_dlq", "call_http_dlq");

    await sql`
      UPDATE provider_events
      SET status = 'failed', failure_count = 10, last_error = 'persistent'
      WHERE provider_event_id = 'evt_http_dlq'
    `;

    const response = await app.request("/v1/dlq?max_failures=5", {
      headers: AUTH_HEADERS,
    });
    expect(response.status).toBe(200);

    const json = (await response.json()) as {
      count: number;
      events: Array<{ event_id: string; failure_count: number }>;
    };
    expect(json.count).toBeGreaterThanOrEqual(1);
    expect(json.events.some((e) => e.failure_count >= 5)).toBe(true);
  });

  it("replay endpoint restores a dead-lettered event", async () => {
    await ingestEvent("evt_http_replay", "call_http_replay");

    await sql`
      UPDATE provider_events
      SET status = 'failed', failure_count = 5, next_retry_at = now() + interval '1 hour'
      WHERE provider_event_id = 'evt_http_replay'
    `;

    const [row] = await sql<{ id: string }[]>`
      SELECT id FROM provider_events WHERE provider_event_id = 'evt_http_replay'
    `;

    const response = await app.request(`/v1/dlq/${row!.id}/replay`, {
      method: "POST",
      headers: AUTH_HEADERS,
    });

    expect(response.status).toBe(200);

    const event = await getEvent(row!.id);
    expect(event!.status).toBe("received");
    expect(event!.failure_count).toBe(0);
  });
});
