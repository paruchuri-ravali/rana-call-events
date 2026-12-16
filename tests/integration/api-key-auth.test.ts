import { createScopedSql } from "../../src/db/workspace-scope.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { createWebhookService } from "../../src/handlers/webhook-handler.js";
import { decodeEncryptionKey } from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
import {
  createTestClient,
  insertApiKey,
  insertProviderEvent,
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
const app = createApp({
  config,
  logger,
  checkDatabase: async () => undefined,
  sql,
  repository,
  webhooks: {
    service: createWebhookService({
      repository,
      encryptionKey: decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
      signatureToleranceSeconds: 300,
      now: () => TEST_NOW,
    }),
    maxBodyBytes: 262_144,
  },
});

const KEY_A = "rk_dev_authkeya_0123456789abcdef0123456789abcdef01";
const KEY_B = "rk_dev_authkeyb_0123456789abcdef0123456789abcdef02";
const KEY_A_HEADERS = { authorization: `Bearer ${KEY_A}` };
const KEY_B_HEADERS = { authorization: `Bearer ${KEY_B}` };

const CALL_A = "66666666-6666-4666-8666-666666666666";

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
    pepper: config.API_KEY_PEPPER,
  });
  await insertApiKey(sql, {
    id: "23232323-2323-4232-8232-232323232323",
    workspaceId: TEST_WORKSPACES.b,
    plaintext: KEY_B,
    pepper: config.API_KEY_PEPPER,
  });
});

afterAll(async () => {
  await client.close();
});

async function ingest(
  providerEventId: string,
  externalAccountId: string,
): Promise<string> {
  const response = await deliverWebhook({
    app,
    body: buildCompletedEvent({
      id: providerEventId,
      call: { id: CALL_A, duration_seconds: 120 },
    }),
    secret: TEST_SIGNING_SECRET,
    externalAccountId,
  });
  expect(response.status).toBe(202);
  const json = (await response.json()) as { event_id: string };
  return json.event_id;
}

function claimRequest(headers: Record<string, string>, bodyWorkspace?: string) {
  return app.request("/v1/events/claim", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(bodyWorkspace ? { workspace_id: bodyWorkspace } : {}),
  });
}

describe("internal endpoint API-key authentication", () => {
  it("rejects claim without any API key", async () => {
    await ingest("evt_no_key", "acct_acme_demo");

    const response = await claimRequest({});
    expect(response.status).toBe(401);
  });

  it("rejects a malformed Authorization header", async () => {
    await ingest("evt_bad_header", "acct_acme_demo");

    const response = await claimRequest({
      authorization: "Bearer not-a-real-key",
    });
    expect(response.status).toBe(401);
  });

  it("rejects a well-formed key with the wrong secret", async () => {
    await ingest("evt_wrong_secret", "acct_acme_demo");

    const wrongKey = `${KEY_A.slice(0, -1)}9`;
    const response = await claimRequest({
      authorization: `Bearer ${wrongKey}`,
    });
    expect(response.status).toBe(401);
  });

  it("rejects a revoked API key", async () => {
    await ingest("evt_revoked", "acct_acme_demo");
    await insertApiKey(sql, {
      id: "34343434-3434-4343-8343-343434343434",
      workspaceId: TEST_WORKSPACES.a,
      plaintext: "rk_dev_revoked1_0123456789abcdef0123456789abcdef03",
      pepper: config.API_KEY_PEPPER,
      revokedAt: new Date(),
    });

    const response = await claimRequest({
      authorization:
        "Bearer rk_dev_revoked1_0123456789abcdef0123456789abcdef03",
    });
    expect(response.status).toBe(401);
  });

  it("accepts a valid key via the x-api-key header too", async () => {
    const eventId = await ingest("evt_xheader", "acct_acme_demo");

    const response = await claimRequest({ "x-api-key": KEY_A });
    expect(response.status).toBe(200);
    const json = (await response.json()) as { event_id: string };
    expect(json.event_id).toBe(eventId);
  });

  it("resolves the workspace from the key, ignoring a forged body workspace_id", async () => {
    const eventA = await ingest("evt_ws_a", "acct_acme_demo");
    const eventB = await ingest("evt_ws_b", "acct_globex_demo");

    // Body claims workspace B, key belongs to A: must claim A's event.
    const responseA = await claimRequest(KEY_A_HEADERS, TEST_WORKSPACES.b);
    expect(responseA.status).toBe(200);
    const jsonA = (await responseA.json()) as { event_id: string };
    expect(jsonA.event_id).toBe(eventA);

    const responseB = await claimRequest(KEY_B_HEADERS, TEST_WORKSPACES.a);
    expect(responseB.status).toBe(200);
    const jsonB = (await responseB.json()) as { event_id: string };
    expect(jsonB.event_id).toBe(eventB);
  });

  it("prevents processing another workspace's claimed event", async () => {
    const eventId = await ingest("evt_cross_process", "acct_acme_demo");

    const claim = await claimRequest(KEY_A_HEADERS);
    expect(claim.status).toBe(200);

    const processBody = {
      workspace_id: TEST_WORKSPACES.b,
      provider_account_id: TEST_ACCOUNTS.a,
      provider_event_id: "evt_cross_process",
      provider_call_id: CALL_A,
      call_id: CALL_A,
      direction: "inbound",
      status: "completed",
      from_number: "+15550000001",
      to_number: "+15550000002",
      started_at: "2026-12-14T09:58:00.000Z",
      ended_at: "2026-12-14T10:00:00.000Z",
      duration_seconds: 120,
      provider_sequence: "100",
    };

    const crossResponse = await app.request(`/v1/events/${eventId}/process`, {
      method: "POST",
      headers: { ...KEY_B_HEADERS, "content-type": "application/json" },
      body: JSON.stringify(processBody),
    });
    expect(crossResponse.status).toBe(409);

    const [callCount] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM calls WHERE id = ${CALL_A}
    `;
    expect(callCount?.count).toBe(0);

    // The owning workspace can still process it.
    const okResponse = await app.request(`/v1/events/${eventId}/process`, {
      method: "POST",
      headers: { ...KEY_A_HEADERS, "content-type": "application/json" },
      body: JSON.stringify(processBody),
    });
    expect(okResponse.status).toBe(200);

    const [call] = await sql<{ workspace_id: string }[]>`
      SELECT workspace_id FROM calls WHERE id = ${CALL_A}
    `;
    expect(call?.workspace_id).toBe(TEST_WORKSPACES.a);
  });

  it("scopes DLQ listing to the authenticated workspace", async () => {
    const eventA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const eventB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    for (const [id, ws, acct, pid] of [
      [eventA, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "evt_dlq_a"],
      [eventB, TEST_WORKSPACES.b, TEST_ACCOUNTS.b, "evt_dlq_b"],
    ] as const) {
      await insertProviderEvent(sql, {
        id,
        workspaceId: ws,
        providerAccountId: acct,
        providerEventId: pid,
      });
      await sql`
        UPDATE provider_events
        SET status = 'failed', failure_count = 9
        WHERE id = ${id}
      `;
    }

    const response = await app.request("/v1/dlq?max_failures=5", {
      headers: KEY_A_HEADERS,
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      events: Array<{ event_id: string }>;
    };
    expect(json.events.map((e) => e.event_id)).toEqual([eventA]);
  });

  it("returns 404 when failing another workspace's event", async () => {
    const eventId = await ingest("evt_cross_fail", "acct_acme_demo");

    const response = await app.request(`/v1/events/${eventId}/fail`, {
      method: "POST",
      headers: { ...KEY_B_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ error_message: "intrusion" }),
    });
    expect(response.status).toBe(404);

    const [row] = await sql<{ status: string; failure_count: number }[]>`
      SELECT status, failure_count FROM provider_events WHERE id = ${eventId}
    `;
    expect(row).toMatchObject({ status: "received", failure_count: 0 });
  });

  it("requires auth on DLQ replay as well", async () => {
    const response = await app.request(
      "/v1/dlq/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/replay",
      { method: "POST" },
    );
    expect(response.status).toBe(401);
  });
});
