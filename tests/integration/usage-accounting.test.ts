import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createUsageAccountingService } from "../../src/services/usage-accounting.service.js";
import {
  createTestClient,
  insertCall,
  insertProviderEvent,
  insertUsageRecord,
  migrateTestDatabase,
  seedTenant,
  TEST_ACCOUNTS,
  TEST_WORKSPACES,
  truncateAll,
} from "../helpers/test-db.js";

const client = createTestClient(5);
const sql = client.sql;
const service = createUsageAccountingService(sql);

const CALL_ID = "66666666-6666-4666-8666-666666666666";
const USAGE_ID = "77777777-7777-4777-8777-777777777777";
const EVENT_ID = "88888888-8888-4888-8888-888888888888";

beforeAll(async () => {
  await migrateTestDatabase(client);
});

beforeEach(async () => {
  await truncateAll(sql);
  await seedTenant(sql, TEST_WORKSPACES.a, TEST_ACCOUNTS.a, "acme", {
    externalAccountId: "acct_acme_demo",
  });
  await insertCall(sql, {
    id: CALL_ID,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerCallId: "call_usage_test",
    durationSeconds: 120,
  });
  await insertProviderEvent(sql, {
    id: EVENT_ID,
    workspaceId: TEST_WORKSPACES.a,
    providerAccountId: TEST_ACCOUNTS.a,
    providerEventId: "evt_usage_test",
  });
});

afterAll(async () => {
  await client.close();
});

describe("usage accounting service", () => {
  it("recordUsage creates a record and is idempotent for unchanged values", async () => {
    const input = {
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      period: "2026-12-01",
      baseDurationSeconds: 120,
      durationSeconds: 120,
      billableUnits: 2,
      lastSourceSequence: 100n,
    };

    await service.recordUsage(input);
    await service.recordUsage(input);

    const [row] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count FROM usage_records WHERE call_id = ${CALL_ID}
    `;
    expect(row?.count).toBe(1);
  });

  it("recordUsage updates duration, units and sequence when they change", async () => {
    await service.recordUsage({
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      period: "2026-12-01",
      baseDurationSeconds: 120,
      durationSeconds: 120,
      billableUnits: 2,
      lastSourceSequence: 100n,
    });

    await service.recordUsage({
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      period: "2026-12-01",
      baseDurationSeconds: 120,
      durationSeconds: 180,
      billableUnits: 3,
      lastSourceSequence: 101n,
    });

    const [row] = await sql<
      { duration_seconds: number; billable_units: number }[]
    >`
      SELECT duration_seconds, billable_units
      FROM usage_records WHERE call_id = ${CALL_ID}
    `;
    expect(row).toMatchObject({ duration_seconds: 180, billable_units: 3 });
  });

  it("applyCorrection writes a correction row, adjusts totals and counts it", async () => {
    await insertUsageRecord(sql, {
      id: USAGE_ID,
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      baseDuration: 120,
      lastSequence: 100n,
    });

    const result = await service.applyCorrection({
      workspaceId: TEST_WORKSPACES.a,
      usageRecordId: USAGE_ID,
      callId: CALL_ID,
      sourceEventId: EVENT_ID,
      oldDurationSeconds: 120,
      newDurationSeconds: 180,
      sourceSequence: 101n,
      reason: "provider_correction",
      actor: "test",
    });

    expect(result).toMatchObject({
      usageRecordId: USAGE_ID,
      deltaSeconds: 60,
      oldDurationSeconds: 120,
      newDurationSeconds: 180,
    });

    const [usage] = await sql<
      {
        duration_seconds: number;
        billable_units: number;
        correction_count: number;
      }[]
    >`
      SELECT duration_seconds, billable_units, correction_count
      FROM usage_records WHERE id = ${USAGE_ID}
    `;
    expect(usage).toMatchObject({
      duration_seconds: 180,
      billable_units: 3,
      correction_count: 1,
    });

    const [correction] = await sql<{ reason: string; delta_seconds: number }[]>`
      SELECT reason, delta_seconds
      FROM usage_corrections WHERE id = ${result.correctionId}
    `;
    expect(correction).toMatchObject({
      reason: "provider_correction",
      delta_seconds: 60,
    });
  });

  it("applyCorrection rejects a usage record from another workspace", async () => {
    await insertUsageRecord(sql, {
      id: USAGE_ID,
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      baseDuration: 120,
      lastSequence: 100n,
    });

    await expect(
      service.applyCorrection({
        workspaceId: TEST_WORKSPACES.b,
        usageRecordId: USAGE_ID,
        callId: CALL_ID,
        sourceEventId: EVENT_ID,
        oldDurationSeconds: 120,
        newDurationSeconds: 180,
        sourceSequence: 101n,
        reason: "manual_adjustment",
      }),
    ).rejects.toThrow(/not found in workspace/);
  });

  it("getUsageByWorkspace returns an array, filtered by period when given", async () => {
    await insertUsageRecord(sql, {
      id: USAGE_ID,
      workspaceId: TEST_WORKSPACES.a,
      callId: CALL_ID,
      baseDuration: 120,
      lastSequence: 100n,
    });

    const all = await service.getUsageByWorkspace(TEST_WORKSPACES.a);
    expect(Array.isArray(all)).toBe(true);
    expect(all).toHaveLength(1);

    const december = await service.getUsageByWorkspace(
      TEST_WORKSPACES.a,
      "2026-12-01",
    );
    expect(december).toHaveLength(1);

    const november = await service.getUsageByWorkspace(
      TEST_WORKSPACES.a,
      "2026-11-01",
    );
    expect(november).toHaveLength(0);
  });
});
