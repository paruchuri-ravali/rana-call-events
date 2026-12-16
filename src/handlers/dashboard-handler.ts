import type { Context } from "hono";

import { Errors } from "../helpers/errors.js";
import type { AppEnv } from "../types.ts";

const EVENT_STATUSES = new Set([
  "received",
  "processing",
  "processed",
  "failed",
]);

function parsePagination(c: Context<AppEnv>): {
  limit: number;
  offset: number;
} {
  const rawLimit = Number(c.req.query("limit") ?? "25");
  const rawOffset = Number(c.req.query("offset") ?? "0");
  const limit = Number.isFinite(rawLimit)
    ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
    : 25;
  const offset = Number.isFinite(rawOffset)
    ? Math.max(0, Math.trunc(rawOffset))
    : 0;
  return { limit, offset };
}

function toIso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

/**
 * Dashboard read APIs + server-side demo test event.
 *
 * Everything is scoped to the workspace resolved from the API key by
 * middleware; secrets are never included in responses (signatures are
 * truncated to a short fingerprint).
 */
export class DashboardHandler {
  constructor(
    private repository: any,
    private options: {
      dlqThreshold: number;
      demoEnabled: boolean;
      demoService?: any;
    },
  ) {}

  private workspaceId(c: Context<AppEnv>): string {
    const workspaceId = c.get("workspaceId");
    if (!workspaceId) throw Errors.unauthorized("Invalid API key");
    return workspaceId;
  }

  stats = async (c: Context<AppEnv>) => {
    const stats = await this.repository.getDashboardStats(
      this.workspaceId(c),
      this.options.dlqThreshold,
    );
    return c.json({ status: "ok", stats }, 200);
  };

  listEvents = async (c: Context<AppEnv>) => {
    const status = c.req.query("status") ?? undefined;
    if (status !== undefined && !EVENT_STATUSES.has(status)) {
      throw Errors.badRequest(
        "status must be one of received, processing, processed, failed",
      );
    }
    const { limit, offset } = parsePagination(c);
    const search = c.req.query("q")?.trim().slice(0, 100) || undefined;
    const eventType = c.req.query("event_type")?.trim().slice(0, 64) || undefined;
    const { items, total } = await this.repository.listEvents({
      workspaceId: this.workspaceId(c),
      search,
      eventType,
      status,
      limit,
      offset,
    });

    return c.json(
      {
        status: "ok",
        total,
        limit,
        offset,
        events: items.map((e: any) => ({
          id: e.id,
          provider: e.provider ?? null,
          provider_event_id: e.providerEventId,
          provider_call_id: e.providerCallId,
          event_type: e.eventType,
          status: e.status,
          provider_sequence: e.providerSequence,
          attempt_count: e.attemptCount,
          failure_count: e.failureCount,
          next_retry_at: toIso(e.nextRetryAt),
          last_error: e.lastError,
          occurred_at: toIso(e.occurredAt),
          created_at: toIso(e.createdAt),
          processed_at: toIso(e.processedAt),
          locked_until: toIso(e.lockedUntil),
        })),
      },
      200,
    );
  };

  eventDetail = async (c: Context<AppEnv>) => {
    const eventId = c.req.param("eventId");
    if (!eventId) return c.json({ error: "missing event_id" }, 400);

    const detail = await this.repository.getEventDetail(
      this.workspaceId(c),
      eventId,
    );
    if (!detail) throw Errors.notFound("Provider event not found");

    const e = detail.event;
    return c.json(
      {
        status: "ok",
        event: {
          id: e.id,
          provider_event_id: e.providerEventId,
          provider_call_id: e.providerCallId,
          event_type: e.eventType,
          status: e.status,
          provider_sequence: e.providerSequence,
          attempt_count: e.attemptCount,
          failure_count: e.failureCount,
          next_retry_at: toIso(e.nextRetryAt),
          last_error: e.lastError,
          occurred_at: toIso(e.occurredAt),
          created_at: toIso(e.createdAt),
          processed_at: toIso(e.processedAt),
          locked_until: toIso(e.lockedUntil),
          signature_timestamp: toIso(e.signatureTimestamp),
          payload: e.payload,
        },
        call: detail.call
          ? {
              id: detail.call.id,
              provider_call_id: detail.call.providerCallId,
              direction: detail.call.direction,
              status: detail.call.status,
              from_number: detail.call.fromNumber,
              to_number: detail.call.toNumber,
              started_at: toIso(detail.call.startedAt),
              ended_at: toIso(detail.call.endedAt),
              duration_seconds: detail.call.durationSeconds,
              provider_sequence: detail.call.providerSequence,
              revision: detail.call.revision,
            }
          : null,
        usage: detail.usage
          ? {
              id: detail.usage.id,
              period: detail.usage.period,
              base_duration_seconds: detail.usage.baseDurationSeconds,
              duration_seconds: detail.usage.durationSeconds,
              billable_units: detail.usage.billableUnits,
              correction_count: detail.usage.correctionCount,
              last_source_sequence: detail.usage.lastSourceSequence,
              updated_at: toIso(detail.usage.updatedAt),
            }
          : null,
        deliveries: detail.deliveries.map((d: any) => ({
          id: d.id,
          endpoint_id: d.endpointId,
          status: d.status,
          attempt_number: d.attemptNumber,
          response_status: d.responseStatus,
          error: d.error,
          next_retry_at: toIso(d.nextRetryAt),
          attempted_at: toIso(d.attemptedAt),
        })),
      },
      200,
    );
  };

  workspace = async (c: Context<AppEnv>) => {
    const ws = await this.repository.getWorkspaceOverview(this.workspaceId(c));
    if (!ws) throw Errors.notFound("Workspace not found");
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    return c.json(
      {
        status: "ok",
        workspace: {
          id: ws.id,
          name: ws.name,
          slug: ws.slug,
          created_at: iso(ws.createdAt),
          api_keys: ws.apiKeys.map((k: any) => ({
            id: k.id,
            name: k.name,
            key_prefix: k.keyPrefix,
            last_used_at: iso(k.lastUsedAt),
            revoked_at: iso(k.revokedAt),
            created_at: iso(k.createdAt),
            active: !k.revokedAt,
          })),
        },
      },
      200,
    );
  };

  providerAccounts = async (c: Context<AppEnv>) => {
    const rows = await this.repository.listProviderAccountsForDashboard(
      this.workspaceId(c),
    );
    const iso = (v: any) => (v ? new Date(v).toISOString() : null);
    return c.json(
      {
        status: "ok",
        provider_accounts: rows.map((r: any) => ({
          id: r.id,
          provider: r.provider,
          external_account_id: r.externalAccountId,
          enabled: r.enabled,
          signing_secret_last4: r.signingSecretLast4,
          rotation_in_progress: r.rotationInProgress,
          previous_secret_expires_at: iso(r.previousSecretExpiresAt),
          event_count: r.eventCount,
          last_event_at: iso(r.lastEventAt),
          ingest_path: `/v1/webhooks/providers/${r.provider}/${r.externalAccountId}`,
        })),
      },
      200,
    );
  };

  listCalls = async (c: Context<AppEnv>) => {
    const { limit, offset } = parsePagination(c);
    const { items, total } = await this.repository.listCalls({
      workspaceId: this.workspaceId(c),
      limit,
      offset,
    });
    return c.json(
      {
        status: "ok",
        total,
        limit,
        offset,
        calls: items.map((r: any) => ({
          id: r.id,
          provider_call_id: r.providerCallId,
          direction: r.direction,
          status: r.status,
          from_number: r.fromNumber,
          to_number: r.toNumber,
          started_at: toIso(r.startedAt ? new Date(r.startedAt) : null),
          ended_at: toIso(r.endedAt ? new Date(r.endedAt) : null),
          duration_seconds: r.durationSeconds,
          revision: r.revision,
          billable_units: r.billableUnits,
          usage_duration_seconds: r.usageDurationSeconds,
          correction_count: r.correctionCount,
          updated_at: toIso(new Date(r.updatedAt)),
        })),
      },
      200,
    );
  };

  usage = async (c: Context<AppEnv>) => {
    const u = await this.repository.getUsageOverview(this.workspaceId(c));
    return c.json(
      {
        status: "ok",
        months: u.months.map((m: any) => ({
          period: m.period,
          calls: m.calls,
          duration_seconds: m.durationSeconds,
          billable_units: m.billableUnits,
          corrections: m.corrections,
        })),
        corrections: u.corrections.map((r: any) => ({
          id: r.id,
          provider_call_id: r.providerCallId,
          old_duration_seconds: r.oldDurationSeconds,
          new_duration_seconds: r.newDurationSeconds,
          delta_seconds: r.deltaSeconds,
          reason: r.reason,
          created_at: toIso(new Date(r.createdAt)),
        })),
      },
      200,
    );
  };

  sendDuplicate = async (c: Context<AppEnv>) => {
    if (!this.options.demoEnabled || !this.options.demoService) {
      throw Errors.notFound("Demo duplicate is disabled");
    }
    const body = await c.req
      .json<{ event_id?: string }>()
      .catch(() => ({}) as { event_id?: string });
    if (!body.event_id) throw Errors.badRequest("event_id is required");
    try {
      const result = await this.options.demoService.sendDuplicate(
        this.workspaceId(c),
        body.event_id,
        c.get("logger"),
      );
      return c.json({ status: result.outcome, ...result }, 200);
    } catch (error) {
      if (error instanceof Error && error.message === "Event not found") {
        throw Errors.notFound("Provider event not found");
      }
      throw error;
    }
  };

  sendScenario = async (c: Context<AppEnv>) => {
    if (!this.options.demoEnabled || !this.options.demoService) {
      throw Errors.notFound("Demo scenario is disabled");
    }
    try {
      const result = await this.options.demoService.sendScenario(
        this.workspaceId(c),
        c.get("logger"),
      );
      return c.json({ status: "accepted", ...result }, 202);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("No enabled provider account")
      ) {
        throw Errors.notFound(error.message);
      }
      throw error;
    }
  };

  sendExamples = async (c: Context<AppEnv>) => {
    if (!this.options.demoEnabled || !this.options.demoService) {
      throw Errors.notFound("Demo examples are disabled");
    }
    try {
      const result = await this.options.demoService.sendExamples(
        this.workspaceId(c),
        c.get("logger"),
        this.options.dlqThreshold,
      );
      return c.json({ status: "accepted", ...result }, 202);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("No enabled provider account")
      ) {
        throw Errors.notFound(error.message);
      }
      throw error;
    }
  };

  sendTestEvent = async (c: Context<AppEnv>) => {
    if (!this.options.demoEnabled || !this.options.demoService) {
      throw Errors.notFound("Demo test event is disabled");
    }
    const body: { duration_seconds?: number; status?: string } = await c.req
      .json<{ duration_seconds?: number; status?: string }>()
      .catch(() => ({}));
    try {
      const result = await this.options.demoService.sendTestEvent(
        this.workspaceId(c),
        c.get("logger"),
        {
          durationSeconds: body.duration_seconds,
          status: body.status,
        },
      );
      return c.json(
        { status: result.duplicate ? "duplicate" : "accepted", ...result },
        result.duplicate ? 200 : 202,
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("No enabled provider account")
      ) {
        throw Errors.notFound(error.message);
      }
      throw error;
    }
  };
}
