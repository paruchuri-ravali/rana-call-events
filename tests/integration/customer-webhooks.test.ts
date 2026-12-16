import { createScopedSql } from "../../src/db/workspace-scope.js";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { createWebhookService } from "../../src/handlers/webhook-handler.js";
import { verifySignature } from "../../src/handlers/signature.js";
import { createCustomerWebhookService } from "../../src/services/customer-webhook.service.js";
import { decodeEncryptionKey, secretLast4 } from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
import {
  createTestClient,
  encryptTestSecret,
  insertApiKey,
  insertWorkspace,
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
const encryptionKey = decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY);
const customerWebhooks = createCustomerWebhookService({ sql, encryptionKey });

const app = createApp({
  config,
  logger,
  checkDatabase: async () => undefined,
  sql,
  repository,
  customerWebhooks,
  webhooks: {
    service: createWebhookService({
      repository,
      encryptionKey,
      signatureToleranceSeconds: 300,
      now: () => TEST_NOW,
    }),
    maxBodyBytes: 262_144,
  },
});

const ENDPOINT_SECRET = "whsec_customer_endpoint_secret_0123";
const ENDPOINT_ID = "33333333-3333-4333-8333-333333333333";
const CALL_ID = "66666666-6666-4666-8666-666666666666";
const API_KEY = "rk_dev_custkey1_0123456789abcdef0123456789abcdef01";
const AUTH_HEADERS = { authorization: `Bearer ${API_KEY}` };

interface ReceivedRequest {
  body: Buffer;
  signatureHeader: string | undefined;
  verified: boolean;
}

let server: Server;
let receiverUrl = "";
let nextStatus = 200;
let received: ReceivedRequest[] = [];

async function seedEndpoint(url: string): Promise<void> {
  await sql`
    INSERT INTO webhook_endpoints (
      id, workspace_id, url, secret_encrypted, secret_last4, enabled
    ) VALUES (
      ${ENDPOINT_ID},
      ${TEST_WORKSPACES.a},
      ${url},
      ${encryptTestSecret(ENDPOINT_SECRET)},
      ${secretLast4(ENDPOINT_SECRET)},
      true
    )
  `;
}

/** Ingest -> claim (HTTP) -> process (HTTP). Returns the process response JSON. */
async function ingestClaimProcess(
  providerEventId: string,
  sequence = "100",
  durationSeconds = 120,
): Promise<{ status: number; json: Record<string, any> }> {
  const ingest = await deliverWebhook({
    app,
    body: buildCompletedEvent({
      id: providerEventId,
      call: { id: CALL_ID, duration_seconds: durationSeconds },
    }),
    secret: TEST_SIGNING_SECRET,
    externalAccountId: "acct_acme_demo",
  });
  expect(ingest.status).toBe(202);
  const { event_id } = (await ingest.json()) as { event_id: string };

  const claim = await app.request("/v1/events/claim", {
    method: "POST",
    headers: { ...AUTH_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  expect(claim.status).toBe(200);

  const response = await app.request(`/v1/events/${event_id}/process`, {
    method: "POST",
    headers: { ...AUTH_HEADERS, "content-type": "application/json" },
    body: JSON.stringify({
      provider_account_id: TEST_ACCOUNTS.a,
      provider_event_id: providerEventId,
      provider_call_id: CALL_ID,
      call_id: CALL_ID,
      direction: "inbound",
      status: "completed",
      from_number: "+15550000001",
      to_number: "+15550000002",
      started_at: "2026-12-14T09:58:00.000Z",
      ended_at: "2026-12-14T10:00:00.000Z",
      duration_seconds: durationSeconds,
      provider_sequence: sequence,
    }),
  });

  return {
    status: response.status,
    json: (await response.json()) as Record<string, any>,
  };
}

beforeAll(async () => {
  await migrateTestDatabase(client);

  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const signatureHeader = req.headers["x-webhook-signature"] as
        string | undefined;
      const verified = verifySignature({
        header: signatureHeader,
        rawBody: body,
        currentSecret: ENDPOINT_SECRET,
        toleranceSeconds: 300,
        now: new Date(),
      }).ok;
      received.push({ body, signatureHeader, verified });
      res.writeHead(nextStatus);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("receiver has no port");
  }
  receiverUrl = `http://127.0.0.1:${address.port}/webhook`;
});

beforeEach(async () => {
  await truncateAll(sql);
  nextStatus = 200;
  received = [];
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    signingSecret: TEST_SIGNING_SECRET,
    externalAccountId: "acct_acme_demo",
  });
  await insertApiKey(sql, {
    id: "12121212-1212-4121-8121-121212121212",
    workspaceId: TEST_WORKSPACES.a,
    plaintext: API_KEY,
    pepper: config.API_KEY_PEPPER,
  });
  await seedEndpoint(receiverUrl);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.close();
});

describe("database-backed customer webhooks", () => {
  it("dispatches automatically after processing and records the delivered attempt", async () => {
    const { status, json } = await ingestClaimProcess("evt_cw_1");
    expect(status).toBe(200);
    expect(json.customer_webhook).toMatchObject({
      delivered: true,
      statusCode: 200,
      skipped: false,
      attemptNumber: 1,
    });

    expect(received).toHaveLength(1);
    expect(received[0]?.verified).toBe(true);

    const [row] = await sql<
      {
        status: string;
        attempt_number: number;
        response_status: number;
        signature: string;
        payload: Record<string, any>;
      }[]
    >`
      SELECT status, attempt_number, response_status, signature, payload
      FROM webhook_deliveries
      WHERE workspace_id = ${TEST_WORKSPACES.a}
    `;
    expect(row).toMatchObject({
      status: "delivered",
      attempt_number: 1,
      response_status: 200,
    });
    expect(row?.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.payload.data).toMatchObject({
      call_id: CALL_ID,
      status: "completed",
      duration_seconds: 120,
    });
  });

  it("records failed deliveries and retries them safely as a new attempt", async () => {
    nextStatus = 500;
    const { status, json } = await ingestClaimProcess("evt_cw_fail");
    expect(status).toBe(200);
    expect(json.customer_webhook).toMatchObject({
      delivered: false,
      statusCode: 500,
      attemptNumber: 1,
    });
    const firstDeliveryId = json.customer_webhook.deliveryId as string;

    nextStatus = 200;
    const retried = await customerWebhooks.retryDelivery(
      TEST_WORKSPACES.a,
      firstDeliveryId,
    );
    expect(retried).toMatchObject({
      delivered: true,
      statusCode: 200,
      attemptNumber: 2,
    });
    expect(received).toHaveLength(2);
    expect(received[1]?.verified).toBe(true);

    const rows = await sql<{ status: string; attempt_number: number }[]>`
      SELECT status, attempt_number FROM webhook_deliveries
      WHERE workspace_id = ${TEST_WORKSPACES.a}
      ORDER BY attempt_number ASC
    `;
    expect(rows).toEqual([
      { status: "failed", attempt_number: 1 },
      { status: "delivered", attempt_number: 2 },
    ]);

    // Retrying an already-delivered delivery must not send again.
    const again = await customerWebhooks.retryDelivery(
      TEST_WORKSPACES.a,
      retried!.deliveryId!,
    );
    expect(again).toMatchObject({ alreadyDelivered: true, delivered: true });
    expect(received).toHaveLength(2);
  });

  it("skips dispatch when the workspace has no endpoint, recording nothing", async () => {
    await sql`DELETE FROM webhook_endpoints WHERE workspace_id = ${TEST_WORKSPACES.a}`;

    const { status, json } = await ingestClaimProcess("evt_cw_none");
    expect(status).toBe(200);
    expect(json.customer_webhook).toMatchObject({ skipped: true });

    const [row] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM webhook_deliveries
    `;
    expect(row?.count).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("cannot dispatch to another workspace's endpoint by id", async () => {
    await insertWorkspace(sql, TEST_WORKSPACES.b, "globex");

    const result = await customerWebhooks.dispatchToEndpoint({
      workspaceId: TEST_WORKSPACES.b,
      endpointId: ENDPOINT_ID,
      payload: { id: "evt_x", type: "call.completed" },
      eventType: "call.completed",
    });

    expect(result.skipped).toBe(true);
    expect(result.delivered).toBe(false);
    expect(received).toHaveLength(0);
  });

  it("retryDelivery returns null for another workspace's delivery", async () => {
    const { json } = await ingestClaimProcess("evt_cw_iso");
    const deliveryId = json.customer_webhook.deliveryId as string;

    await insertWorkspace(sql, TEST_WORKSPACES.b, "globex");
    const result = await customerWebhooks.retryDelivery(
      TEST_WORKSPACES.b,
      deliveryId,
    );
    expect(result).toBeNull();
  });
});
