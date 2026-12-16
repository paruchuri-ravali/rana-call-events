import { createHash } from "node:crypto";
import type { Logger } from "../helpers/logger.js";

import type { DatabaseSql } from "../db/client.js";
import type { WebhookRepository } from "../db/repositories/provider-events.js";
import { createCallProcessingService } from "./call-processing.service.js";
import { parseProviderEventPayload } from "../handlers/payload.js";
import { toLogError } from "../helpers/errors.js";
import { publishChange } from "./change-bus.js";

/**
 * Background provider-event worker.
 *
 * Each tick: (1) reclaim expired processing leases (crashed workers) using
 * their fence, (2) claim received events with FOR UPDATE SKIP LOCKED and
 * process them through the atomic `processEventTxB` service, passing the
 * claim fence so a stale worker can never overwrite newer state.
 *
 * Retry *scheduling* stays separate (retry-scheduler.service): on failure
 * the worker records the failure and sets next_retry_at with exponential
 * backoff; the scheduler later promotes due events back to `received`.
 * Multiple workers are safe: claiming and reclaiming are atomic, and the
 * fence check in processing rejects losers without recording a failure.
 */

export interface ProviderEventWorkerOptions {
  /** Restrict to one workspace; discovers all pending workspaces if unset. */
  workspaceId?: string;
  /** Max events claimed per runOnce tick (per workspace). */
  batchSize?: number;
  pollIntervalMs?: number;
  logger?: Logger;
  now?: () => Date;
  /** Optional customer-webhook dispatcher invoked after material processing. */
  customerWebhooks?: {
    dispatchForCall(input: any): Promise<any>;
  };
}

export interface ProviderWorkerRunResult {
  reclaimed: number;
  claimed: number;
  processed: number;
  failed: number;
  stale: number;
}

/**
 * Deterministic uuid for a provider call row, derived from the provider
 * account + provider call id. `calls.id` is a uuid column while provider
 * call ids are arbitrary strings; deriving (rather than generating) keeps
 * every event for the same call pointing at the same row.
 */
export function deriveCallUuid(
  providerAccountId: string,
  providerCallId: string,
): string {
  const hash = createHash("sha256")
    .update(`${providerAccountId}:${providerCallId}`, "utf8")
    .digest();
  hash[6] = (hash[6]! & 0x0f) | 0x50; // version 5
  hash[8] = (hash[8]! & 0x3f) | 0x80; // variant 10xx
  const hex = hash.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const DIRECTIONS = new Set(["inbound", "outbound"]);
const STATUSES = new Set([
  "completed",
  "failed",
  "no_answer",
  "busy",
  "canceled",
]);

export function createProviderEventWorker(
  sql: DatabaseSql,
  repository: WebhookRepository,
  options: ProviderEventWorkerOptions = {},
) {
  const processing = createCallProcessingService(sql, repository);
  const batchSize = options.batchSize ?? 10;
  const pollIntervalMs = options.pollIntervalMs ?? 1_000;
  const logger = options.logger;
  const now = options.now ?? (() => new Date());

  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;

  function retryDelayMs(failureCount: number): number {
    return Math.min(
      30_000 * Math.pow(2, Math.max(0, failureCount - 1)),
      86_400_000,
    );
  }

  async function reclaimExpired(workspaceId: string): Promise<number> {
    const expired = await repository.listExpiredProcessingEvents(
      workspaceId,
      batchSize,
    );
    let reclaimed = 0;
    for (const entry of expired) {
      if (await repository.reclaimEvent(entry.id, entry.fence, workspaceId)) {
        reclaimed += 1;
      }
    }
    return reclaimed;
  }

  async function processClaimed(
    claimed: Awaited<ReturnType<typeof processing.claimEvent>>,
    workspaceId: string,
  ): Promise<"processed" | "failed" | "stale"> {
    if (!claimed) return "failed";

    try {
      const validated = parseProviderEventPayload(claimed.payload);
      const call = validated.payload.call as Record<string, unknown>;

      const direction = call.direction;
      const status = call.status;
      if (typeof direction !== "string" || !DIRECTIONS.has(direction)) {
        throw new Error("event payload has invalid call.direction");
      }
      if (typeof status !== "string" || !STATUSES.has(status)) {
        throw new Error("event payload has invalid call.status");
      }
      if (typeof call.id !== "string" || !call.id) {
        throw new Error("event payload is missing call.id");
      }
      if (typeof call.from !== "string" || typeof call.to !== "string") {
        throw new Error("event payload is missing call from/to");
      }
      if (!claimed.providerAccountId) {
        throw new Error("claimed event is missing provider_account_id");
      }

      const result = await processing.processEventTxB({
        eventId: claimed.id,
        workspaceId,
        providerAccountId: claimed.providerAccountId,
        providerEventId: validated.providerEventId,
        providerCallId: call.id,
        callId: deriveCallUuid(claimed.providerAccountId, call.id),
        direction: direction as "inbound" | "outbound",
        status: status as
          "completed" | "failed" | "no_answer" | "busy" | "canceled",
        fromNumber: call.from,
        toNumber: call.to,
        startedAt:
          typeof call.started_at === "string"
            ? new Date(call.started_at)
            : null,
        endedAt:
          typeof call.ended_at === "string" ? new Date(call.ended_at) : null,
        durationSeconds:
          typeof call.duration_seconds === "number"
            ? call.duration_seconds
            : null,
        providerSequence: validated.providerSequence,
        eventOccurredAt: validated.occurredAt,
        fence: claimed.fence,
      });

      if (
        options.customerWebhooks &&
        (result.outcome === "created" || result.outcome === "updated")
      ) {
        try {
          await options.customerWebhooks.dispatchForCall({
            workspaceId,
            callId: result.callId,
            providerCallId: call.id,
            sourceEventId: claimed.id,
            status,
            durationSeconds:
              typeof call.duration_seconds === "number"
                ? call.duration_seconds
                : null,
            endedAt:
              typeof call.ended_at === "string"
                ? new Date(call.ended_at)
                : null,
            revision: result.revision,
            outcome: result.outcome,
          });
        } catch (error) {
          logger?.error(
            { err: toLogError(error), eventId: claimed.id },
            "provider_worker_customer_dispatch_failed",
          );
        }
      }

      return "processed";
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("not in processing state")
      ) {
        // Lost the lease race: another worker owns (or finished) this event.
        // Never record a failure against a processed/reclaimed event.
        logger?.warn(
          { eventId: claimed.id, fence: claimed.fence },
          "provider_worker_stale_fence_ignored",
        );
        return "stale";
      }

      const message =
        error instanceof Error
          ? error.message.slice(0, 500)
          : "provider event processing failed";
      logger?.error(
        { err: toLogError(error), eventId: claimed.id },
        "provider_worker_processing_failed",
      );
      await repository.recordProcessingFailure(
        claimed.id,
        message,
        workspaceId,
      );
      const failureCount =
        (await repository.getEventFailureCount(claimed.id, workspaceId))
          ?.failure_count ?? 1;
      await repository.scheduleRequeue(
        claimed.id,
        new Date(now().getTime() + retryDelayMs(failureCount)),
        workspaceId,
      );
      return "failed";
    }
  }

  async function runOnce(): Promise<ProviderWorkerRunResult> {
    const result: ProviderWorkerRunResult = {
      reclaimed: 0,
      claimed: 0,
      processed: 0,
      failed: 0,
      stale: 0,
    };

    const workspaces = options.workspaceId
      ? [options.workspaceId]
      : await repository.listWorkspacesWithPendingEvents();

    for (const workspaceId of workspaces) {
      result.reclaimed += await reclaimExpired(workspaceId);

      for (let i = 0; i < batchSize; i += 1) {
        const claimed = await processing.claimEvent(workspaceId);
        if (!claimed) break;
        result.claimed += 1;
        publishChange(workspaceId, "event_claimed");
        const outcome = await processClaimed(claimed, workspaceId);
        publishChange(workspaceId, `event_${outcome}`);
        if (outcome === "processed") result.processed += 1;
        else if (outcome === "failed") result.failed += 1;
        else result.stale += 1;
      }
    }

    if (result.claimed > 0 || result.reclaimed > 0) {
      logger?.info({ ...result }, "provider_worker_run");
    }

    return result;
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(() => {
      if (running) return;
      running = true;
      runOnce()
        .catch((error: unknown) => {
          logger?.error(
            { err: toLogError(error) },
            "provider_worker_run_failed",
          );
        })
        .finally(() => {
          running = false;
        });
    }, pollIntervalMs);
    timer.unref?.();
    logger?.info({ pollIntervalMs, batchSize }, "provider_worker_started");
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  return { runOnce, start, stop };
}

export type ProviderEventWorker = ReturnType<typeof createProviderEventWorker>;
