import type { DatabaseSql } from "../db/client.js";
import type { WebhookRepository } from "../db/repositories/provider-events.js";

/**
 * Result of claiming a provider event.
 */
export interface ClaimEventResult {
  id: string;
  fence: number;
  payload: Record<string, unknown>;
  workspaceId?: string;
  providerAccountId?: string;
  providerEventId?: string;
  providerSequence?: string | null;
}

export type ProcessEventOutcome =
  "created" | "updated" | "unchanged" | "stale_ignored";

/**
 * Result of processing a single provider event within a transaction.
 */
export interface ProcessEventTxBResult {
  eventId: string;
  callId: string;
  created: boolean;
  updated: boolean;
  outcome: ProcessEventOutcome;
  usageSeconds: number | null;
  /** Ledger delta recorded in usage_corrections, or null when none was written. */
  correctionDelta: number | null;
  usageRecordId: string | null;
  revision: number;
}

/**
 * Input to processEventTxB: everything needed to atomically process one event.
 */
export interface ProcessEventTxBInput {
  eventId: string;
  workspaceId: string;
  providerAccountId: string;
  providerEventId: string;
  /** Provider's own call identifier (payload `call.id`). Defaults to `callId`. */
  providerCallId?: string;
  callId: string;
  direction: "inbound" | "outbound";
  status: "completed" | "failed" | "no_answer" | "busy" | "canceled";
  fromNumber: string;
  toNumber: string;
  startedAt: Date | null;
  endedAt: Date | null;
  durationSeconds: number | null;
  providerSequence: bigint | null;
  eventOccurredAt: Date;
  /**
   * Claim fence (attempt_count at claim time). When supplied, processing
   * only proceeds while the event still carries this fence — a worker whose
   * lease was reclaimed and re-claimed by someone else is rejected.
   */
  fence?: number;
}

function toBigInt(value: unknown): bigint {
  if (value === null || value === undefined) return 0n;
  return BigInt(String(value));
}

/**
 * Call processing service.
 *
 * Coordinates the claim -> process lifecycle of provider events.
 * All database operations go through the repository; this service
 * provides the transaction boundary for processEventTxB.
 *
 * Ordering rules (provider_sequence):
 *  - incoming < existing  -> stale: event is consumed (marked processed)
 *    but call state and usage are left untouched.
 *  - incoming = existing  -> applied only when payload fields materially
 *    differ (a provider correction reusing the sequence); identical
 *    payloads are no-ops. A second correction at the same sequence folds
 *    its delta into base_duration_seconds so the ledger invariant
 *    base + SUM(delta) = duration always holds.
 *  - incoming > existing  -> applied normally.
 *  - incoming missing     -> applied, existing sequence preserved; usage
 *    duration changes fold into base_duration_seconds (no ledger row,
 *    sequence unknown), preserving the same invariant.
 */
export function createCallProcessingService(
  sql: DatabaseSql,
  repository: WebhookRepository,
) {
  return {
    /**
     * Atomically claim a received event using FOR UPDATE SKIP LOCKED.
     * Increments attempt_count, sets a 30-second lease, returns event ID and fence.
     */
    async claimEvent(workspaceId: string): Promise<ClaimEventResult | null> {
      return await repository.claimEvent(workspaceId);
    },

    /**
     * Reclaim an expired processing event with precondition checks.
     * Rejects stale workers whose fence doesn't match attempt_count.
     */
    async reclaimEvent(
      eventId: string,
      oldFence: number,
      workspaceId?: string,
    ): Promise<boolean> {
      return await repository.reclaimEvent(eventId, oldFence, workspaceId);
    },

    /**
     * Process a claimed event atomically within a single PostgreSQL transaction.
     *
     * Lock order: provider_events -> calls -> usage_records.
     * Revision only increments on material changes.
     * Usage is derived from ended_at only, and duration changes after the
     * first accounting write a usage_corrections ledger entry in the same
     * transaction, so usage and event processing commit or roll back together.
     */
    async processEventTxB(
      input: ProcessEventTxBInput,
    ): Promise<ProcessEventTxBResult> {
      return await sql.begin(async (tx) => {
        // 1. Mark the event as processed (claim -> process transition).
        // Scoped by workspace: another tenant's event can never be consumed.
        const [eventRow] = await tx`
          UPDATE provider_events
          SET
            status = 'processed',
            processed_at = now(),
            updated_at = now()
          WHERE id = ${input.eventId}
            AND workspace_id = ${input.workspaceId}
            AND status = 'processing'
            ${input.fence !== undefined ? sql`AND attempt_count = ${input.fence}` : sql``}
          RETURNING id
        `;

        if (!eventRow) {
          throw new Error(`Event ${input.eventId} is not in processing state`);
        }

        const providerCallId = input.providerCallId ?? input.callId;
        const incomingSeq = input.providerSequence;

        // 2. Lock the existing call row (if any) for this provider call.
        const [existingCall] = await tx`
          SELECT id, provider_sequence, revision
          FROM calls
          WHERE provider_account_id = ${input.providerAccountId}
            AND provider_call_id = ${providerCallId}
          FOR UPDATE
        `;

        let actualCallId: string;
        let created = false;
        let updated = false;
        let outcome: ProcessEventOutcome;
        let revision = 1;

        if (!existingCall) {
          await tx`
            INSERT INTO calls (
              id,
              workspace_id,
              provider_account_id,
              provider_call_id,
              direction,
              status,
              from_number,
              to_number,
              started_at,
              ended_at,
              duration_seconds,
              provider_sequence,
              revision,
              last_event_id,
              created_at,
              updated_at
            )
            VALUES (
              ${input.callId},
              ${input.workspaceId},
              ${input.providerAccountId},
              ${providerCallId},
              ${input.direction},
              ${input.status},
              ${input.fromNumber},
              ${input.toNumber},
              ${input.startedAt ? input.startedAt.toISOString() : null},
              ${input.endedAt ? input.endedAt.toISOString() : null},
              ${input.durationSeconds ?? null},
              ${(incomingSeq ?? 0n).toString()},
              1,
              ${input.eventId},
              now(),
              now()
            )
          `;
          actualCallId = input.callId;
          created = true;
          outcome = "created";
          revision = 1;
        } else {
          actualCallId = existingCall.id;
          const existingSeq = toBigInt(existingCall.provider_sequence);
          revision = existingCall.revision;

          if (incomingSeq !== null && incomingSeq < existingSeq) {
            // Stale/out-of-order: consume the event, change nothing else.
            outcome = "stale_ignored";
          } else {
            const effectiveSeq = incomingSeq ?? existingSeq;
            const [updatedRow] = await tx`
              UPDATE calls
              SET
                status = ${input.status},
                from_number = ${input.fromNumber},
                to_number = ${input.toNumber},
                started_at = ${input.startedAt ? input.startedAt.toISOString() : null},
                ended_at = ${input.endedAt ? input.endedAt.toISOString() : null},
                duration_seconds = ${input.durationSeconds ?? null},
                provider_sequence = ${effectiveSeq.toString()},
                last_event_id = ${input.eventId},
                updated_at = now(),
                revision = calls.revision + 1
              WHERE id = ${actualCallId}
                AND (
                  calls.status IS DISTINCT FROM ${input.status}
                  OR calls.from_number IS DISTINCT FROM ${input.fromNumber}
                  OR calls.to_number IS DISTINCT FROM ${input.toNumber}
                  OR calls.started_at IS DISTINCT FROM ${input.startedAt ? input.startedAt.toISOString() : null}
                  OR calls.ended_at IS DISTINCT FROM ${input.endedAt ? input.endedAt.toISOString() : null}
                  OR calls.duration_seconds IS DISTINCT FROM ${input.durationSeconds ?? null}
                  OR calls.provider_sequence IS DISTINCT FROM ${effectiveSeq.toString()}
                )
              RETURNING revision
            `;

            if (updatedRow) {
              updated = true;
              revision = updatedRow.revision;
              outcome = "updated";
            } else {
              outcome = "unchanged";
            }
          }
        }

        // 3. Usage tracking from ended_at only, with correction ledger.
        let usageSeconds: number | null = null;
        let correctionDelta: number | null = null;
        let usageRecordId: string | null = null;

        if (
          (outcome === "created" || outcome === "updated") &&
          input.endedAt &&
          input.durationSeconds !== null
        ) {
          const period = new Date(input.endedAt);
          period.setUTCDate(1);
          period.setUTCHours(0, 0, 0, 0);
          const periodStr = period.toISOString().split("T")[0]!;
          const newDuration = input.durationSeconds;
          const newUnits = Math.ceil(newDuration / 60);

          const [existingUsage] = await tx`
            SELECT id, duration_seconds, base_duration_seconds, last_source_sequence
            FROM usage_records
            WHERE call_id = ${actualCallId}
            FOR UPDATE
          `;

          if (!existingUsage) {
            const [insertedUsage] = await tx`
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
                ${actualCallId},
                ${periodStr},
                ${newDuration},
                ${newDuration},
                ${newUnits},
                ${(incomingSeq ?? 0n).toString()},
                now(),
                now()
              )
              RETURNING id
            `;
            usageRecordId = insertedUsage?.id ?? null;
          } else {
            usageRecordId = existingUsage.id;
            const oldDuration: number = existingUsage.duration_seconds;
            const lastSeq = toBigInt(existingUsage.last_source_sequence);
            const delta = newDuration - oldDuration;

            if (delta === 0) {
              if (incomingSeq !== null && incomingSeq > lastSeq) {
                await tx`
                  UPDATE usage_records
                  SET last_source_sequence = ${incomingSeq.toString()},
                      updated_at = now()
                  WHERE id = ${existingUsage.id}
                `;
              }
            } else if (incomingSeq !== null) {
              const [existingCorrection] = await tx`
                SELECT id FROM usage_corrections
                WHERE usage_record_id = ${existingUsage.id}
                  AND source_sequence = ${incomingSeq.toString()}
              `;

              const newLastSeq = incomingSeq > lastSeq ? incomingSeq : lastSeq;

              if (existingCorrection) {
                // Ledger slot for this sequence is taken: fold the delta
                // into base_duration_seconds. Invariant preserved:
                // (base+delta) + SUM(existing deltas) = new duration.
                await tx`
                  UPDATE usage_records
                  SET duration_seconds = ${newDuration},
                      billable_units = ${newUnits},
                      base_duration_seconds = base_duration_seconds + ${delta},
                      last_source_sequence = ${newLastSeq.toString()},
                      updated_at = now()
                  WHERE id = ${existingUsage.id}
                `;
              } else {
                await tx`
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
                    ${existingUsage.id},
                    ${actualCallId},
                    ${input.eventId},
                    ${oldDuration},
                    ${newDuration},
                    ${incomingSeq.toString()},
                    'provider_correction',
                    NULL,
                    NULL,
                    now()
                  )
                `;
                correctionDelta = delta;
                await tx`
                  UPDATE usage_records
                  SET duration_seconds = ${newDuration},
                      billable_units = ${newUnits},
                      correction_count = correction_count + 1,
                      last_source_sequence = ${newLastSeq.toString()},
                      updated_at = now()
                  WHERE id = ${existingUsage.id}
                `;
              }
            } else {
              // No sequence to order/ledger by: fold delta into base.
              await tx`
                UPDATE usage_records
                SET duration_seconds = ${newDuration},
                    billable_units = ${newUnits},
                    base_duration_seconds = base_duration_seconds + ${delta},
                    updated_at = now()
                WHERE id = ${existingUsage.id}
              `;
            }
          }

          usageSeconds = newDuration;
        }

        return {
          eventId: input.eventId,
          callId: actualCallId,
          created,
          updated,
          outcome,
          usageSeconds,
          correctionDelta,
          usageRecordId,
          revision,
        };
      });
    },
  };
}
