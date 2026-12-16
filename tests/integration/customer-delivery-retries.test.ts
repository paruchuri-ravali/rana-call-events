import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCustomerWebhookService } from "../../src/services/customer-webhook.service.js";
import { verifySignature } from "../../src/handlers/signature.js";
import { decodeEncryptionKey, secretLast4 } from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
import {
  createTestClient,
  encryptTestSecret,
  insertCall,
  insertProviderEvent,
  migrateTestDatabase,
  seedTenant,
  TEST_ACCOUNTS,
  TEST_SECRET_ENCRYPTION_KEY,
  TEST_WORKSPACES,
  truncateAll,
} from "../helpers/test-db.js";

const client = createTestClient(10);
const sql = client.sql;

const logger = createLogger({
  level: "silent",
  serviceName: "rana-call-events",
  serviceVersion: "test",
});

const FIXED_START = new Date("2026-12-14T10:00:00.000Z");
let nowRef = FIXED_START;

const service = createCustomerWebhookService({
  sql,
  encryptionKey: decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
  logger,
  now: () => nowRef,
  deliveryRetry: { maxAttempts: 3, baseDelayMs: 1_000, claimLeaseMs: 60_000 },
});

const ENDPOINT_SECRET = "whsec_retry_endpoint_secret_012345";
const ENDPOINT_ID = "33333333-3333-4333-8333-333333333333";
const CALL_ID = "66666666-6666-4666-8666-666666666666";
const SOURCE_EVENT_ID = "44444444-4444-4444-8444-444444444444";

let server: Server;
let receiverUrl = "";
let nextStatus = 200;
let requestCount = 0;
let verifiedCount = 0;

beforeAll(async () => {
  await migrateTestDatabase(client);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requestCount += 1;
      const ok = verifySignature({
        header: req.headers["x-webhook-signature"] as string | undefined,
        rawBody: Buffer.concat(chunks),
        currentSecret: ENDPOINT_SECRET,
        toleranceSeconds: 300,
        now: new Date(),
      }).ok;
      if (ok) verifiedCount += 1;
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
  nowRef = FIXED_START;
  nextStatus = 200;
  requestCount = 0;
  verifiedCount = 0;
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    externalAccountId: "acct_acme_demo",
  });
  await insertCall(sql, {
    id: CALL_ID,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerCallId: "call_retry_test",
  });
  await insertProviderEvent(sql, {
    id: SOURCE_EVENT_ID,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerEventId: "evt_retry_source",
  });
  await sql`
    INSERT INTO webhook_endpoints (
      id, workspace_id, url, secret_encrypted, secret_last4, enabled
    ) VALUES (
      ${ENDPOINT_ID}, ${TEST_WORKSPACES.a}, ${receiverUrl},
      ${encryptTestSecret(ENDPOINT_SECRET)}, ${secretLast4(ENDPOINT_SECRET)}, true
    )
  `;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await client.close();
});

async function dispatchFailing() {
  nextStatus = 500;
  return service.dispatchToEndpoint({
    workspaceId: TEST_WORKSPACES.a,
    payload: { id: SOURCE_EVENT_ID, type: "call.completed" },
    eventType: "call.completed",
    sourceEventId: SOURCE_EVENT_ID,
    callId: CALL_ID,
  });
}

async function deliveryRows() {
  return sql<
    {
      status: string;
      attempt_number: number;
      next_retry_at: string | null;
      response_status: number | null;
    }[]
  >`
    SELECT status, attempt_number, next_retry_at, response_status
    FROM webhook_deliveries
    ORDER BY attempt_number ASC
  `;
}

describe("automatic customer delivery retries", () => {
  it("schedules the first retry with the base exponential backoff", async () => {
    const result = await dispatchFailing();

    expect(result).toMatchObject({
      delivered: false,
      status: "failed",
      attemptNumber: 1,
    });
    expect(result.nextRetryAt).toBe(
      new Date(FIXED_START.getTime() + 1_000).toISOString(),
    );

    const rows = await deliveryRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "failed", attempt_number: 1 });
    expect(new Date(rows[0]!.next_retry_at!).getTime()).toBe(
      FIXED_START.getTime() + 1_000,
    );
  });

  it("processDueDeliveries delivers a due retry and records the new attempt", async () => {
    const first = await dispatchFailing();
    expect(first.status).toBe("failed");

    // Not yet due at the same instant.
    const early = await service.processDueDeliveries();
    expect(early.claimed).toBe(0);

    nowRef = new Date(FIXED_START.getTime() + 2_000);
    nextStatus = 200;
    const result = await service.processDueDeliveries();

    expect(result).toEqual({
      claimed: 1,
      delivered: 1,
      failed: 0,
      deadLettered: 0,
    });
    expect(requestCount).toBe(2);
    expect(verifiedCount).toBe(2);

    const rows = await deliveryRows();
    expect(rows.map((r) => [r.status, r.attempt_number])).toEqual([
      ["failed", 1],
      ["delivered", 2],
    ]);
    expect(rows[1]?.next_retry_at).toBeNull();
  });

  it("concurrent processDueDeliveries workers claim each due delivery once", async () => {
    await dispatchFailing();
    await sql`
      UPDATE webhook_deliveries
      SET next_retry_at = ${new Date(FIXED_START.getTime() - 1_000).toISOString()}::timestamptz
    `;
    nextStatus = 200;

    const results = await Promise.all(
      Array.from({ length: 5 }, () => service.processDueDeliveries()),
    );

    const totalClaimed = results.reduce((sum, r) => sum + r.claimed, 0);
    expect(totalClaimed).toBe(1);
    // Exactly one retry HTTP request beyond the initial failed attempt.
    expect(requestCount).toBe(2);

    const rows = await deliveryRows();
    expect(rows.map((r) => r.status)).toEqual(["failed", "delivered"]);
  });

  it("dead-letters after maxAttempts and stops auto-retrying", async () => {
    await dispatchFailing(); // attempt 1

    // Attempt 2 (due after +1s backoff).
    nowRef = new Date(FIXED_START.getTime() + 10_000);
    let result = await service.processDueDeliveries();
    expect(result).toMatchObject({ claimed: 1, failed: 1, deadLettered: 0 });
    let rows = await deliveryRows();
    expect(rows[1]).toMatchObject({ status: "failed", attempt_number: 2 });
    // Backoff doubled: +2s from the retry instant.
    expect(new Date(rows[1]!.next_retry_at!).getTime()).toBe(
      nowRef.getTime() + 2_000,
    );

    // Attempt 3 reaches maxAttempts=3 -> dead_letter.
    nowRef = new Date(nowRef.getTime() + 10_000);
    result = await service.processDueDeliveries();
    expect(result).toMatchObject({
      claimed: 1,
      delivered: 0,
      failed: 0,
      deadLettered: 1,
    });

    rows = await deliveryRows();
    expect(rows.map((r) => r.status)).toEqual([
      "failed",
      "failed",
      "dead_letter",
    ]);
    expect(rows[2]?.next_retry_at).toBeNull();

    // No further automatic attempts.
    const requestsBefore = requestCount;
    const after = await service.processDueDeliveries();
    expect(after.claimed).toBe(0);
    expect(requestCount).toBe(requestsBefore);
  });

  it("retryDelivery on a dead_letter is a no-op; replayDelivery re-attempts it", async () => {
    await dispatchFailing();
    nowRef = new Date(FIXED_START.getTime() + 10_000);
    await service.processDueDeliveries();
    nowRef = new Date(nowRef.getTime() + 10_000);
    const exhausted = await service.processDueDeliveries();
    expect(exhausted.deadLettered).toBe(1);

    const rows = await deliveryRows();
    const deadIdQuery = await sql<{ id: string }[]>`
      SELECT id FROM webhook_deliveries WHERE status = 'dead_letter'
    `;
    const deadId = deadIdQuery[0]!.id;
    expect(rows).toHaveLength(3);

    const requestsBefore = requestCount;
    const retry = await service.retryDelivery(TEST_WORKSPACES.a, deadId);
    expect(retry).toMatchObject({ delivered: false, deadLettered: true });
    expect(requestCount).toBe(requestsBefore);

    nextStatus = 200;
    const replayed = await service.replayDelivery(TEST_WORKSPACES.a, deadId);
    expect(replayed).toMatchObject({
      delivered: true,
      attemptNumber: 4,
      status: "delivered",
    });
    expect(requestCount).toBe(requestsBefore + 1);
  });
});
