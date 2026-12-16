import type { Context } from "hono";

import { Errors } from "../helpers/errors.js";
import type { AppEnv } from "../types.ts";

/**
 * Handler for retry, DLQ, and replay operations on provider events.
 *
 * Thin HTTP layer: extracts parameters, calls repositories,
 * returns responses. The workspace always comes from the authenticated
 * API key (set by middleware), never from the request — so one tenant
 * cannot read or mutate another tenant's failed events.
 */
export class RetryHandler {
  constructor(private repository: any) {}

  private workspaceId(c: Context<AppEnv>): string {
    const workspaceId = c.get("workspaceId");
    if (!workspaceId) throw Errors.unauthorized("Invalid API key");
    return workspaceId;
  }

  private async requireEvent(
    c: Context<AppEnv>,
    eventId: string,
  ): Promise<{ failure_count: number }> {
    const row = await this.repository.getEventFailureCount(
      eventId,
      this.workspaceId(c),
    );
    if (!row) throw Errors.notFound("Provider event not found");
    return row;
  }

  /**
   * POST /v1/events/:eventId/fail - Record a processing failure.
   *
   * Increments failure_count, sets last_error, transitions to 'failed'.
   */
  fail = async (c: Context<AppEnv>) => {
    const eventId = c.req.param("eventId");
    if (!eventId) return c.json({ error: "missing event_id" }, 400);
    const body = await c.req.json<{ error_message?: string }>().catch(() => ({
      error_message: undefined,
    }));

    await this.requireEvent(c, eventId);
    await this.repository.recordProcessingFailure(
      eventId,
      body.error_message ?? "Processing failed",
      this.workspaceId(c),
    );

    return c.json({ status: "failed", event_id: eventId }, 200);
  };

  /**
   * POST /v1/events/:eventId/retry - Schedule a retry with exponential backoff.
   *
   * Calculates next_retry_at using exponential backoff: base * 2^failure_count.
   */
  retry = async (c: Context<AppEnv>) => {
    const eventId = c.req.param("eventId");
    if (!eventId) return c.json({ error: "missing event_id" }, 400);

    const row = await this.requireEvent(c, eventId);
    const failureCount = row.failure_count;

    // Exponential backoff: 30s * 2^failureCount, capped at 24 hours
    const baseDelayMs = 30_000;
    const delayMs = Math.min(
      baseDelayMs * Math.pow(2, failureCount),
      86_400_000,
    );
    const nextRetryAt = new Date(Date.now() + delayMs);

    await this.repository.scheduleRequeue(
      eventId,
      nextRetryAt,
      this.workspaceId(c),
    );

    return c.json(
      {
        status: "retry_scheduled",
        event_id: eventId,
        failure_count: failureCount + 1,
        next_retry_at: nextRetryAt.toISOString(),
      },
      200,
    );
  };

  /**
   * GET /v1/dlq - List dead-lettered events (max failures exceeded).
   *
   * Scoped to the authenticated workspace; a `workspace_id` query value is
   * ignored.
   */
  dlq = async (c: Context<AppEnv>) => {
    const maxFailures = Number(c.req.query("max_failures") ?? "5");

    const events = await this.repository.getDeadLetterEvents(
      maxFailures,
      this.workspaceId(c),
    );

    return c.json(
      {
        status: "ok",
        count: events.length,
        events: events.map((e: any) => ({
          event_id: e.id,
          provider_event_id: e.provider_event_id,
          provider_call_id: e.provider_call_id ?? null,
          failure_count: e.failure_count,
          next_retry_at: e.next_retry_at?.toISOString() ?? null,
          last_error: e.last_error,
          created_at: e.created_at?.toISOString() ?? null,
        })),
      },
      200,
    );
  };

  /**
   * POST /v1/dlq/:eventId/replay - Manually replay a dead-lettered event.
   *
   * Resets status to 'received', clears failure_count and next_retry_at.
   */
  replay = async (c: Context<AppEnv>) => {
    const eventId = c.req.param("eventId");
    if (!eventId) return c.json({ error: "missing event_id" }, 400);

    await this.requireEvent(c, eventId);
    await this.repository.replayDeadLetterEvent(eventId, this.workspaceId(c));

    return c.json({ status: "replayed", event_id: eventId }, 200);
  };
}
