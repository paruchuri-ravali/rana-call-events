import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createCallProcessingService } from "../../src/services/call-processing.service.js";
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
const repository = createPostgresWebhookRepository(sql);
const service = createCallProcessingService(sql, repository);

const CALL_ID = "66666666-6666-4666-8666-666666666666";
const ENDED_AT = new Date("2026-12-14T10:00:00.000Z");
const STARTED_AT = new Date("2026-12-14T09:58:00.000Z");

let eventCounter = 0;

/** Insert a fresh provider event directly in `processing` state. */
async function seedProcessingEvent(
  providerEventId: string,
  sequence: string | null,
): Promise<string> {
  eventCounter += 1;
  const id = `10000000-0000-4000-8000-${String(eventCounter).padStart(12, "0")}`;
  await insertProviderEvent(sql, {
    id,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerEventId,
  });
  await sql`
    UPDATE provider_events
    SET status = 'processing',
        attempt_count = 1,
        locked_until = now() + interval '30 seconds',
        provider_sequence = ${sequence}::bigint
    WHERE id = ${id}
  `;
  return id;
}

function processInput(
  eventId: string,
  providerEventId: string,
  sequence: bigint | null,
  durationSeconds: number,
) {
  return {
    eventId,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerEventId,
    providerCallId: CALL_ID,
    callId: CALL_ID,
    direction: "inbound" as const,
    status: "completed" as const,
    fromNumber: "+15550000001",
    toNumber: "+15550000002",
    startedAt: STARTED_AT,
    endedAt: ENDED_AT,
    durationSeconds,
    providerSequence: sequence,
    eventOccurredAt: ENDED_AT,
  };
}

async function callState() {
  const [row] = await sql<
    {
      duration_seconds: number | null;
      provider_sequence: string;
      revision: number;
    }[]
  >`
    SELECT duration_seconds, provider_sequence, revision
    FROM calls WHERE id = ${CALL_ID}
  `;
  return row;
}

async function usageInvariant() {
  const [row] = await sql<
    {
      base_duration_seconds: number;
      duration_seconds: number;
      correction_count: number;
      sum_delta: number;
      corrections: number;
    }[]
  >`
    SELECT
      ur.base_duration_seconds,
      ur.duration_seconds,
      ur.correction_count,
      COALESCE(SUM(uc.delta_seconds), 0)::int AS sum_delta,
      count(uc.id)::int AS corrections
    FROM usage_records ur
    LEFT JOIN usage_corrections uc ON uc.usage_record_id = ur.id
    WHERE ur.call_id = ${CALL_ID}
    GROUP BY ur.id, ur.base_duration_seconds, ur.duration_seconds, ur.correction_count
  `;
  return row;
}

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
  eventCounter = 0;
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    externalAccountId: "acct_acme_demo",
  });
});

afterAll(async () => {
  await client.close();
});

describe("provider_sequence ordering", () => {
  it("creates state at seq 100, ignores an older event wholesale", async () => {
    const e1 = await seedProcessingEvent("evt_ord_1", "100");
    const created = await service.processEventTxB(
      processInput(e1, "evt_ord_1", 100n, 120),
    );
    expect(created.outcome).toBe("created");

    const e2 = await seedProcessingEvent("evt_ord_old", "90");
    const stale = await service.processEventTxB(
      processInput(e2, "evt_ord_old", 90n, 999),
    );

    expect(stale.outcome).toBe("stale_ignored");
    expect(stale.created).toBe(false);
    expect(stale.updated).toBe(false);
    expect(stale.usageSeconds).toBeNull();
    expect(stale.correctionDelta).toBeNull();

    // The stale event itself is still consumed...
    const [eventRow] = await sql<{ status: string }[]>`
      SELECT status FROM provider_events WHERE id = ${e2}
    `;
    expect(eventRow?.status).toBe("processed");

    // ...but call and usage state are untouched.
    expect(await callState()).toMatchObject({
      duration_seconds: 120,
      provider_sequence: "100",
      revision: 1,
    });
    const usage = await usageInvariant();
    expect(usage).toMatchObject({
      base_duration_seconds: 120,
      duration_seconds: 120,
      sum_delta: 0,
      corrections: 0,
    });
    expect(usage!.base_duration_seconds + usage!.sum_delta).toBe(
      usage!.duration_seconds,
    );
  });

  it("treats an equal sequence with identical payload as a no-op", async () => {
    const e1 = await seedProcessingEvent("evt_eq_1", "100");
    await service.processEventTxB(processInput(e1, "evt_eq_1", 100n, 120));

    const e2 = await seedProcessingEvent("evt_eq_dup", "100");
    const result = await service.processEventTxB(
      processInput(e2, "evt_eq_dup", 100n, 120),
    );

    expect(result.outcome).toBe("unchanged");
    expect(result.revision).toBe(1);
    expect((await callState())?.revision).toBe(1);
  });

  it("applies an equal-sequence material change as a provider correction", async () => {
    const e1 = await seedProcessingEvent("evt_eqc_1", "100");
    await service.processEventTxB(processInput(e1, "evt_eqc_1", 100n, 120));

    const e2 = await seedProcessingEvent("evt_eqc_2", "100");
    const result = await service.processEventTxB(
      processInput(e2, "evt_eqc_2", 100n, 180),
    );

    expect(result.outcome).toBe("updated");
    expect(result.correctionDelta).toBe(60);

    const usage = await usageInvariant();
    expect(usage).toMatchObject({
      base_duration_seconds: 120,
      duration_seconds: 180,
      correction_count: 1,
      sum_delta: 60,
      corrections: 1,
    });
    expect(usage!.base_duration_seconds + usage!.sum_delta).toBe(
      usage!.duration_seconds,
    );
  });

  it("folds a second correction at the same sequence into base, keeping the invariant", async () => {
    const e1 = await seedProcessingEvent("evt_dupc_1", "100");
    await service.processEventTxB(processInput(e1, "evt_dupc_1", 100n, 120));

    const e2 = await seedProcessingEvent("evt_dupc_2", "101");
    const first = await service.processEventTxB(
      processInput(e2, "evt_dupc_2", 101n, 240),
    );
    expect(first.correctionDelta).toBe(120);

    // Same sequence 101 again with a further duration change: the ledger
    // slot (record, 101) is taken, so the delta folds into base instead of
    // writing a duplicate correction or violating the unique constraint.
    const e3 = await seedProcessingEvent("evt_dupc_3", "101");
    const second = await service.processEventTxB(
      processInput(e3, "evt_dupc_3", 101n, 300),
    );
    expect(second.outcome).toBe("updated");
    expect(second.correctionDelta).toBeNull();

    const usage = await usageInvariant();
    expect(usage).toMatchObject({
      base_duration_seconds: 180,
      duration_seconds: 300,
      correction_count: 1,
      sum_delta: 120,
      corrections: 1,
    });
    expect(usage!.base_duration_seconds + usage!.sum_delta).toBe(
      usage!.duration_seconds,
    );
  });

  it("applies a missing-sequence event without overwriting the stored sequence", async () => {
    const e1 = await seedProcessingEvent("evt_noseq_1", "100");
    await service.processEventTxB(processInput(e1, "evt_noseq_1", 100n, 120));

    const e2 = await seedProcessingEvent("evt_noseq_2", null);
    const result = await service.processEventTxB(
      processInput(e2, "evt_noseq_2", null, 150),
    );

    expect(result.outcome).toBe("updated");
    // No ledger row is possible without a sequence; the delta folds into
    // base_duration_seconds so base + SUM(delta) = duration still holds.
    expect(result.correctionDelta).toBeNull();

    expect(await callState()).toMatchObject({
      duration_seconds: 150,
      provider_sequence: "100",
    });
    const usage = await usageInvariant();
    expect(usage).toMatchObject({
      base_duration_seconds: 150,
      duration_seconds: 150,
      sum_delta: 0,
      corrections: 0,
    });
    expect(usage!.base_duration_seconds + usage!.sum_delta).toBe(
      usage!.duration_seconds,
    );
  });

  it("rolls back the whole transaction when processing fails mid-way", async () => {
    const e1 = await seedProcessingEvent("evt_rb_1", "100");
    await service.processEventTxB(processInput(e1, "evt_rb_1", 100n, 120));

    const e2 = await seedProcessingEvent("evt_rb_bad", "101");
    await expect(
      service.processEventTxB(processInput(e2, "evt_rb_bad", 101n, -5)),
    ).rejects.toThrow();

    // Event was not marked processed, call and usage are unchanged.
    const [eventRow] = await sql<{ status: string }[]>`
      SELECT status FROM provider_events WHERE id = ${e2}
    `;
    expect(eventRow?.status).toBe("processing");
    expect(await callState()).toMatchObject({
      duration_seconds: 120,
      provider_sequence: "100",
    });
    const usage = await usageInvariant();
    expect(usage?.duration_seconds).toBe(120);
  });
});
