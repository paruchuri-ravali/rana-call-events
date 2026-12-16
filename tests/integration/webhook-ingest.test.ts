import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { decodeEncryptionKey } from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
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

const service = createWebhookService({
  repository: createPostgresWebhookRepository(sql),
  encryptionKey: decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
  signatureToleranceSeconds: 300,
  now: () => TEST_NOW,
});

const app = createApp({
  config,
  logger,
  checkDatabase: async () => undefined,
  sql,
  repository: createPostgresWebhookRepository(sql),
  webhooks: { service, maxBodyBytes: 262_144 },
});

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
});

afterAll(async () => {
  await client.close();
});

async function eventCount(): Promise<number> {
  const [row] = await sql<
    { count: number }[]
  >`SELECT count(*)::int AS count FROM provider_events`;
  return row?.count ?? 0;
}

describe("provider webhook ingestion", () => {
  it("stores a valid signed event under the authenticated account", async () => {
    const body = buildCompletedEvent({
      id: "evt_valid",
      sequence: "9007199254740993",
      occurredAt: "2026-12-14T10:00:00.000Z",
      call: { id: "call_valid", duration_seconds: 120 },
    });

    const response = await deliverWebhook({
      app,
      body,
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });
    const json = (await response.json()) as {
      event_id: string;
      duplicate: boolean;
    };

    expect(response.status).toBe(202);
    expect(json).toMatchObject({ duplicate: false });

    const row = await getProviderEvent(sql, json.event_id);
    expect(row).toMatchObject({
      workspace_id: TEST_WORKSPACES.a,
      provider_account_id: TEST_ACCOUNTS.a,
      provider_event_id: "evt_valid",
      event_type: "call.completed",
      status: "received",
      attempt_count: 0,
    });
    expect(row?.occurred_at.toISOString()).toBe("2026-12-14T10:00:00.000Z");
    expect(row?.provider_sequence).toBe("9007199254740993");
    expect(row?.signature_timestamp.toISOString()).toBe(TEST_NOW.toISOString());
    expect(row?.payload).toMatchObject({
      id: "evt_valid",
      type: "call.completed",
      occurred_at: "2026-12-14T10:00:00.000Z",
      sequence: "9007199254740993",
      call: {
        id: "call_valid",
        direction: "inbound",
        status: "completed",
        duration_seconds: 120,
      },
    });
    expect(row?.payload).not.toHaveProperty("workspace_id");
    expect(row?.payload).not.toHaveProperty("provider_account_id");
  });

  it("does not create a second row for a duplicate delivery", async () => {
    const body = buildCompletedEvent({ id: "evt_duplicate" });

    const first = await deliverWebhook({
      app,
      body,
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });
    const second = await deliverWebhook({
      app,
      body,
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });

    expect(first.status).toBe(202);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      status: "duplicate",
      duplicate: true,
    });
    expect(await eventCount()).toBe(1);
  });

  it("creates exactly one row for concurrent identical deliveries", async () => {
    const body = buildCompletedEvent({ id: "evt_concurrent" });

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        deliverWebhook({
          app,
          body,
          secret: TEST_SIGNING_SECRET,
          externalAccountId: "acct_acme_demo",
        }),
      ),
    );

    const statuses = responses.map((response) => response.status);
    expect(statuses.filter((status) => status === 202)).toHaveLength(1);
    expect(statuses.filter((status) => status === 200)).toHaveLength(9);
    expect(await eventCount()).toBe(1);
  });

  it("returns 404 for an unknown provider account and stores nothing", async () => {
    const body = buildCompletedEvent({ id: "evt_unknown" });

    const response = await deliverWebhook({
      app,
      body,
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_does_not_exist",
    });

    expect(response.status).toBe(404);
    expect(await eventCount()).toBe(0);
  });

  it("never lets the request body select the workspace or provider account", async () => {
    const body = buildCompletedEvent({ id: "evt_injected" });
    body.workspace_id = TEST_WORKSPACES.b;
    body.provider_account_id = TEST_ACCOUNTS.b;
    (body.call as Record<string, unknown>).workspace_id = TEST_WORKSPACES.b;

    const response = await deliverWebhook({
      app,
      body,
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });
    const json = (await response.json()) as { event_id: string };

    expect(response.status).toBe(202);

    const row = await getProviderEvent(sql, json.event_id);
    expect(row?.workspace_id).toBe(TEST_WORKSPACES.a);
    expect(row?.provider_account_id).toBe(TEST_ACCOUNTS.a);
    expect(row?.payload).not.toHaveProperty("workspace_id");
    expect(row?.payload).not.toHaveProperty("provider_account_id");
    expect(row?.payload.call).not.toHaveProperty("workspace_id");
  });

  it("rejects a modified body even when the original signature is replayed", async () => {
    const original = JSON.stringify(
      buildCompletedEvent({ id: "evt_modified" }),
    );
    const modified = JSON.stringify(
      buildCompletedEvent({
        id: "evt_modified",
        call: { duration_seconds: 999 },
      }),
    );
    const signature = signWebhookHeader({
      secret: TEST_SIGNING_SECRET,
      timestamp: TEST_NOW_SECONDS,
      body: original,
    });

    const response = await deliverWebhook({
      app,
      body: modified,
      secret: TEST_SIGNING_SECRET,
      signatureHeader: signature,
      externalAccountId: "acct_acme_demo",
    });

    expect(response.status).toBe(401);
    expect(await eventCount()).toBe(0);
  });

  it("rejects a missing signature", async () => {
    const response = await deliverWebhook({
      app,
      body: buildCompletedEvent({ id: "evt_missing_signature" }),
      secret: TEST_SIGNING_SECRET,
      signatureHeader: null,
      externalAccountId: "acct_acme_demo",
    });

    expect(response.status).toBe(401);
    expect(await eventCount()).toBe(0);
  });

  it("rejects malformed JSON", async () => {
    const rawBody = "{not-json";

    const response = await deliverWebhook({
      app,
      body: rawBody,
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "malformed_json" },
    });
    expect(await eventCount()).toBe(0);
  });

  it("rejects an invalid payload", async () => {
    const response = await deliverWebhook({
      app,
      body: buildCompletedEvent({
        id: "evt_invalid",
        call: { duration_seconds: -1 },
      }),
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: "invalid_payload" },
    });
    expect(await eventCount()).toBe(0);
  });

  it("rejects an unsupported event type", async () => {
    const response = await deliverWebhook({
      app,
      body: buildCompletedEvent({
        id: "evt_unsupported",
        type: "call.ringing",
      }),
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      error: { code: "unsupported_event_type" },
    });
    expect(await eventCount()).toBe(0);
  });

  it("returns a retryable 503 when the database is unavailable", async () => {
    const failingService = createWebhookService({
      repository: {
        async findProviderAccount() {
          throw Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
          });
        },
        async recordEvent() {
          throw new Error("unreachable");
        },
        async claimEvent() {
          throw new Error("unreachable");
        },
        async listExpiredProcessingEvents() {
          return [];
        },
        async listWorkspacesWithPendingEvents() {
          return [];
        },
        async reclaimEvent() {
          throw new Error("unreachable");
        },
        async recordProcessingFailure() {
          throw new Error("unreachable");
        },
        async scheduleRequeue() {
          throw new Error("unreachable");
        },
        async getEventFailureCount() {
          return null;
        },
        async getDeadLetterEvents() {
          return [];
        },
        async replayDeadLetterEvent() {
          return undefined;
        },
        async getDashboardStats() {
          throw new Error("unreachable");
        },
        async listEvents() {
          return { items: [], total: 0 };
        },
        async getEventDetail() {
          return null;
        },
        async getWorkspaceOverview() {
          return null;
        },
        async listProviderAccountsForDashboard() {
          return [];
        },
        async listCalls() {
          return { items: [], total: 0 };
        },
        async getUsageOverview() {
          return { months: [], corrections: [] };
        },
        async findFirstProviderAccountByWorkspace() {
          return null;
        },
      },
      encryptionKey: decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
      signatureToleranceSeconds: 300,
      now: () => TEST_NOW,
    });

    const failingApp = createApp({
      config,
      logger,
      checkDatabase: async () => undefined,
      sql,
      repository: createPostgresWebhookRepository(sql),
      webhooks: { service: failingService, maxBodyBytes: 262_144 },
    });

    const response = await deliverWebhook({
      app: failingApp,
      body: buildCompletedEvent({ id: "evt_db_down" }),
      secret: TEST_SIGNING_SECRET,
      externalAccountId: "acct_acme_demo",
    });
    const raw = await response.text();

    expect(response.status).toBe(503);
    expect(raw).toContain("service_unavailable");
    expect(raw).not.toContain("ECONNREFUSED");
  });
});
