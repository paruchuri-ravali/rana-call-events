import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createLogger } from "../../src/helpers/logger.js";
import { createRetryScheduler } from "../../src/services/retry-scheduler.service.js";
import {
  createTestClient,
  insertProviderEvent,
  migrateTestDatabase,
  seedTenant,
  TEST_ACCOUNTS,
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

let counter = 0;

async function seedFailedEvent(options: {
  failureCount?: number;
  /** Postgres interval text for next_retry_at (e.g. "-1 minute"), or null. */
  nextRetryIn?: string | null;
  workspaceId?: string;
  providerAccountId?: string;
}): Promise<string> {
  counter += 1;
  const id = `20000000-0000-4000-8000-${String(counter).padStart(12, "0")}`;
  const workspaceId = options.workspaceId ?? TEST_WORKSPACES.a;
  const providerAccountId = options.providerAccountId ?? TEST_ACCOUNTS.a;

  await insertProviderEvent(sql, {
    id,
    workspaceId,
    providerAccountId,
    providerEventId: `evt_sched_${counter}`,
  });

  const failureCount = options.failureCount ?? 1;
  if (options.nextRetryIn === null || options.nextRetryIn === undefined) {
    await sql`
      UPDATE provider_events
      SET status = 'failed', failure_count = ${failureCount}, next_retry_at = NULL
      WHERE id = ${id}
    `;
  } else {
    await sql`
      UPDATE provider_events
      SET status = 'failed',
          failure_count = ${failureCount},
          next_retry_at = now() + ${options.nextRetryIn}::interval
      WHERE id = ${id}
    `;
  }
  return id;
}

async function eventState(id: string) {
  const [row] = await sql<
    {
      status: string;
      failure_count: number;
      next_retry_at: string | null;
    }[]
  >`
    SELECT status, failure_count, next_retry_at
    FROM provider_events WHERE id = ${id}
  `;
  return row;
}

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
  counter = 0;
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    externalAccountId: "acct_acme_demo",
  });
});

afterAll(async () => {
  await client.close();
});

describe("retry scheduler", () => {
  it("promotes due failed events back to received and clears next_retry_at", async () => {
    const scheduler = createRetryScheduler(sql, { logger });
    const due = await seedFailedEvent({
      failureCount: 2,
      nextRetryIn: "-1 minute",
    });

    const result = await scheduler.runOnce();

    expect(result.promoted).toBe(1);
    expect(result.promotedIds).toEqual([due]);
    expect(await eventState(due)).toMatchObject({
      status: "received",
      failure_count: 2,
      next_retry_at: null,
    });
  });

  it("leaves future retries and null next_retry_at untouched", async () => {
    const scheduler = createRetryScheduler(sql, { logger });
    const future = await seedFailedEvent({ nextRetryIn: "+1 hour" });
    const noSchedule = await seedFailedEvent({ nextRetryIn: null });

    const result = await scheduler.runOnce();

    expect(result.promoted).toBe(0);
    expect((await eventState(future))?.status).toBe("failed");
    expect((await eventState(noSchedule))?.status).toBe("failed");
    expect((await eventState(future))?.next_retry_at).not.toBeNull();
  });

  it("does not promote exhausted retries (failure_count >= maxAttempts)", async () => {
    const scheduler = createRetryScheduler(sql, { logger, maxAttempts: 5 });
    const exhausted = await seedFailedEvent({
      failureCount: 5,
      nextRetryIn: "-1 minute",
    });

    const result = await scheduler.runOnce();

    expect(result.promoted).toBe(0);
    expect(result.exhaustedDue).toBe(1);
    expect((await eventState(exhausted))?.status).toBe("failed");
  });

  it("honours custom maxAttempts and batchSize", async () => {
    const scheduler = createRetryScheduler(sql, {
      logger,
      maxAttempts: 2,
      batchSize: 2,
    });
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await seedFailedEvent({ nextRetryIn: "-1 minute" }));
    }
    const exhausted = await seedFailedEvent({
      failureCount: 2,
      nextRetryIn: "-1 minute",
    });

    const first = await scheduler.runOnce();
    expect(first.promoted).toBe(2);

    const second = await scheduler.runOnce();
    expect(second.promoted).toBe(2);

    const third = await scheduler.runOnce();
    expect(third.promoted).toBe(1);
    expect(third.exhaustedDue).toBe(1);
    expect((await eventState(exhausted))?.status).toBe("failed");
    expect(ids).toHaveLength(5);
  });

  it("promotes each due event exactly once under concurrent workers", async () => {
    const scheduler = createRetryScheduler(sql, { logger, batchSize: 100 });
    const dueIds: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      dueIds.push(await seedFailedEvent({ nextRetryIn: "-1 minute" }));
    }

    const results = await Promise.all(
      Array.from({ length: 10 }, () => scheduler.runOnce()),
    );

    const totalPromoted = results.reduce((sum, r) => sum + r.promoted, 0);
    const allPromotedIds = results.flatMap((r) => r.promotedIds);
    expect(totalPromoted).toBe(20);
    expect(new Set(allPromotedIds).size).toBe(20);
    expect(new Set(allPromotedIds)).toEqual(new Set(dueIds));

    for (const id of dueIds) {
      expect((await eventState(id))?.status).toBe("received");
    }
  });

  it("start() ticks on its interval and stop() halts it", async () => {
    const scheduler = createRetryScheduler(sql, {
      logger,
      intervalMs: 50,
    });
    const due = await seedFailedEvent({ nextRetryIn: "-1 minute" });

    scheduler.start();
    try {
      await vi.waitFor(
        async () => {
          expect((await eventState(due))?.status).toBe("received");
        },
        { timeout: 3_000, interval: 50 },
      );
    } finally {
      scheduler.stop();
    }

    // After stop, a newly-due event is not promoted by this scheduler.
    const later = await seedFailedEvent({ nextRetryIn: "-1 minute" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect((await eventState(later))?.status).toBe("failed");
  });
});
