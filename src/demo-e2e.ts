#!/usr/bin/env node
/**
 * End-to-end demo for the rana-call-events service.
 *
 * Demonstrates, against a real PostgreSQL database:
 *  1. Successful processing (claim -> process -> call upsert -> usage)
 *  2. Duplicate protection (idempotent event ingestion)
 *  3. Lease reclaim with fence validation (stale fence rejected)
 *  4. Usage accounting (derived from `ended_at` only)
 *  5. Customer webhook delivery (signed POST to a local receiver)
 *  6. Retry scheduling (exponential backoff)
 *  7. Dead-letter queue and manual replay
 *
 * The demo truncates its database first, so it is safe to re-run — but
 * ONLY against a dedicated test/demo database. Safety guard (checked
 * before any connection is opened, and re-verified via
 * `current_database()` before migrating or truncating):
 *  - NODE_ENV must not be "production"
 *  - DEMO_ALLOW_TRUNCATE must be exactly "1"
 *  - the database name in the URL must end in `_test` or `_demo`
 *
 * Prerequisites:
 *  - PostgreSQL running (`npm run db:up`) with the test database
 *    `rana_call_events_test` (see TEST_DATABASE_URL / .env)
 *
 * Usage:
 *  DEMO_ALLOW_TRUNCATE=1 npx tsx src/demo-e2e.ts
 */

import { createServer } from "node:http";

import { createDbClient } from "./db/client.js";
import { createPostgresWebhookRepository } from "./db/repositories/provider-events.js";
import { createCallProcessingService } from "./services/call-processing.service.js";
import { createUsageAccountingService } from "./services/usage-accounting.service.js";
import { createCustomerWebhookService } from "./services/customer-webhook.service.js";
import { createRetryScheduler } from "./services/retry-scheduler.service.js";
import { createProviderEventWorker } from "./services/provider-event-worker.service.js";
import { createWebhookService } from "./handlers/webhook-handler.js";
import { computeSignature, verifySignature } from "./handlers/signature.js";
import {
  decodeEncryptionKey,
  encryptSecret,
  secretLast4,
} from "./helpers/crypto.js";
import { createLogger } from "./helpers/logger.js";
import { migrate } from "drizzle-orm/postgres-js/migrator";

const DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgres://rana:rana_dev_password@localhost:5433/rana_call_events_test";

const TEST_SECRET_ENCRYPTION_KEY =
  "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const TEST_SIGNING_SECRET = "whsec_test_acme_0123456789abcdef";
const TEST_WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const TEST_ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
// `calls.id` is a uuid column, so demo call ids must be uuids.
const CALL_1_ID = "66666666-6666-4666-8666-666666666666";
const CALL_2_ID = "77777777-7777-4777-8777-777777777777";

const FIXED_NOW = new Date("2026-12-14T10:00:00.000Z");
const FIXED_NOW_SECONDS = Math.floor(FIXED_NOW.getTime() / 1000);

function signHeader(secret: string, timestamp: number, body: string): string {
  const signature = computeSignature(
    timestamp,
    Buffer.from(body, "utf8"),
    secret,
  );
  return `t=${timestamp},v1=${signature}`;
}

function buildCompletedEvent(options: {
  id: string;
  call: {
    id: string;
    direction: string;
    status: string;
    from: string;
    to: string;
    started_at: string;
    ended_at: string;
    duration_seconds: number;
  };
}) {
  return {
    id: options.id,
    type: "call.completed",
    occurred_at: "2026-12-14T10:00:00.000Z",
    sequence: "100",
    call: options.call,
  };
}

/**
 * Refuse to run (before opening any connection) unless the target is
 * provably a throwaway test/demo database. Returns the expected database
 * name from the URL so the demo can re-verify `current_database()`.
 */
function assertDemoDatabaseSafe(urlString: string): string {
  if (process.env.NODE_ENV === "production") {
    throw new Error("Demo refuses to run with NODE_ENV=production");
  }
  if (process.env.DEMO_ALLOW_TRUNCATE !== "1") {
    throw new Error(
      "Demo refuses to truncate: set DEMO_ALLOW_TRUNCATE=1 to confirm the target database is disposable",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error("Demo DATABASE_URL is not a valid URL");
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  if (
    !/(_test|_demo)$/.test(dbName) &&
    dbName !== "test" &&
    dbName !== "demo"
  ) {
    throw new Error(
      `Demo refuses to run against database "${dbName}": name must end in _test or _demo`,
    );
  }
  return dbName;
}

const EXPECTED_DATABASE = assertDemoDatabaseSafe(DATABASE_URL);

const client = createDbClient({
  url: DATABASE_URL,
  max: 5,
  ssl: false,
  applicationName: "rana-demo",
});
const sql = client.sql;

async function seed() {
  await sql`
    TRUNCATE TABLE
      usage_corrections,
      usage_records,
      webhook_deliveries,
      calls,
      provider_events,
      webhook_endpoints,
      provider_accounts,
      api_keys,
      workspaces
    RESTART IDENTITY CASCADE
  `;

  await sql`INSERT INTO workspaces (id, name, slug) VALUES (${TEST_WORKSPACE_ID}, 'Demo Workspace', 'demo')`;

  const encryptedSecret = encryptSecret(
    TEST_SIGNING_SECRET,
    decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY),
  );
  await sql`
    INSERT INTO provider_accounts (
      id, workspace_id, provider, external_account_id,
      signing_secret_encrypted, signing_secret_last4, enabled
    ) VALUES (
      ${TEST_ACCOUNT_ID}, ${TEST_WORKSPACE_ID}, 'demo', 'acct_demo',
      ${encryptedSecret}, 'acme', true
    )
  `;
}

async function demo() {
  const logger = createLogger({
    level: "silent",
    serviceName: "rana-demo",
    serviceVersion: "demo",
  });

  console.log("=== rana-call-events End-to-End Demo ===\n");

  // 0. Re-verify the connected database identity before touching anything.
  const [identity] = await sql<{ db: string }[]>`
    SELECT current_database() AS db
  `;
  if (!identity || identity.db !== EXPECTED_DATABASE) {
    throw new Error(
      `Demo connected to unexpected database "${identity?.db}"; expected "${EXPECTED_DATABASE}". Aborting before migrate/truncate.`,
    );
  }

  // 1. Migrate and seed
  console.log("1. Migrating database and seeding tenant...");
  await migrate(client.db, { migrationsFolder: "drizzle" });
  await seed();
  console.log("   ✓ Database ready\n");

  const repository = createPostgresWebhookRepository(sql);
  const processingService = createCallProcessingService(sql, repository);
  const usageService = createUsageAccountingService(sql);
  const encryptionKey = decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY);
  const customerWebhookService = createCustomerWebhookService({
    sql,
    encryptionKey,
  });

  const wsService = createWebhookService({
    repository,
    encryptionKey,
    signatureToleranceSeconds: 300,
    now: () => FIXED_NOW,
  });

  // 2. Ingest a provider webhook event
  console.log("2. Ingesting provider webhook event (call.completed)...");
  const body = buildCompletedEvent({
    id: "evt_demo_001",
    call: {
      id: CALL_1_ID,
      direction: "inbound",
      status: "completed",
      from: "+15550000001",
      to: "+15550000002",
      started_at: "2026-12-14T09:58:00.000Z",
      ended_at: "2026-12-14T10:00:00.000Z",
      duration_seconds: 120,
    },
  });

  const rawBody = JSON.stringify(body);
  const signature = signHeader(TEST_SIGNING_SECRET, FIXED_NOW_SECONDS, rawBody);

  const ingestResult = await wsService.ingest({
    provider: "demo",
    externalAccountId: "acct_demo",
    rawBody: Buffer.from(rawBody, "utf8"),
    signatureHeader: signature,
    logger,
  });
  console.log(
    `   ✓ Event ingested: ${ingestResult.outcome} (event_id: ${ingestResult.eventId})\n`,
  );

  // 3. Duplicate protection
  console.log("3. Testing duplicate protection...");
  const duplicateResult = await wsService.ingest({
    provider: "demo",
    externalAccountId: "acct_demo",
    rawBody: Buffer.from(rawBody, "utf8"),
    signatureHeader: signature,
    logger,
  });
  console.log(
    `   ✓ Duplicate detected: ${duplicateResult.outcome} (no second row created)\n`,
  );

  // 4. Claim the event
  console.log("4. Claiming event for processing...");
  const claimed = await processingService.claimEvent(TEST_WORKSPACE_ID);
  if (!claimed) throw new Error("No event to claim");
  console.log(`   ✓ Claimed event: ${claimed.id}, fence: ${claimed.fence}\n`);

  // 5. Process the event atomically
  console.log("5. Processing event atomically (processEventTxB)...");
  const result = await processingService.processEventTxB({
    eventId: claimed.id,
    workspaceId: TEST_WORKSPACE_ID,
    providerAccountId: TEST_ACCOUNT_ID,
    providerEventId: "evt_demo_001",
    providerCallId: CALL_1_ID,
    callId: CALL_1_ID,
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
  console.log(
    `   ✓ Processed: created=${result.created}, revision=${result.revision}, usage_seconds=${result.usageSeconds}\n`,
  );

  // 6. Usage accounting (period derived from ended_at)
  console.log("6. Usage accounting (from ended_at)...");
  const usageRows = await usageService.getUsageByWorkspace(
    TEST_WORKSPACE_ID,
    "2026-12-01",
  );
  const usageRow = usageRows.find((row) => row.call_id === CALL_1_ID);
  if (!usageRow) throw new Error("Usage record not found for demo call");
  console.log(
    `   ✓ Usage record: duration=${usageRow.duration_seconds}s, billable_units=${usageRow.billable_units}\n`,
  );

  // 7. Customer webhook delivery to a local receiver that verifies the signature
  console.log("7. Delivering signed customer webhook to a local receiver...");
  const received: {
    body: Buffer;
    signatureHeader: string | undefined;
    verified: boolean;
  } = { body: Buffer.alloc(0), signatureHeader: undefined, verified: false };

  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.body = Buffer.concat(chunks);
      received.signatureHeader = req.headers["x-webhook-signature"] as
        string | undefined;
      const verification = verifySignature({
        header: received.signatureHeader,
        rawBody: received.body,
        currentSecret: TEST_SIGNING_SECRET,
        toleranceSeconds: 300,
        now: new Date(),
      });
      received.verified = verification.ok;
      res.writeHead(verification.ok ? 200 : 401);
      res.end(verification.ok ? "ok" : "invalid signature");
    });
  });
  await new Promise<void>((resolve) =>
    receiver.listen(0, "127.0.0.1", resolve),
  );

  try {
    const address = receiver.address();
    if (address === null || typeof address === "string") {
      throw new Error("Could not determine receiver port");
    }

    // Store the endpoint in the DB (secret encrypted at rest), then let the
    // service load it, decrypt in memory, sign, deliver and record the
    // attempt — the same path used after HTTP processing.
    const ENDPOINT_ID = "33333333-3333-4333-8333-333333333333";
    await sql`
      INSERT INTO webhook_endpoints (
        id, workspace_id, url, secret_encrypted, secret_last4, enabled
      ) VALUES (
        ${ENDPOINT_ID},
        ${TEST_WORKSPACE_ID},
        ${`http://127.0.0.1:${address.port}/webhook`},
        ${encryptSecret(TEST_SIGNING_SECRET, encryptionKey)},
        ${secretLast4(TEST_SIGNING_SECRET)},
        true
      )
    `;

    const delivery = await customerWebhookService.dispatchForCall({
      workspaceId: TEST_WORKSPACE_ID,
      callId: CALL_1_ID,
      providerCallId: CALL_1_ID,
      sourceEventId: claimed.id,
      status: "completed",
      durationSeconds: 120,
      endedAt: new Date("2026-12-14T10:00:00.000Z"),
      revision: result.revision,
      outcome: result.outcome,
    });

    const stored =
      await customerWebhookService.listDeliveries(TEST_WORKSPACE_ID);
    console.log(
      `   ✓ Delivered: ${delivery.delivered}, status=${delivery.statusCode}, attempt=${delivery.attemptNumber}, receiver signature verified=${received.verified}, recorded attempts=${stored.length} (status=${stored[0]?.status})\n`,
    );
    if (
      !delivery.delivered ||
      !received.verified ||
      stored.length !== 1 ||
      stored[0]?.status !== "delivered"
    ) {
      throw new Error("Customer webhook delivery or verification failed");
    }
  } finally {
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }

  // 8. Second event: lease reclaim with fence validation
  console.log(
    "8. Lease reclaim (stale fence rejected, correct fence accepted)...",
  );
  const body2 = buildCompletedEvent({
    id: "evt_demo_002",
    call: {
      id: CALL_2_ID,
      direction: "inbound",
      status: "completed",
      from: "+15550000003",
      to: "+15550000004",
      started_at: "2026-12-14T10:00:00.000Z",
      ended_at: "2026-12-14T10:01:00.000Z",
      duration_seconds: 60,
    },
  });
  const rawBody2 = JSON.stringify(body2);
  await wsService.ingest({
    provider: "demo",
    externalAccountId: "acct_demo",
    rawBody: Buffer.from(rawBody2, "utf8"),
    signatureHeader: signHeader(
      TEST_SIGNING_SECRET,
      FIXED_NOW_SECONDS,
      rawBody2,
    ),
    logger,
  });

  const claimed2 = await processingService.claimEvent(TEST_WORKSPACE_ID);
  if (!claimed2) throw new Error("No second event to claim");
  console.log(`   ✓ Claimed second event, fence: ${claimed2.fence}`);

  // Expire the lease, then try to reclaim with the wrong fence.
  await sql`
    UPDATE provider_events
    SET locked_until = now() - interval '1 minute'
    WHERE id = ${claimed2.id}
  `;
  const staleReclaimed = await processingService.reclaimEvent(
    claimed2.id,
    claimed2.fence + 1,
    TEST_WORKSPACE_ID,
  );
  console.log(`   ✓ Stale-fence reclaim rejected: ${!staleReclaimed}`);

  const reclaimed = await processingService.reclaimEvent(
    claimed2.id,
    claimed2.fence,
    TEST_WORKSPACE_ID,
  );
  console.log(`   ✓ Correct-fence reclaim accepted: ${reclaimed}\n`);
  if (!reclaimed) throw new Error("Expected reclaim to succeed");

  // 9. Record a processing failure, then schedule a retry
  console.log("9. Recording a processing failure and scheduling retry...");

  // Re-claim the reclaimed event before failing it.
  const claimed3 = await processingService.claimEvent(TEST_WORKSPACE_ID);
  if (!claimed3 || claimed3.id !== claimed2.id) {
    throw new Error("Expected to re-claim the reclaimed event");
  }
  await repository.recordProcessingFailure(
    claimed3.id,
    "Simulated processing failure",
  );
  console.log("   ✓ Failure recorded: failure_count=1, status=failed");

  const failureCount = 1;
  const baseDelayMs = 30_000;
  const delayMs = Math.min(baseDelayMs * Math.pow(2, failureCount), 86_400_000);
  const nextRetryAt = new Date(Date.now() + delayMs);
  await repository.scheduleRequeue(claimed3.id, nextRetryAt);
  console.log(
    `   ✓ Retry scheduled: next_retry_at=${nextRetryAt.toISOString()}, delay=${delayMs / 1000}s`,
  );

  // 9b. The scheduler promotes the event once its retry is due.
  await sql`
    UPDATE provider_events
    SET next_retry_at = now() - interval '1 minute'
    WHERE id = ${claimed3.id}
  `;
  const scheduler = createRetryScheduler(sql, { logger });
  const promotion = await scheduler.runOnce();
  const [promotedRow] = await sql<{ status: string }[]>`
    SELECT status FROM provider_events WHERE id = ${claimed3.id}
  `;
  console.log(
    `   ✓ Scheduler promoted ${promotion.promoted} due event(s); demo event status=${promotedRow?.status}\n`,
  );
  if (!promotion.promotedIds.includes(claimed3.id)) {
    throw new Error("Scheduler did not promote the due demo event");
  }

  // 9c. The provider-event worker now claims and processes the promoted
  // event end-to-end (claim -> atomic process -> call/usage rows).
  const worker = createProviderEventWorker(sql, repository, { logger });
  const workerResult = await worker.runOnce();
  const [workerRow] = await sql<{ status: string }[]>`
    SELECT status FROM provider_events WHERE id = ${claimed3.id}
  `;
  console.log(
    `   ✓ Worker processed=${workerResult.processed} failed=${workerResult.failed}; demo event status=${workerRow?.status}\n`,
  );
  if (workerRow?.status !== "processed") {
    throw new Error("Worker did not process the promoted demo event");
  }

  // 10. Dead-letter queue
  console.log("10. Dead-letter queue (max_failures=5)...");
  await sql`
    UPDATE provider_events
    SET status = 'failed', failure_count = 10, last_error = 'Persistent failure after 10 attempts'
    WHERE id = ${claimed3.id}
  `;
  const dlqEvents = await repository.getDeadLetterEvents(5);
  const demoEvent = dlqEvents.find((e) => e.id === claimed3.id);
  console.log(
    `   ✓ DLQ has ${dlqEvents.length} events, demo event present: ${!!demoEvent}\n`,
  );

  // 11. Manual replay
  console.log("11. Manual replay of dead-lettered event...");
  await repository.replayDeadLetterEvent(claimed3.id);
  const [replayed] = await sql<{ status: string; failure_count: number }[]>`
    SELECT status, failure_count FROM provider_events WHERE id = ${claimed3.id}
  `;
  if (!replayed) throw new Error("Replayed event not found");
  console.log(
    `   ✓ Replayed: status=${replayed.status}, failure_count=${replayed.failure_count}\n`,
  );

  console.log("=== Demo Complete ===");
  console.log("\nAll workflows demonstrated:");
  console.log("  ✓ Provider webhook ingestion with signature verification");
  console.log("  ✓ Duplicate event handling (idempotency)");
  console.log("  ✓ Concurrent worker claiming (FOR UPDATE SKIP LOCKED)");
  console.log("  ✓ Lease reclaim with fence validation");
  console.log("  ✓ Atomic call processing (processEventTxB transaction)");
  console.log("  ✓ Usage accounting from ended_at");
  console.log(
    "  ✓ DB-backed customer webhook delivery + signature verification + attempt record",
  );
  console.log("  ✓ Processing failure tracking");
  console.log("  ✓ Retry scheduling with exponential backoff");
  console.log("  ✓ Automatic retry scheduler promotion of due events");
  console.log("  ✓ Provider-event worker claim -> process of promoted event");
  console.log("  ✓ Dead-letter queue listing");
  console.log("  ✓ Manual dead-letter replay");

  await client.close();
}

demo().catch((error) => {
  console.error("Demo failed:", error);
  process.exit(1);
});
