import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createCallProcessingService } from "../../src/services/call-processing.service.js";
import {
  createProviderEventWorker,
  deriveCallUuid,
} from "../../src/services/provider-event-worker.service.js";
import { parseProviderEventPayload } from "../../src/handlers/payload.js";
import { createLogger } from "../../src/helpers/logger.js";
import {
  createTestClient,
  insertProviderEvent,
  migrateTestDatabase,
  seedTenant,
  TEST_ACCOUNTS,
  TEST_WORKSPACES,
  truncateAll,
} from "../helpers/test-db.js";
import { buildCompletedEvent } from "../helpers/webhook.js";

const client = createTestClient(10);
const sql = client.sql;
const repository = createPostgresWebhookRepository(sql);
const processing = createCallProcessingService(sql, repository);

const logger = createLogger({
  level: "silent",
  serviceName: "rana-call-events",
  serviceVersion: "test",
});

function makeWorker(options: { batchSize?: number } = {}) {
  return createProviderEventWorker(sql, repository, { logger, ...options });
}

/** Seed a received event through the real repository write path. */
async function seedReceivedEvent(
  providerEventId: string,
  callId: string,
  durationSeconds = 120,
  sequence = "100",
): Promise<string> {
  const validated = parseProviderEventPayload(
    buildCompletedEvent({
      id: providerEventId,
      sequence,
      call: { id: callId, duration_seconds: durationSeconds },
    }),
  );
  const result = await repository.recordEvent({
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerEventId,
    occurredAt: validated.occurredAt,
    providerSequence: validated.providerSequence,
    payload: validated.payload,
    signatureTimestamp: new Date("2026-12-14T10:00:00.000Z"),
  });
  expect(result.outcome).toBe("accepted");
  return (result as { eventId: string }).eventId;
}

async function eventRow(id: string) {
  const [row] = await sql<
    {
      status: string;
      attempt_count: number;
      failure_count: number;
      next_retry_at: string | null;
      processed_at: string | null;
    }[]
  >`
    SELECT status, attempt_count, failure_count, next_retry_at, processed_at
    FROM provider_events WHERE id = ${id}
  `;
  return row;
}

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    externalAccountId: "acct_acme_demo",
  });
});

afterAll(async () => {
  await client.close();
});

describe("provider event worker", () => {
  it("claims and processes a received event end-to-end", async () => {
    const eventId = await seedReceivedEvent("evt_w_1", "call_w_1");
    const worker = makeWorker();

    const result = await worker.runOnce();

    expect(result).toMatchObject({ claimed: 1, processed: 1, failed: 0 });

    const event = await eventRow(eventId);
    expect(event?.status).toBe("processed");
    expect(event?.processed_at).not.toBeNull();

    const derivedId = deriveCallUuid(TEST_ACCOUNTS.a, "call_w_1");
    const [call] = await sql<
      { provider_call_id: string; duration_seconds: number; revision: number }[]
    >`
      SELECT provider_call_id, duration_seconds, revision
      FROM calls WHERE id = ${derivedId}
    `;
    expect(call).toMatchObject({
      provider_call_id: "call_w_1",
      duration_seconds: 120,
      revision: 1,
    });

    const [usage] = await sql<{ duration_seconds: number }[]>`
      SELECT duration_seconds FROM usage_records WHERE call_id = ${derivedId}
    `;
    expect(usage?.duration_seconds).toBe(120);
  });

  it("processes each event exactly once across concurrent workers", async () => {
    const eventIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      eventIds.push(
        await seedReceivedEvent(`evt_w_conc_${i}`, `call_w_conc_${i}`),
      );
    }

    const workers = Array.from({ length: 5 }, () => makeWorker());
    const results = await Promise.all(workers.map((w) => w.runOnce()));

    const totalProcessed = results.reduce((s, r) => s + r.processed, 0);
    const totalClaimed = results.reduce((s, r) => s + r.claimed, 0);
    expect(totalClaimed).toBe(10);
    expect(totalProcessed).toBe(10);

    const [countRow] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM calls
    `;
    expect(countRow?.count).toBe(10);

    for (const id of eventIds) {
      expect((await eventRow(id))?.status).toBe("processed");
    }
  });

  it("recovers events left processing by a crashed worker (expired lease)", async () => {
    const eventId = await seedReceivedEvent("evt_w_crash", "call_w_crash");

    // Simulate a crashed worker: claimed (fence 1) then lease expired.
    const crashedClaim = await processing.claimEvent(TEST_WORKSPACES.a);
    expect(crashedClaim?.id).toBe(eventId);
    await sql`
      UPDATE provider_events
      SET locked_until = now() - interval '1 minute'
      WHERE id = ${eventId}
    `;

    const worker = makeWorker();
    const result = await worker.runOnce();

    expect(result.reclaimed).toBe(1);
    expect(result.processed).toBe(1);

    const event = await eventRow(eventId);
    expect(event?.status).toBe("processed");
    // fence: crashed claim (1) + worker claim after reclaim (2)
    expect(event?.attempt_count).toBe(2);
  });

  it("rejects processing with a stale fence after reclaim + re-claim", async () => {
    const eventId = await seedReceivedEvent("evt_w_fence", "call_w_fence");

    const firstClaim = await processing.claimEvent(TEST_WORKSPACES.a);
    expect(firstClaim?.fence).toBe(1);
    await sql`
      UPDATE provider_events
      SET locked_until = now() - interval '1 minute'
      WHERE id = ${eventId}
    `;

    const reclaimed = await repository.reclaimEvent(
      eventId,
      firstClaim!.fence,
      TEST_WORKSPACES.a,
    );
    expect(reclaimed).toBe(true);

    const secondClaim = await processing.claimEvent(TEST_WORKSPACES.a);
    expect(secondClaim?.fence).toBe(2);

    const baseInput = {
      eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_w_fence",
      providerCallId: "call_w_fence",
      callId: deriveCallUuid(TEST_ACCOUNTS.a, "call_w_fence"),
      direction: "inbound" as const,
      status: "completed" as const,
      fromNumber: "+15550000001",
      toNumber: "+15550000002",
      startedAt: new Date("2026-12-14T09:58:00.000Z"),
      endedAt: new Date("2026-12-14T10:00:00.000Z"),
      durationSeconds: 120,
      providerSequence: 100n,
      eventOccurredAt: new Date("2026-12-14T10:00:00.000Z"),
    };

    // Stale worker (fence 1) is rejected and records no failure.
    await expect(
      processing.processEventTxB({ ...baseInput, fence: firstClaim!.fence }),
    ).rejects.toThrow("not in processing state");

    const ok = await processing.processEventTxB({
      ...baseInput,
      fence: secondClaim!.fence,
    });
    expect(ok.outcome).toBe("created");

    const event = await eventRow(eventId);
    expect(event).toMatchObject({ status: "processed", failure_count: 0 });
  });

  it("records a failure and schedules backoff for a malformed payload", async () => {
    const eventId = "55555555-5555-4555-8555-555555555555";
    await insertProviderEvent(sql, {
      id: eventId,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_w_bad",
    });

    const worker = makeWorker();
    const result = await worker.runOnce();

    expect(result).toMatchObject({ claimed: 1, processed: 0, failed: 1 });

    const event = await eventRow(eventId);
    expect(event?.status).toBe("failed");
    expect(event?.failure_count).toBe(1);
    expect(event?.next_retry_at).not.toBeNull();
    expect(new Date(event!.next_retry_at!).getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

  it("start() polls and processes new events until stop()", async () => {
    const worker = createProviderEventWorker(sql, repository, {
      logger,
      pollIntervalMs: 50,
    });
    worker.start();
    try {
      const eventId = await seedReceivedEvent("evt_w_live", "call_w_live");
      await vi.waitFor(
        async () => {
          expect((await eventRow(eventId))?.status).toBe("processed");
        },
        { timeout: 3_000, interval: 50 },
      );
    } finally {
      worker.stop();
    }
  });

  it("deriveCallUuid is deterministic, uuid-shaped and call-specific", () => {
    const a = deriveCallUuid(TEST_ACCOUNTS.a, "call_x");
    const b = deriveCallUuid(TEST_ACCOUNTS.a, "call_x");
    const c = deriveCallUuid(TEST_ACCOUNTS.a, "call_y");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
