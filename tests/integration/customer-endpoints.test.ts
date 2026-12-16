import { createScopedSql } from "../../src/db/workspace-scope.js";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { verifySignature } from "../../src/handlers/signature.js";
import { createCustomerWebhookService } from "../../src/services/customer-webhook.service.js";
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
const customerWebhooks = createCustomerWebhookService({
  sql,
  encryptionKey: decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
});

const app = createApp({
  config,
  logger,
  checkDatabase: async () => undefined,
  sql,
  repository,
  customerWebhooks,
});

const KEY_A = "rk_dev_endpointa_0123456789abcdef0123456789abcdef01";
const KEY_B = "rk_dev_endpointb_0123456789abcdef0123456789abcdef02";
const AUTH_A = { authorization: `Bearer ${KEY_A}` };
const AUTH_B = { authorization: `Bearer ${KEY_B}` };
const ENDPOINT_SECRET = "whsec_managed_endpoint_secret_9876";

let server: Server;
let receiverUrl = "";
let verifiedWithLatestSecret = false;
let latestSecret = ENDPOINT_SECRET;

beforeAll(async () => {
  await migrateTestDatabase(client);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      verifiedWithLatestSecret = verifySignature({
        header: req.headers["x-webhook-signature"] as string | undefined,
        rawBody: Buffer.concat(chunks),
        currentSecret: latestSecret,
        toleranceSeconds: 300,
        now: new Date(),
      }).ok;
      res.writeHead(200);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("receiver has no port");
  }
  receiverUrl = `http://127.0.0.1:${address.port}/hook`;
});

beforeEach(async () => {
  await truncateAll(sql);
  latestSecret = ENDPOINT_SECRET;
  verifiedWithLatestSecret = false;
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    externalAccountId: "acct_acme_demo",
  });
  await seedTenant(sql, TEST_WORKSPACES.b, TEST_ACCOUNTS.b, "globex", {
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
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.close();
});

async function createEndpoint(
  headers: Record<string, string>,
  body: Record<string, unknown>,
) {
  return app.request("/v1/customer-webhooks/endpoints", {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("customer webhook endpoint management", () => {
  it("creates an endpoint without ever exposing the signing secret", async () => {
    const response = await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
      description: "primary",
    });
    expect(response.status).toBe(201);

    const text = await response.text();
    expect(text).not.toContain(ENDPOINT_SECRET);
    expect(text).not.toContain("secret_encrypted");
    expect(text).not.toContain("secretEncrypted");

    const json = JSON.parse(text) as any;
    expect(json.endpoint).toMatchObject({
      url: receiverUrl,
      description: "primary",
      enabled: true,
      secretLast4: ENDPOINT_SECRET.slice(-4),
    });
    expect(json.endpoint.secret).toBeUndefined();
    expect(json.endpoint.secretEncrypted).toBeUndefined();

    // At rest it is encrypted, not plaintext.
    const [row] = await sql<{ secret_encrypted: string }[]>`
      SELECT secret_encrypted FROM webhook_endpoints
      WHERE workspace_id = ${TEST_WORKSPACES.a}
    `;
    expect(row?.secret_encrypted).not.toContain(ENDPOINT_SECRET);
    expect(row?.secret_encrypted).toMatch(/^v1\./);
  });

  it("requires authentication to create or list endpoints", async () => {
    expect(
      (await createEndpoint({}, { url: receiverUrl, secret: ENDPOINT_SECRET }))
        .status,
    ).toBe(401);

    const list = await app.request("/v1/customer-webhooks/endpoints");
    expect(list.status).toBe(401);
  });

  it("lists only the authenticated workspace's endpoints", async () => {
    await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
    });
    await createEndpoint(AUTH_B, {
      url: "http://127.0.0.1:9/other",
      secret: "whsec_b_secret_0123456789abcdef",
    });

    const listA = await app.request("/v1/customer-webhooks/endpoints", {
      headers: AUTH_A,
    });
    const jsonA = (await listA.json()) as any;
    expect(jsonA.count).toBe(1);
    expect(jsonA.endpoints[0].url).toBe(receiverUrl);

    const listB = await app.request("/v1/customer-webhooks/endpoints", {
      headers: AUTH_B,
    });
    const jsonB = (await listB.json()) as any;
    expect(jsonB.count).toBe(1);
    expect(jsonB.endpoints[0].url).toBe("http://127.0.0.1:9/other");
  });

  it("rejects a second active endpoint with 409 until the first is disabled", async () => {
    const first = await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
    });
    expect(first.status).toBe(201);
    const firstId = ((await first.json()) as any).endpoint.id as string;

    const second = await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
    });
    expect(second.status).toBe(409);

    const disabled = await app.request(
      `/v1/customer-webhooks/endpoints/${firstId}/disable`,
      { method: "POST", headers: AUTH_A },
    );
    expect(disabled.status).toBe(200);
    expect(((await disabled.json()) as any).endpoint.enabled).toBe(false);

    const third = await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
    });
    expect(third.status).toBe(201);
  });

  it("updates the URL and rotates the secret; dispatch then verifies with the new secret", async () => {
    const created = await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
    });
    const endpointId = ((await created.json()) as any).endpoint.id as string;

    const NEW_SECRET = "whsec_rotated_secret_5555777788889999";
    latestSecret = NEW_SECRET;

    const updated = await app.request(
      `/v1/customer-webhooks/endpoints/${endpointId}`,
      {
        method: "PATCH",
        headers: { ...AUTH_A, "content-type": "application/json" },
        body: JSON.stringify({ secret: NEW_SECRET }),
      },
    );
    expect(updated.status).toBe(200);
    const updatedText = await updated.text();
    expect(updatedText).not.toContain(NEW_SECRET);

    const dispatch = await customerWebhooks.dispatchToEndpoint({
      workspaceId: TEST_WORKSPACES.a,
      payload: { id: "evt_rotate", type: "call.completed" },
      eventType: "call.completed",
    });
    expect(dispatch.delivered).toBe(true);
    expect(verifiedWithLatestSecret).toBe(true);
  });

  it("returns 404 when updating or disabling another workspace's endpoint", async () => {
    const created = await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
    });
    const endpointId = ((await created.json()) as any).endpoint.id as string;

    const patch = await app.request(
      `/v1/customer-webhooks/endpoints/${endpointId}`,
      {
        method: "PATCH",
        headers: { ...AUTH_B, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(patch.status).toBe(404);

    const disable = await app.request(
      `/v1/customer-webhooks/endpoints/${endpointId}/disable`,
      { method: "POST", headers: AUTH_B },
    );
    expect(disable.status).toBe(404);

    const [row] = await sql<{ enabled: boolean }[]>`
      SELECT enabled FROM webhook_endpoints WHERE id = ${endpointId}
    `;
    expect(row?.enabled).toBe(true);
  });

  it("disabled endpoints are skipped by dispatch", async () => {
    const created = await createEndpoint(AUTH_A, {
      url: receiverUrl,
      secret: ENDPOINT_SECRET,
    });
    const endpointId = ((await created.json()) as any).endpoint.id as string;
    await app.request(`/v1/customer-webhooks/endpoints/${endpointId}/disable`, {
      method: "POST",
      headers: AUTH_A,
    });

    const dispatch = await customerWebhooks.dispatchToEndpoint({
      workspaceId: TEST_WORKSPACES.a,
      payload: { id: "evt_disabled", type: "call.completed" },
      eventType: "call.completed",
    });
    expect(dispatch.skipped).toBe(true);
  });
});
