import type { Context } from "hono";

import type { ProcessEventTxBInput } from "../services/call-processing.service.js";
import { createCallProcessingService } from "../services/call-processing.service.js";
import type { AppEnv } from "../types.ts";

/**
 * Handler for claim/reclaim/process lifecycle of provider events.
 *
 * Thin HTTP layer: extracts parameters, validates input, calls services,
 * returns responses. No database queries or business logic here.
 */
export class CallProcessingHandler {
  constructor(
    private sql: any,
    private repository: any,
    private customerWebhooks?: any,
  ) {}

  /**
   * POST /v1/events/claim - Atomically claim a received event.
   *
   * Uses FOR UPDATE SKIP LOCKED to ensure only one worker claims each event.
   * Increments attempt_count, sets a 30-second lease, returns event ID and fence.
   */
  claim = async (c: Context<AppEnv>) => {
    // Workspace comes from the authenticated API key, never the body.
    const workspaceId = c.get("workspaceId");
    if (!workspaceId) return c.json({ error: "unauthorized" }, 401);

    const service = createCallProcessingService(this.sql, this.repository);
    const claimed = await service.claimEvent(workspaceId);

    if (!claimed) {
      return c.body(null, 204);
    }

    return c.json(
      {
        status: "claimed",
        event_id: claimed.id,
        fence: claimed.fence,
        payload: claimed.payload,
      },
      200,
    );
  };

  /**
   * POST /v1/events/:eventId/reclaim - Reclaim an expired processing event.
   *
   * Precondition: event must be processing with expired lease and matching fence.
   * Rejects stale workers whose fence doesn't match.
   */
  reclaim = async (c: Context<AppEnv>) => {
    const eventId = c.req.param("eventId");
    if (!eventId) return c.json({ error: "missing event_id" }, 400);
    const workspaceId = c.get("workspaceId");
    if (!workspaceId) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json<{ fence: number }>();
    const fence = body.fence ?? 0;

    const service = createCallProcessingService(this.sql, this.repository);
    const reclaimed = await service.reclaimEvent(eventId, fence, workspaceId);

    if (!reclaimed) {
      return c.json(
        {
          status: "not_reclaimable",
          reason: "event not processing, lease not expired, or stale fence",
        },
        409,
      );
    }

    return c.json({ status: "reclaimed", event_id: eventId }, 200);
  };

  /**
   * POST /v1/events/:eventId/process - Process a claimed event atomically.
   *
   * Full PostgreSQL transaction: call upsert, status transitions,
   * usage tracking from ended_at, revision only on material changes.
   */
  process = async (c: Context<AppEnv>) => {
    const eventId = c.req.param("eventId");
    if (!eventId) return c.json({ error: "missing event_id" }, 400);
    const workspaceId = c.get("workspaceId");
    if (!workspaceId) return c.json({ error: "unauthorized" }, 401);
    const body = await c.req.json<{
      // Accepted for backwards compatibility but IGNORED: the workspace is
      // resolved from the API key above.
      workspace_id?: string;
      provider_account_id: string;
      provider_event_id: string;
      provider_call_id?: string;
      call_id: string;
      direction: "inbound" | "outbound";
      status: "completed" | "failed" | "no_answer" | "busy" | "canceled";
      from_number: string;
      to_number: string;
      started_at?: string | null;
      ended_at?: string | null;
      duration_seconds?: number | null;
      provider_sequence?: string | null;
      event_occurred_at?: string;
      fence?: number;
    }>();

    const service = createCallProcessingService(this.sql, this.repository);
    const input: ProcessEventTxBInput = {
      eventId,
      workspaceId,
      providerAccountId: body.provider_account_id,
      providerEventId: body.provider_event_id,
      providerCallId: body.provider_call_id,
      callId: body.call_id,
      direction: body.direction,
      status: body.status,
      fromNumber: body.from_number,
      toNumber: body.to_number,
      startedAt: body.started_at ? new Date(body.started_at) : null,
      endedAt: body.ended_at ? new Date(body.ended_at) : null,
      durationSeconds: body.duration_seconds ?? null,
      providerSequence: body.provider_sequence
        ? BigInt(body.provider_sequence)
        : null,
      eventOccurredAt: body.event_occurred_at
        ? new Date(body.event_occurred_at)
        : new Date(),
      fence: body.fence,
    };

    let result;
    try {
      result = await service.processEventTxB(input);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("not in processing state")
      ) {
        return c.json(
          {
            status: "conflict",
            reason:
              "event is not in processing state for this workspace (not claimed, already processed, or belongs to another workspace)",
          },
          409,
        );
      }
      throw error;
    }

    // Dispatch the customer webhook only for material processing outcomes.
    // Processing has already committed, so a delivery failure is reported
    // in the response and recorded as an attempt — it never rolls back.
    let customerWebhook: unknown;
    if (
      this.customerWebhooks &&
      (result.outcome === "created" || result.outcome === "updated")
    ) {
      try {
        customerWebhook = await this.customerWebhooks.dispatchForCall({
          workspaceId,
          callId: result.callId,
          providerCallId: input.providerCallId ?? input.callId,
          sourceEventId: eventId,
          status: input.status,
          durationSeconds: input.durationSeconds,
          endedAt: input.endedAt,
          revision: result.revision,
          outcome: result.outcome,
        });
      } catch (error) {
        c.get("logger").error(
          { err: error },
          "customer_webhook_dispatch_failed",
        );
        customerWebhook = { delivered: false, error: "dispatch failed" };
      }
    }

    return c.json(
      {
        status: "processed",
        event_id: result.eventId,
        call_id: result.callId,
        created: result.created,
        updated: result.updated,
        outcome: result.outcome,
        usage_seconds: result.usageSeconds,
        correction_delta: result.correctionDelta,
        revision: result.revision,
        ...(customerWebhook ? { customer_webhook: customerWebhook } : {}),
      },
      200,
    );
  };
}
