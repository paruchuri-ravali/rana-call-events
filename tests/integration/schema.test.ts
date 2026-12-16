import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { calls } from "../../src/db/schema/index.js";
import {
  createTestClient,
  expectConstraintViolation,
  insertCall,
  insertProviderEvent,
  insertUsageRecord,
  migrateTestDatabase,
  seedTenant,
  TEST_ACCOUNTS,
  TEST_WORKSPACES,
  truncateAll,
} from "../helpers/test-db.js";

const client = createTestClient();
const sql = client.sql;

const EVENTS = {
  a1: "e0000000-0000-4000-8000-000000000001",
  a2: "e0000000-0000-4000-8000-000000000002",
  b1: "e0000000-0000-4000-8000-000000000003",
} as const;

const CALLS = {
  a: "c0000000-0000-4000-8000-000000000001",
  b: "c0000000-0000-4000-8000-000000000002",
} as const;

const USAGE = {
  a: "f0000000-0000-4000-8000-000000000001",
} as const;

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme");
  await seedTenant(sql, TEST_WORKSPACES.b, TEST_ACCOUNTS.b, "globex");
});

afterAll(async () => {
  await client.close();
});

async function seedCallGraph(): Promise<void> {
  await insertProviderEvent(sql, {
    id: EVENTS.a1,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerEventId: "evt_a1",
  });
  await insertProviderEvent(sql, {
    id: EVENTS.a2,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerEventId: "evt_a2",
  });
  await insertCall(sql, {
    id: CALLS.a,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerCallId: "call_a",
    lastEventId: EVENTS.a1,
  });
  await insertUsageRecord(sql, {
    id: USAGE.a,
    workspaceId: TEST_WORKSPACES.a,
    callId: CALLS.a,
    baseDuration: 100,
    lastSequence: 10n,
  });
}

async function usageInvariantViolations() {
  return sql`
    SELECT u.id
    FROM usage_records u
    LEFT JOIN (
      SELECT usage_record_id, SUM(delta_seconds) AS total
      FROM usage_corrections
      GROUP BY usage_record_id
    ) c ON c.usage_record_id = u.id
    GROUP BY u.id, u.base_duration_seconds, u.duration_seconds
    HAVING u.base_duration_seconds + COALESCE(SUM(c.total), 0) <> u.duration_seconds
  `;
}

describe("provider event identity", () => {
  it("rejects the same provider event id twice for one account", async () => {
    const event = {
      id: EVENTS.a1,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_same",
    };

    await insertProviderEvent(sql, event);
    await expectConstraintViolation(
      insertProviderEvent(sql, { ...event, id: EVENTS.a2 }),
      "23505",
    );
  });

  it("allows the same provider event id for a different account", async () => {
    await insertProviderEvent(sql, {
      id: EVENTS.a1,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_shared",
    });
    await insertProviderEvent(sql, {
      id: EVENTS.b1,
      workspaceId: TEST_WORKSPACES.b,
      providerAccountId: TEST_ACCOUNTS.b,
      providerEventId: "evt_shared",
    });

    const [row] = await sql<{ count: string }[]>`
      SELECT count(*) AS count FROM provider_events WHERE provider_event_id = 'evt_shared'
    `;
    expect(row?.count).toBe("2");
  });

  it("rejects a processed event without processed_at", async () => {
    await expectConstraintViolation(
      sql`
        INSERT INTO provider_events (
          id, workspace_id, provider_account_id, provider_event_id, event_type,
          occurred_at, payload, signature_timestamp, status
        )
        VALUES (
          ${EVENTS.a1}, ${TEST_WORKSPACES.a}, ${TEST_ACCOUNTS.a}, 'evt_bad', 'call.completed',
          now(), '{}'::jsonb, now(), 'processed'
        )
      `,
      "23514",
    );
  });

  it("rejects a processing event without a lease", async () => {
    await expectConstraintViolation(
      sql`
        INSERT INTO provider_events (
          id, workspace_id, provider_account_id, provider_event_id, event_type,
          occurred_at, payload, signature_timestamp, status
        )
        VALUES (
          ${EVENTS.a1}, ${TEST_WORKSPACES.a}, ${TEST_ACCOUNTS.a}, 'evt_bad2', 'call.completed',
          now(), '{}'::jsonb, now(), 'processing'
        )
      `,
      "23514",
    );
  });
});

describe("call identity and ordering values", () => {
  it("rejects a duplicate provider call id within one account", async () => {
    await seedCallGraph();
    await expectConstraintViolation(
      insertCall(sql, {
        id: "c0000000-0000-4000-8000-000000000099",
        workspaceId: TEST_WORKSPACES.a,
        providerAccountId: TEST_ACCOUNTS.a,
        providerCallId: "call_a",
      }),
      "23505",
    );
  });

  it("allows the same provider call id under a different account", async () => {
    await insertCall(sql, {
      id: CALLS.a,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerCallId: "call_shared",
    });
    await insertCall(sql, {
      id: "c0000000-0000-4000-8000-000000000002",
      workspaceId: TEST_WORKSPACES.b,
      providerAccountId: TEST_ACCOUNTS.b,
      providerCallId: "call_shared",
    });
  });

  it("stores provider sequences as exact bigints", async () => {
    const huge = 9_007_199_254_740_993n;

    await insertCall(sql, {
      id: CALLS.a,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerCallId: "call_big",
      providerSequence: huge,
    });

    const [row] = await client.db
      .select({ sequence: calls.providerSequence })
      .from(calls)
      .where(eq(calls.id, CALLS.a));

    expect(row?.sequence).toBe(huge);
    expect(typeof row?.sequence).toBe("bigint");
  });

  it("rejects an invalid status, direction and time order", async () => {
    await expectConstraintViolation(
      sql`
        INSERT INTO calls (
          id, workspace_id, provider_account_id, provider_call_id,
          direction, status, from_number, to_number
        )
        VALUES (
          ${CALLS.a}, ${TEST_WORKSPACES.a}, ${TEST_ACCOUNTS.a}, 'call_bad',
          'sideways', 'completed', '+1555', '+1555'
        )
      `,
      "23514",
    );

    await expectConstraintViolation(
      sql`
        INSERT INTO calls (
          id, workspace_id, provider_account_id, provider_call_id,
          direction, status, from_number, to_number, started_at, ended_at
        )
        VALUES (
          ${CALLS.a}, ${TEST_WORKSPACES.a}, ${TEST_ACCOUNTS.a}, 'call_bad2',
          'inbound', 'completed', '+1555', '+1555', now(), now() - interval '1 minute'
        )
      `,
      "23514",
    );
  });
});

describe("workspace isolation", () => {
  it("rejects a call whose account belongs to another workspace", async () => {
    await expectConstraintViolation(
      insertCall(sql, {
        id: CALLS.a,
        workspaceId: TEST_WORKSPACES.a,
        providerAccountId: TEST_ACCOUNTS.b,
        providerCallId: "call_cross",
      }),
      "23503",
    );
  });

  it("rejects an event whose account belongs to another workspace", async () => {
    await expectConstraintViolation(
      insertProviderEvent(sql, {
        id: EVENTS.a1,
        workspaceId: TEST_WORKSPACES.a,
        providerAccountId: TEST_ACCOUNTS.b,
        providerEventId: "evt_cross",
      }),
      "23503",
    );
  });

  it("rejects a usage record for a call in another workspace", async () => {
    await insertCall(sql, {
      id: CALLS.a,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerCallId: "call_a",
    });

    await expectConstraintViolation(
      insertUsageRecord(sql, {
        id: USAGE.a,
        workspaceId: TEST_WORKSPACES.b,
        callId: CALLS.a,
        baseDuration: 10,
        lastSequence: 1n,
      }),
      "23503",
    );
  });

  it("rejects a call pointing at another workspace's event", async () => {
    await insertProviderEvent(sql, {
      id: EVENTS.b1,
      workspaceId: TEST_WORKSPACES.b,
      providerAccountId: TEST_ACCOUNTS.b,
      providerEventId: "evt_b1",
    });

    await expectConstraintViolation(
      insertCall(sql, {
        id: CALLS.a,
        workspaceId: TEST_WORKSPACES.a,
        providerAccountId: TEST_ACCOUNTS.a,
        providerCallId: "call_cross_event",
        lastEventId: EVENTS.b1,
      }),
      "23503",
    );
  });

  it("rejects corrections that reference another workspace's records", async () => {
    await seedCallGraph();
    await insertProviderEvent(sql, {
      id: EVENTS.b1,
      workspaceId: TEST_WORKSPACES.b,
      providerAccountId: TEST_ACCOUNTS.b,
      providerEventId: "evt_b1",
    });
    await insertCall(sql, {
      id: CALLS.b,
      workspaceId: TEST_WORKSPACES.b,
      providerAccountId: TEST_ACCOUNTS.b,
      providerCallId: "call_b",
    });

    // usage record from workspace B used with workspace A
    await expectConstraintViolation(
      sql`
        INSERT INTO usage_corrections (
          workspace_id, usage_record_id, call_id, source_event_id,
          old_duration_seconds, new_duration_seconds, source_sequence, reason
        )
        VALUES (
          ${TEST_WORKSPACES.b}, ${USAGE.a}, ${CALLS.a}, ${EVENTS.a2},
          100, 130, 20, 'late_terminal_event'
        )
      `,
      "23503",
    );

    // call from workspace B
    await expectConstraintViolation(
      sql`
        INSERT INTO usage_corrections (
          workspace_id, usage_record_id, call_id, source_event_id,
          old_duration_seconds, new_duration_seconds, source_sequence, reason
        )
        VALUES (
          ${TEST_WORKSPACES.a}, ${USAGE.a}, ${CALLS.b}, ${EVENTS.a2},
          100, 130, 20, 'late_terminal_event'
        )
      `,
      "23503",
    );

    // source event from workspace B
    await expectConstraintViolation(
      sql`
        INSERT INTO usage_corrections (
          workspace_id, usage_record_id, call_id, source_event_id,
          old_duration_seconds, new_duration_seconds, source_sequence, reason
        )
        VALUES (
          ${TEST_WORKSPACES.a}, ${USAGE.a}, ${CALLS.a}, ${EVENTS.b1},
          100, 130, 20, 'late_terminal_event'
        )
      `,
      "23503",
    );
  });

  it("rejects a correction with an unknown source event", async () => {
    await seedCallGraph();
    await expectConstraintViolation(
      sql`
        INSERT INTO usage_corrections (
          workspace_id, usage_record_id, call_id, source_event_id,
          old_duration_seconds, new_duration_seconds, source_sequence, reason
        )
        VALUES (
          ${TEST_WORKSPACES.a}, ${USAGE.a}, ${CALLS.a},
          '99999999-9999-4999-8999-999999999999',
          100, 130, 20, 'late_terminal_event'
        )
      `,
      "23503",
    );
  });
});

describe("constraint coverage", () => {
  it("gives every composite foreign key a matching parent unique index", async () => {
    // `calls(workspace_id, provider_account_id)` may only reference
    // `provider_accounts` if the target pair is unique; otherwise PostgreSQL
    // cannot enforce it and workspace isolation would silently degrade.
    const missing = await sql<
      { constraint: string; child: string; parent: string }[]
    >`
      SELECT
        c.conname AS constraint,
        c.conrelid::regclass::text AS child,
        c.confrelid::regclass::text AS parent
      FROM pg_constraint c
      WHERE c.contype = 'f'
        AND array_length(c.conkey, 1) > 1
        AND NOT EXISTS (
          SELECT 1
          FROM pg_index i
          WHERE i.indrelid = c.confrelid
            AND i.indisunique
            AND (
              SELECT array_agg(k::int ORDER BY k::int)
              FROM unnest(string_to_array(i.indkey::text, ' ')::int[]) AS k
            ) = (
              SELECT array_agg(k::int ORDER BY k::int)
              FROM unnest(c.confkey) AS k
            )
        )
    `;

    expect(missing).toEqual([]);
  });

  it("has updated_at triggers on every mutable table", async () => {
    const expected = [
      "api_keys",
      "calls",
      "provider_accounts",
      "provider_events",
      "usage_records",
      "webhook_endpoints",
      "workspaces",
    ];

    const rows = await sql<{ table_name: string }[]>`
      SELECT c.relname AS table_name
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      WHERE NOT t.tgisinternal
        AND t.tgname = 'trg_' || c.relname || '_updated_at'
      ORDER BY c.relname
    `;

    expect(rows.map((row) => row.table_name)).toEqual(expected);
  });

  it("declares the pending-event partial index", async () => {
    const [row] = await sql<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = 'ix_provider_events_pending'
    `;

    expect(row?.indexdef).toContain("WHERE");
    expect(row?.indexdef).toContain("processed");
  });
});

describe("failed event retry path", () => {
  it("lets a failed event be claimed again on the same row", async () => {
    await insertProviderEvent(sql, {
      id: EVENTS.a1,
      workspaceId: TEST_WORKSPACES.a,
      providerAccountId: TEST_ACCOUNTS.a,
      providerEventId: "evt_retry",
    });

    const [failed] = await sql<{ attempt_count: number; status: string }[]>`
      UPDATE provider_events
      SET status = 'failed', attempt_count = 1,
          last_error = 'provider timeout', locked_until = NULL
      WHERE id = ${EVENTS.a1}
      RETURNING status, attempt_count
    `;
    expect(failed?.status).toBe("failed");

    const [claimed] = await sql<{ attempt_count: number; status: string }[]>`
      UPDATE provider_events
      SET status = 'processing',
          attempt_count = attempt_count + 1,
          locked_until = now() + interval '1 minute',
          last_error = NULL
      WHERE id = ${EVENTS.a1} AND status = 'failed' AND processed_at IS NULL
      RETURNING status, attempt_count
    `;
    expect(claimed?.status).toBe("processing");
    expect(claimed?.attempt_count).toBe(2);

    // Processing succeeded. The failure path must not be able to overwrite it.
    await sql`
      UPDATE provider_events
      SET status = 'processed', processed_at = now(), locked_until = NULL
      WHERE id = ${EVENTS.a1} AND status = 'processing' AND attempt_count = 2
    `;

    const lateFailure = await sql`
      UPDATE provider_events
      SET status = 'failed', last_error = 'late failure'
      WHERE id = ${EVENTS.a1}
        AND status = 'processing'
        AND attempt_count = 2
        AND processed_at IS NULL
      RETURNING id
    `;
    expect(lateFailure).toHaveLength(0);

    const [row] = await sql<{ status: string; processed_at: Date | null }[]>`
      SELECT status, processed_at FROM provider_events WHERE id = ${EVENTS.a1}
    `;
    expect(row?.status).toBe("processed");
    expect(row?.processed_at).not.toBeNull();
  });
});

describe("transaction atomicity", () => {
  it("rolls back the correction, the canonical value and the counters together", async () => {
    await seedCallGraph();

    await expect(
      sql.begin(async (tx) => {
        await tx`
          INSERT INTO usage_corrections (
            workspace_id, usage_record_id, call_id, source_event_id,
            old_duration_seconds, new_duration_seconds, source_sequence, reason
          )
          VALUES (
            ${TEST_WORKSPACES.a}, ${USAGE.a}, ${CALLS.a}, ${EVENTS.a2},
            100, 130, 20, 'late_terminal_event'
          )
        `;
        await tx`
          UPDATE usage_records
          SET duration_seconds = 130, last_source_sequence = 20,
              correction_count = correction_count + 1
          WHERE id = ${USAGE.a}
        `;
        throw new Error("simulated processing failure");
      }),
    ).rejects.toThrow("simulated processing failure");

    const [corrections] = await sql<{ count: string }[]>`
      SELECT count(*) AS count FROM usage_corrections
    `;
    expect(corrections?.count).toBe("0");

    const usage = await currentUsage();
    expect(usage.duration).toBe(100);
    expect(usage.corrections).toBe(0);
    expect(BigInt(usage.sequence)).toBe(10n);
  });
});

describe("webhook endpoints", () => {
  it("rejects a malformed URL", async () => {
    await expectConstraintViolation(
      sql`
        INSERT INTO webhook_endpoints (workspace_id, url, secret_encrypted, secret_last4)
        VALUES (${TEST_WORKSPACES.a}, 'ftp://example.com', 'v1.x.x.x', '1234')
      `,
      "23514",
    );
  });

  it("rejects a plaintext endpoint secret", async () => {
    await expectConstraintViolation(
      sql`
        INSERT INTO webhook_endpoints (workspace_id, url, secret_encrypted, secret_last4)
        VALUES (${TEST_WORKSPACES.a}, 'https://example.com/hook', 'whsec_plaintext_value', '1234')
      `,
      "23514",
    );
  });

  it("rejects a plaintext provider signing secret", async () => {
    await expectConstraintViolation(
      sql`
        INSERT INTO provider_accounts (
          workspace_id, provider, external_account_id,
          signing_secret_encrypted, signing_secret_last4
        )
        VALUES (
          ${TEST_WORKSPACES.a}, 'demo', 'acct_plaintext',
          'whsec_plaintext_value', '1234'
        )
      `,
      "23514",
    );
  });

  it("allows one active endpoint per workspace, but keeps disabled history", async () => {
    const insert = (enabled: boolean) => sql`
      INSERT INTO webhook_endpoints (workspace_id, url, secret_encrypted, secret_last4, enabled)
      VALUES (${TEST_WORKSPACES.a}, 'https://example.com/hook', 'v1.x.x.x', '1234', ${enabled})
    `;

    await insert(true);
    await expectConstraintViolation(insert(true), "23505");
    await insert(false);
    await insert(false);
  });
});

describe("updated_at trigger", () => {
  it("advances updated_at on update, including raw SQL", async () => {
    const readTimes = async (): Promise<{
      created: number;
      updated: number;
    }> => {
      const [row] = await sql<{ created: number; updated: number }[]>`
        SELECT
          extract(epoch FROM created_at)::float8 AS created,
          extract(epoch FROM updated_at)::float8 AS updated
        FROM workspaces WHERE id = ${TEST_WORKSPACES.a}
      `;
      if (!row) throw new Error("workspace missing");

      return row;
    };

    const before = await readTimes();

    await sql`UPDATE workspaces SET name = 'Renamed' WHERE id = ${TEST_WORKSPACES.a}`;

    const after = await readTimes();

    expect(after.updated).toBeGreaterThan(before.updated);
    expect(after.created).toBe(before.created);
  });
});

describe("usage corrections", () => {
  it("computes delta as a generated column and preserves the invariant", async () => {
    await seedCallGraph();

    await sql`
      INSERT INTO usage_corrections (
        workspace_id, usage_record_id, call_id, source_event_id,
        old_duration_seconds, new_duration_seconds, source_sequence, reason
      )
      VALUES (
        ${TEST_WORKSPACES.a}, ${USAGE.a}, ${CALLS.a}, ${EVENTS.a2},
        100, 130, 20, 'late_terminal_event'
      )
    `;
    await sql`
      UPDATE usage_records
      SET duration_seconds = 130, billable_units = 3,
          last_source_sequence = 20, correction_count = 1
      WHERE id = ${USAGE.a}
    `;

    const [delta] = await sql<{ delta_seconds: number }[]>`
      SELECT delta_seconds FROM usage_corrections WHERE usage_record_id = ${USAGE.a}
    `;
    expect(delta?.delta_seconds).toBe(30);
    expect(await usageInvariantViolations()).toHaveLength(0);
  });

  it("rejects the same event or sequence twice", async () => {
    await seedCallGraph();

    const insertCorrection = (eventId: string, sequence: number) => sql`
      INSERT INTO usage_corrections (
        workspace_id, usage_record_id, call_id, source_event_id,
        old_duration_seconds, new_duration_seconds, source_sequence, reason
      )
      VALUES (
        ${TEST_WORKSPACES.a}, ${USAGE.a}, ${CALLS.a}, ${eventId},
        100, 130, ${sequence}, 'late_terminal_event'
      )
    `;

    await insertCorrection(EVENTS.a2, 20);
    await expectConstraintViolation(insertCorrection(EVENTS.a2, 20), "23505");
    await expectConstraintViolation(insertCorrection(EVENTS.a1, 20), "23505");

    const [count] = await sql<{ count: string }[]>`
      SELECT count(*) AS count FROM usage_corrections
    `;
    expect(count?.count).toBe("1");
  });

  it("rejects an unchanged duration", async () => {
    await seedCallGraph();
    await expectConstraintViolation(
      sql`
        INSERT INTO usage_corrections (
          workspace_id, usage_record_id, call_id, source_event_id,
          old_duration_seconds, new_duration_seconds, source_sequence, reason
        )
        VALUES (
          ${TEST_WORKSPACES.a}, ${USAGE.a}, ${CALLS.a}, ${EVENTS.a2},
          100, 100, 20, 'late_terminal_event'
        )
      `,
      "23514",
    );
  });
});

/**
 * Mirrors the agreed correction transaction: lock the canonical row, compare
 * the sequence, append history, then move the canonical value.
 */
async function applyCorrection(params: {
  usageRecordId: string;
  workspaceId: string;
  callId: string;
  eventId: string;
  sequence: bigint;
  newDuration: number;
  holdMs?: number;
}): Promise<"applied" | "stale" | "watermark"> {
  return sql.begin(async (tx) => {
    const [row] = await tx<
      { duration_seconds: number; last_source_sequence: string }[]
    >`
      SELECT duration_seconds, last_source_sequence
      FROM usage_records
      WHERE id = ${params.usageRecordId} AND workspace_id = ${params.workspaceId}
      FOR UPDATE
    `;

    if (!row) throw new Error("usage record not found");

    if (params.sequence <= BigInt(row.last_source_sequence)) return "stale";

    if (params.holdMs) {
      await tx`SELECT pg_sleep(${params.holdMs / 1000})`;
    }

    if (params.newDuration === row.duration_seconds) {
      await tx`
        UPDATE usage_records
        SET last_source_sequence = ${params.sequence}
        WHERE id = ${params.usageRecordId}
      `;
      return "watermark";
    }

    await tx`
      INSERT INTO usage_corrections (
        workspace_id, usage_record_id, call_id, source_event_id,
        old_duration_seconds, new_duration_seconds, source_sequence, reason
      )
      VALUES (
        ${params.workspaceId}, ${params.usageRecordId}, ${params.callId}, ${params.eventId},
        ${row.duration_seconds}, ${params.newDuration}, ${params.sequence}, 'late_terminal_event'
      )
      ON CONFLICT DO NOTHING
    `;

    await tx`
      UPDATE usage_records
      SET duration_seconds = ${params.newDuration},
          billable_units = ${Math.ceil(params.newDuration / 60)},
          last_source_sequence = ${params.sequence},
          correction_count = correction_count + 1
      WHERE id = ${params.usageRecordId} AND last_source_sequence < ${params.sequence}
    `;

    return "applied";
  });
}

async function currentUsage(): Promise<{
  duration: number;
  sequence: string;
  corrections: number;
}> {
  const [row] = await sql<
    {
      duration_seconds: number;
      last_source_sequence: string;
      correction_count: number;
    }[]
  >`
    SELECT duration_seconds, last_source_sequence, correction_count
    FROM usage_records WHERE id = ${USAGE.a}
  `;
  if (!row) throw new Error("usage record missing");

  return {
    duration: row.duration_seconds,
    sequence: row.last_source_sequence,
    corrections: row.correction_count,
  };
}

describe("concurrent usage corrections", () => {
  const lowerSequence = 20n;
  const higherSequence = 30n;

  it("ends on the highest sequence when the higher event starts first", async () => {
    await seedCallGraph();

    const results = await Promise.all([
      applyCorrection({
        usageRecordId: USAGE.a,
        workspaceId: TEST_WORKSPACES.a,
        callId: CALLS.a,
        eventId: EVENTS.a2,
        sequence: higherSequence,
        newDuration: 150,
        holdMs: 60,
      }),
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return applyCorrection({
          usageRecordId: USAGE.a,
          workspaceId: TEST_WORKSPACES.a,
          callId: CALLS.a,
          eventId: EVENTS.a1,
          sequence: lowerSequence,
          newDuration: 130,
        });
      })(),
    ]);

    expect(results[0]).toBe("applied");
    expect(results[1]).toBe("stale");

    const usage = await currentUsage();
    expect(usage.duration).toBe(150);
    expect(BigInt(usage.sequence)).toBe(higherSequence);
    expect(usage.corrections).toBe(1);
    expect(await usageInvariantViolations()).toHaveLength(0);
  });

  it("ends on the highest sequence when the lower event starts first", async () => {
    await seedCallGraph();

    const results = await Promise.all([
      applyCorrection({
        usageRecordId: USAGE.a,
        workspaceId: TEST_WORKSPACES.a,
        callId: CALLS.a,
        eventId: EVENTS.a1,
        sequence: lowerSequence,
        newDuration: 130,
        holdMs: 60,
      }),
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return applyCorrection({
          usageRecordId: USAGE.a,
          workspaceId: TEST_WORKSPACES.a,
          callId: CALLS.a,
          eventId: EVENTS.a2,
          sequence: higherSequence,
          newDuration: 150,
        });
      })(),
    ]);

    expect(results[0]).toBe("applied");
    expect(results[1]).toBe("applied");

    const usage = await currentUsage();
    expect(usage.duration).toBe(150);
    expect(BigInt(usage.sequence)).toBe(higherSequence);
    expect(usage.corrections).toBe(2);

    const [count] = await sql<{ count: string }[]>`
      SELECT count(*) AS count FROM usage_corrections WHERE usage_record_id = ${USAGE.a}
    `;
    expect(Number(count?.count)).toBe(usage.corrections);
    expect(await usageInvariantViolations()).toHaveLength(0);
  });

  it("applies a replayed event only once under concurrency", async () => {
    await seedCallGraph();

    const apply = (holdMs?: number) =>
      applyCorrection({
        usageRecordId: USAGE.a,
        workspaceId: TEST_WORKSPACES.a,
        callId: CALLS.a,
        eventId: EVENTS.a2,
        sequence: lowerSequence,
        newDuration: 130,
        ...(holdMs === undefined ? {} : { holdMs }),
      });

    const results = await Promise.all([
      apply(60),
      (async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        return apply();
      })(),
    ]);

    expect(results.filter((result) => result === "applied")).toHaveLength(1);
    expect(results.filter((result) => result === "stale")).toHaveLength(1);

    const usage = await currentUsage();
    expect(usage.duration).toBe(130);
    expect(usage.corrections).toBe(1);
    expect(await usageInvariantViolations()).toHaveLength(0);
  });
});
