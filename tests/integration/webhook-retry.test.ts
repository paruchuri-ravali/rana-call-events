import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { decodeEncryptionKey } from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
import { parseProviderEventPayload } from "../../src/handlers/payload.js";
import { createWebhookService } from "../../src/handlers/webhook-handler.js";
import {
  createTestClient,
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
  forceEventState,
  getProviderEvent,
  signWebhookHeader,
  TEST_NOW,
  TEST_NOW_SECONDS,
  TEST_SIGNING_SECRET,
} from "../helpers/webhook.js";

const client = createTestClient(10);
const sql = client.sql;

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

const app = createApp({
  config,
  logger,
  checkDatabase: async () => undefined,
  sql,
  repository: createPostgresWebhookRepository(sql),
  webhooks: {
    service: createWebhookService({
      repository: createPostgresWebhookRepository(sql),
      encryptionKey: decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
      signatureToleranceSeconds: 300,
      now: () => TEST_NOW,
    }),
    maxBodyBytes: 262_144,
  },
});

const EVENT_ID = "evt_retry";

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    signingSecret: TEST_SIGNING_SECRET,
    externalAccountId: "acct_acme_demo",
  });
});

afterAll(async () => {
  await client.close();
});

function initialBody(): Record<string, unknown> {
  return buildCompletedEvent({
    id: EVENT_ID,
    sequence: "100",
    occurredAt: "2026-12-14T10:00:00.000Z",
    call: { id: "call_retry", duration_seconds: 120 },
  });
}

function changedBody(): Record<string, unknown> {
  return buildCompletedEvent({
    id: EVENT_ID,
    sequence: "9007199254740993",
    occurredAt: "2026-12-14T10:05:00.000Z",
    call: { id: "call_retry", duration_seconds: 150 },
  });
}

async function deliver(
  body: string | Record<string, unknown>,
  secondsAfterNow = 0,
): Promise<Response> {
  return deliverWebhook({
    app,
    body,
    secret: TEST_SIGNING_SECRET,
    timestamp: TEST_NOW_SECONDS + secondsAfterNow,
    externalAccountId: "acct_acme_demo",
  });
}

async function deliverAndGetId(body: Record<string, unknown>): Promise<string> {
  const response = await deliver(body);
  expect(response.status).toBe(202);
  const json = (await response.json()) as { event_id: string };
  return json.event_id;
}

async function eventCount(): Promise<number> {
  const [row] = await sql<
    { count: number }[]
  >`SELECT count(*)::int AS count FROM provider_events`;
  return row?.count ?? 0;
}

describe("failed-event retries", () => {
  it("requeues an identical failed payload on the same row and preserves attempt_count", async () => {
    const body = initialBody();
    const eventId = await deliverAndGetId(body);

    await forceEventState(sql, eventId, {
      status: "failed",
      attemptCount: 2,
      lastError: "boom",
    });
    const before = await getProviderEvent(sql, eventId);

    const response = await deliver(body, 10);
    const json = (await response.json()) as {
      event_id: string;
      retried?: boolean;
    };

    expect(response.status).toBe(202);
    expect(json).toMatchObject({ event_id: eventId, retried: true });

    const after = await getProviderEvent(sql, eventId);
    expect(after).toMatchObject({ status: "received", attempt_count: 2 });
    expect(after?.last_error).toBeNull();
    expect(after?.locked_until).toBeNull();
    expect(after?.payload).toEqual(before?.payload);
    expect(after?.occurred_at.toISOString()).toBe(
      before?.occurred_at.toISOString(),
    );
    expect(after?.provider_sequence).toBe(before?.provider_sequence);
    expect(after?.signature_timestamp.toISOString()).toBe(
      new Date((TEST_NOW_SECONDS + 10) * 1000).toISOString(),
    );
  });

  it("atomically rewrites a failed row when the same event id arrives with a changed payload", async () => {
    const eventId = await deliverAndGetId(initialBody());
    await forceEventState(sql, eventId, {
      status: "failed",
      attemptCount: 3,
      lastError: "boom",
    });

    const nextBody = changedBody();
    const response = await deliver(nextBody, 20);
    const json = (await response.json()) as {
      event_id: string;
      retried?: boolean;
    };

    expect(response.status).toBe(202);
    expect(json).toMatchObject({ event_id: eventId, retried: true });

    const after = await getProviderEvent(sql, eventId);
    expect(after).toMatchObject({ status: "received", attempt_count: 3 });
    expect(after?.payload).toEqual(parseProviderEventPayload(nextBody).payload);
    expect(after?.occurred_at.toISOString()).toBe("2026-12-14T10:05:00.000Z");
    expect(after?.provider_sequence).toBe("9007199254740993");
    expect(after?.signature_timestamp.toISOString()).toBe(
      new Date((TEST_NOW_SECONDS + 20) * 1000).toISOString(),
    );
    expect(after?.last_error).toBeNull();
    expect(after?.locked_until).toBeNull();
  });

  it("allows exactly one of many concurrent identical retries to requeue the row", async () => {
    const body = initialBody();
    const eventId = await deliverAndGetId(body);
    await forceEventState(sql, eventId, { status: "failed", attemptCount: 2 });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => deliver(body, 10)),
    );
    const statuses = responses.map((response) => response.status);

    expect(statuses.filter((status) => status === 202)).toHaveLength(1);
    expect(statuses.filter((status) => status === 200)).toHaveLength(9);

    const after = await getProviderEvent(sql, eventId);
    expect(after).toMatchObject({ status: "received", attempt_count: 2 });
    expect(await eventCount()).toBe(1);
  });

  it("never mixes fields when two changed payloads race for one failed row", async () => {
    const eventId = await deliverAndGetId(initialBody());
    await forceEventState(sql, eventId, { status: "failed", attemptCount: 4 });

    const bodyB = buildCompletedEvent({
      id: EVENT_ID,
      sequence: "201",
      occurredAt: "2026-12-14T10:10:00.000Z",
      call: { id: "call_retry", duration_seconds: 130 },
    });
    const bodyC = buildCompletedEvent({
      id: EVENT_ID,
      sequence: "202",
      occurredAt: "2026-12-14T10:20:00.000Z",
      call: { id: "call_retry", duration_seconds: 140 },
    });

    const [responseB, responseC] = await Promise.all([
      deliver(bodyB, 10),
      deliver(bodyC, 20),
    ]);

    expect([responseB.status, responseC.status].sort()).toEqual([200, 202]);

    const after = await getProviderEvent(sql, eventId);
    expect(after?.status).toBe("received");
    expect(after?.attempt_count).toBe(4);

    const candidates = [bodyB, bodyC].map((body, index) => ({
      payload: parseProviderEventPayload(body).payload,
      occurredAt:
        index === 0 ? "2026-12-14T10:10:00.000Z" : "2026-12-14T10:20:00.000Z",
      sequence: index === 0 ? "201" : "202",
      signatureTimestamp: new Date(
        (TEST_NOW_SECONDS + (index === 0 ? 10 : 20)) * 1000,
      ).toISOString(),
    }));

    const matches = candidates.filter((candidate) => {
      if (!after) return false;
      return (
        isDeepStrictEqual(after.payload, candidate.payload) &&
        after.occurred_at.toISOString() === candidate.occurredAt &&
        after.provider_sequence === candidate.sequence &&
        after.signature_timestamp.toISOString() === candidate.signatureTimestamp
      );
    });

    expect(matches).toHaveLength(1);
  });

  it("does not modify a processing event delivered again", async () => {
    const eventId = await deliverAndGetId(initialBody());
    const lockedUntil = new Date(TEST_NOW.getTime() + 60_000);

    await forceEventState(sql, eventId, {
      status: "processing",
      attemptCount: 4,
      lockedUntil,
    });
    const before = await getProviderEvent(sql, eventId);

    const response = await deliver(changedBody(), 10);
    expect(response.status).toBe(200);

    const after = await getProviderEvent(sql, eventId);
    expect(after?.status).toBe("processing");
    expect(after?.attempt_count).toBe(4);
    expect(after?.locked_until?.toISOString()).toBe(lockedUntil.toISOString());
    expect(after?.payload).toEqual(before?.payload);
    expect(after?.occurred_at.toISOString()).toBe(
      before?.occurred_at.toISOString(),
    );
    expect(after?.provider_sequence).toBe(before?.provider_sequence);
    expect(after?.signature_timestamp.toISOString()).toBe(
      before?.signature_timestamp.toISOString(),
    );
  });

  it("does not modify a processed event delivered again", async () => {
    const eventId = await deliverAndGetId(initialBody());
    await forceEventState(sql, eventId, {
      status: "processed",
      attemptCount: 5,
      processedAt: TEST_NOW,
    });
    const before = await getProviderEvent(sql, eventId);

    const response = await deliver(changedBody(), 10);
    expect(response.status).toBe(200);

    const after = await getProviderEvent(sql, eventId);
    expect(after?.status).toBe("processed");
    expect(after?.attempt_count).toBe(5);
    expect(after?.processed_at?.toISOString()).toBe(TEST_NOW.toISOString());
    expect(after?.payload).toEqual(before?.payload);
    expect(after?.occurred_at.toISOString()).toBe(
      before?.occurred_at.toISOString(),
    );
    expect(after?.provider_sequence).toBe(before?.provider_sequence);
    expect(after?.signature_timestamp.toISOString()).toBe(
      before?.signature_timestamp.toISOString(),
    );
  });

  it("does not modify a received event, even when the payload changed", async () => {
    const eventId = await deliverAndGetId(initialBody());
    const before = await getProviderEvent(sql, eventId);

    const response = await deliver(changedBody(), 10);
    expect(response.status).toBe(200);

    const after = await getProviderEvent(sql, eventId);
    expect(after?.status).toBe("received");
    expect(after?.payload).toEqual(before?.payload);
    expect(after?.occurred_at.toISOString()).toBe(
      before?.occurred_at.toISOString(),
    );
    expect(after?.provider_sequence).toBe(before?.provider_sequence);
    expect(after?.signature_timestamp.toISOString()).toBe(
      before?.signature_timestamp.toISOString(),
    );
  });

  it("leaves a failed row untouched when the retry is invalid or unauthenticated", async () => {
    const body = initialBody();
    const eventId = await deliverAndGetId(body);
    await forceEventState(sql, eventId, {
      status: "failed",
      attemptCount: 2,
      lastError: "boom",
    });
    const before = await getProviderEvent(sql, eventId);

    const invalid = buildCompletedEvent({
      id: EVENT_ID,
      call: { id: "call_retry", duration_seconds: -1 },
    });
    const invalidResponse = await deliver(invalid, 10);
    expect(invalidResponse.status).toBe(400);

    const signatureForOtherBody = signWebhookHeader({
      secret: TEST_SIGNING_SECRET,
      timestamp: TEST_NOW_SECONDS + 20,
      body: JSON.stringify(body),
    });
    const unauthenticatedResponse = await deliverWebhook({
      app,
      body: changedBody(),
      secret: TEST_SIGNING_SECRET,
      signatureHeader: signatureForOtherBody,
      externalAccountId: "acct_acme_demo",
    });
    expect(unauthenticatedResponse.status).toBe(401);

    const after = await getProviderEvent(sql, eventId);
    expect(after).toMatchObject({
      status: "failed",
      attempt_count: 2,
      last_error: "boom",
    });
    expect(after?.payload).toEqual(before?.payload);
  });

  it("races a retry against a worker claim without mixing state", async () => {
    const body = initialBody();
    const eventId = await deliverAndGetId(body);
    await forceEventState(sql, eventId, { status: "failed", attemptCount: 2 });

    const nextBody = buildCompletedEvent({
      id: EVENT_ID,
      sequence: "777",
      occurredAt: "2026-12-14T10:30:00.000Z",
      call: { id: "call_retry", duration_seconds: 150 },
    });

    const [response, claimed] = await Promise.all([
      deliver(nextBody, 10),
      sql<{ id: string }[]>`
        UPDATE provider_events
        SET status = 'processing', locked_until = now() + interval '1 minute'
        WHERE id = ${eventId} AND status = 'failed'
        RETURNING id
      `,
    ]);

    const after = await getProviderEvent(sql, eventId);
    expect(after?.attempt_count).toBe(2);
    expect(after).not.toBeNull();

    if (claimed.length === 1) {
      // The worker claimed first: the retry must be a plain duplicate and the
      // original payload must remain.
      expect(response.status).toBe(200);
      expect(after?.status).toBe("processing");
      expect(after?.payload).toEqual(parseProviderEventPayload(body).payload);
      expect(after?.provider_sequence).toBe("100");
    } else {
      // The retry claimed first: it rewrites the failed row and the worker's
      // guarded UPDATE matches nothing.
      expect(response.status).toBe(202);
      expect(after?.status).toBe("received");
      expect(after?.payload).toEqual(
        parseProviderEventPayload(nextBody).payload,
      );
      expect(after?.provider_sequence).toBe("777");
    }

    expect(await eventCount()).toBe(1);
  });
});
