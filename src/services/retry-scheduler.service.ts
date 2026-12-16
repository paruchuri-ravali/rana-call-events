import type { Logger } from "../helpers/logger.js";

import type { DatabaseSql } from "../db/client.js";
import { toLogError } from "../helpers/errors.js";

/**
 * Automatic retry scheduler.
 *
 * Periodically promotes due failed events (`next_retry_at <= now`, below the
 * max-attempts threshold) back to `received`, from where workers can claim
 * them again. Events at or beyond max attempts stay `failed` (dead-letter)
 * for manual replay.
 *
 * Concurrency: promotion is a single UPDATE whose candidate subquery uses
 * FOR UPDATE SKIP LOCKED, so concurrent scheduler processes can never
 * promote — or double-count — the same event.
 */

export interface RetrySchedulerOptions {
  maxAttempts?: number;
  batchSize?: number;
  intervalMs?: number;
  logger?: Logger;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
}

export interface PromoteDueRetriesResult {
  promoted: number;
  promotedIds: string[];
  /** Due events left failed because failure_count >= maxAttempts (DLQ). */
  exhaustedDue: number;
}

export function createRetryScheduler(
  sql: DatabaseSql,
  options: RetrySchedulerOptions = {},
) {
  const maxAttempts = options.maxAttempts ?? 5;
  const batchSize = options.batchSize ?? 50;
  const intervalMs = options.intervalMs ?? 30_000;
  const logger = options.logger;
  const now = options.now ?? (() => new Date());

  let timer: ReturnType<typeof setInterval> | undefined;
  let running = false;

  async function runOnce(): Promise<PromoteDueRetriesResult> {
    const nowIso = now().toISOString();

    // NOTE: a CTE is required here — Postgres ignores LIMIT inside an
    // IN-subquery carrying FOR UPDATE (verified empirically), which would
    // promote the whole due set instead of one batch.
    const promotedRows = await sql<{ id: string }[]>`
      WITH due AS (
        SELECT id
        FROM provider_events
        WHERE status = 'failed'
          AND next_retry_at IS NOT NULL
          AND next_retry_at <= ${nowIso}::timestamptz
          AND failure_count < ${maxAttempts}
        ORDER BY next_retry_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT ${batchSize}
      )
      UPDATE provider_events AS p
      SET
        status = 'received',
        next_retry_at = NULL,
        locked_until = NULL,
        updated_at = now()
      FROM due
      WHERE p.id = due.id
        AND p.status = 'failed'
      RETURNING p.id
    `;

    const [exhausted] = await sql<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM provider_events
      WHERE status = 'failed'
        AND next_retry_at IS NOT NULL
        AND next_retry_at <= ${nowIso}::timestamptz
        AND failure_count >= ${maxAttempts}
    `;

    const result: PromoteDueRetriesResult = {
      promoted: promotedRows.length,
      promotedIds: promotedRows.map((row) => row.id),
      exhaustedDue: exhausted?.count ?? 0,
    };

    if (result.promoted > 0 || result.exhaustedDue > 0) {
      logger?.info(
        {
          promoted: result.promoted,
          exhaustedDue: result.exhaustedDue,
          maxAttempts,
        },
        "retry_scheduler_run",
      );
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
            "retry_scheduler_run_failed",
          );
        })
        .finally(() => {
          running = false;
        });
    }, intervalMs);
    timer.unref?.();
    logger?.info(
      { intervalMs, maxAttempts, batchSize },
      "retry_scheduler_started",
    );
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  return { runOnce, start, stop };
}

export type RetryScheduler = ReturnType<typeof createRetryScheduler>;
