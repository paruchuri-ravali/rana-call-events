import type { DatabaseSql } from "../db/client.js";

/**
 * Input for recording or correcting a usage record.
 */
export interface UsageRecordInput {
  workspaceId: string;
  callId: string;
  period: string; // YYYY-MM-DD (first day of month)
  baseDurationSeconds: number;
  durationSeconds: number;
  billableUnits: number;
  lastSourceSequence: bigint;
}

/**
 * Input for creating a usage correction.
 */
export interface UsageCorrectionInput {
  workspaceId: string;
  usageRecordId: string;
  callId: string;
  sourceEventId: string;
  oldDurationSeconds: number;
  newDurationSeconds: number;
  sourceSequence: bigint;
  reason: "late_terminal_event" | "provider_correction" | "manual_adjustment";
  actor?: string;
  note?: string;
}

/**
 * Result of applying a late event correction to usage.
 */
export interface UsageCorrectionResult {
  correctionId: string;
  usageRecordId: string;
  deltaSeconds: number;
  oldDurationSeconds: number;
  newDurationSeconds: number;
}

/**
 * Workspace usage accounting service.
 *
 * Coordinates usage_records and usage_corrections tables.
 * All writes are scoped by workspace_id for tenant isolation.
 */
export function createUsageAccountingService(sql: DatabaseSql) {
  return {
    /**
     * Create or update a usage record for a call.
     * Usage is derived from the call's ended_at period and duration.
     */
    async recordUsage(input: UsageRecordInput): Promise<void> {
      await sql`
        INSERT INTO usage_records (
          id,
          workspace_id,
          call_id,
          period,
          base_duration_seconds,
          duration_seconds,
          billable_units,
          last_source_sequence,
          created_at,
          updated_at
        )
        VALUES (
          gen_random_uuid(),
          ${input.workspaceId},
          ${input.callId},
          ${input.period},
          ${input.baseDurationSeconds},
          ${input.durationSeconds},
          ${input.billableUnits},
          ${input.lastSourceSequence.toString()},
          now(),
          now()
        )
        ON CONFLICT (call_id) DO UPDATE
        SET
          duration_seconds = EXCLUDED.duration_seconds,
          billable_units = EXCLUDED.billable_units,
          last_source_sequence = EXCLUDED.last_source_sequence,
          updated_at = now()
        WHERE usage_records.duration_seconds IS DISTINCT FROM EXCLUDED.duration_seconds
           OR usage_records.billable_units IS DISTINCT FROM EXCLUDED.billable_units
           OR usage_records.last_source_sequence IS DISTINCT FROM EXCLUDED.last_source_sequence
      `;
    },

    /**
     * Apply a correction to an existing usage record.
     * Creates a usage_corrections row and updates the usage record totals.
     */
    async applyCorrection(
      input: UsageCorrectionInput,
    ): Promise<UsageCorrectionResult> {
      return await sql.begin(async (tx) => {
        // Lock the usage record for update
        const [usageRow] = await tx<{ id: string; duration_seconds: number }[]>`
          SELECT id, duration_seconds
          FROM usage_records
          WHERE id = ${input.usageRecordId}
            AND workspace_id = ${input.workspaceId}
          FOR UPDATE
        `;

        if (!usageRow) {
          throw new Error(
            `Usage record ${input.usageRecordId} not found in workspace ${input.workspaceId}`,
          );
        }

        const oldDuration = usageRow.duration_seconds;
        const delta = input.newDurationSeconds - oldDuration;

        // Insert the correction record
        const [correction] = await tx<{ id: string }[]>`
          INSERT INTO usage_corrections (
            id,
            workspace_id,
            usage_record_id,
            call_id,
            source_event_id,
            old_duration_seconds,
            new_duration_seconds,
            source_sequence,
            reason,
            actor,
            note,
            created_at
          )
          VALUES (
            gen_random_uuid(),
            ${input.workspaceId},
            ${input.usageRecordId},
            ${input.callId},
            ${input.sourceEventId},
            ${oldDuration},
            ${input.newDurationSeconds},
            ${input.sourceSequence.toString()},
            ${input.reason},
            ${input.actor ?? null},
            ${input.note ?? null},
            now()
          )
          RETURNING id
        `;

        if (!correction) {
          throw new Error("Failed to create usage correction record");
        }

        // Update the usage record totals
        await tx`
          UPDATE usage_records
          SET
            duration_seconds = usage_records.duration_seconds + ${delta},
            billable_units = ${Math.ceil((usageRow.duration_seconds + delta) / 60)},
            correction_count = usage_records.correction_count + 1,
            updated_at = now()
          WHERE id = ${input.usageRecordId}
        `;

        return {
          correctionId: correction.id,
          usageRecordId: input.usageRecordId,
          deltaSeconds: delta,
          oldDurationSeconds: oldDuration,
          newDurationSeconds: input.newDurationSeconds,
        };
      });
    },

    /**
     * Query usage records for a workspace within a period.
     */
    async getUsageByWorkspace(workspaceId: string, period?: string) {
      if (period) {
        const rows = await sql<
          {
            id: string;
            call_id: string;
            duration_seconds: number;
            billable_units: number;
          }[]
        >`
          SELECT id, call_id, duration_seconds, billable_units
          FROM usage_records
          WHERE workspace_id = ${workspaceId}
            AND period = ${period}
        `;
        return rows;
      }

      const rows = await sql<
        {
          id: string;
          call_id: string;
          period: string;
          duration_seconds: number;
          billable_units: number;
        }[]
      >`
        SELECT id, call_id, period, duration_seconds, billable_units
        FROM usage_records
        WHERE workspace_id = ${workspaceId}
        ORDER BY period DESC
      `;
      return rows;
    },
  };
}
