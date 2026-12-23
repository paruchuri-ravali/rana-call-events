import type { Context } from "hono";

import { Errors } from "../helpers/errors.js";
import type { AppEnv } from "../types.ts";

/**
 * Handler for customer webhook endpoint management and delivery replay.
 *
 * Thin HTTP layer: the workspace comes from the authenticated API key and
 * signing secrets are write-only here — accepted on create/update, never
 * included in any response.
 */
export class CustomerWebhookEndpointHandler {
  constructor(private customerWebhooks: any) {}

  private workspaceId(c: Context<AppEnv>): string {
    const workspaceId = c.get("workspaceId");
    if (!workspaceId) throw Errors.unauthorized("Invalid API key");
    return workspaceId;
  }

  private requireService(): any {
    if (!this.customerWebhooks) {
      throw Errors.serviceUnavailable("Customer webhooks are not configured");
    }
    return this.customerWebhooks;
  }

  private mapUniqueViolation(error: unknown): never {
    if (
      typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "23505"
    ) {
      throw Errors.conflict(
        "Workspace already has an active endpoint; disable it first",
      );
    }
    throw error;
  }

  create = async (c: Context<AppEnv>) => {
    const service = this.requireService();
    const body = await c.req.json<{
      url: string;
      secret: string;
      description?: string | null;
      enabled?: boolean;
    }>();
    if (!body.url || !body.secret) {
      throw Errors.badRequest("url and secret are required");
    }
    try {
      const endpoint = await service.createEndpoint(this.workspaceId(c), body);
      return c.json({ status: "created", endpoint }, 201);
    } catch (error) {
      this.mapUniqueViolation(error);
    }
  };

  list = async (c: Context<AppEnv>) => {
    const service = this.requireService();
    const endpoints = await service.listEndpoints(this.workspaceId(c));
    return c.json({ status: "ok", count: endpoints.length, endpoints }, 200);
  };

  update = async (c: Context<AppEnv>) => {
    const service = this.requireService();
    const endpointId = c.req.param("endpointId");
    if (!endpointId) return c.json({ error: "missing endpoint_id" }, 400);
    const body = await c.req.json<{
      url?: string;
      description?: string | null;
      enabled?: boolean;
      secret?: string;
    }>();
    try {
      const endpoint = await service.updateEndpoint(
        this.workspaceId(c),
        endpointId,
        body,
      );
      if (!endpoint) throw Errors.notFound("Webhook endpoint not found");
      return c.json({ status: "updated", endpoint }, 200);
    } catch (error) {
      this.mapUniqueViolation(error);
    }
  };

  disable = async (c: Context<AppEnv>) => {
    const service = this.requireService();
    const endpointId = c.req.param("endpointId");
    if (!endpointId) return c.json({ error: "missing endpoint_id" }, 400);
    const endpoint = await service.disableEndpoint(
      this.workspaceId(c),
      endpointId,
    );
    if (!endpoint) throw Errors.notFound("Webhook endpoint not found");
    return c.json({ status: "disabled", endpoint }, 200);
  };

  listDeliveries = async (c: Context<AppEnv>) => {
    const service = this.requireService();
    const rawLimit = Number(c.req.query("limit") ?? "25");
    const rawOffset = Number(c.req.query("offset") ?? "0");
    const limit = Number.isFinite(rawLimit)
      ? Math.min(100, Math.max(1, Math.trunc(rawLimit)))
      : 25;
    const offset = Number.isFinite(rawOffset)
      ? Math.max(0, Math.trunc(rawOffset))
      : 0;

    const { items, total } = await service.listDeliveriesFiltered({
      workspaceId: this.workspaceId(c),
      status: c.req.query("status") ?? undefined,
      endpointId: c.req.query("endpoint_id") ?? undefined,
      sourceEventId: c.req.query("source_event_id") ?? undefined,
      latestOnly: c.req.query("latest") === "true",
      limit,
      offset,
    });

    return c.json(
      {
        status: "ok",
        total,
        limit,
        offset,
        deliveries: items.map((d: any) => ({
          id: d.id,
          endpoint_id: d.endpointId,
          call_id: d.callId,
          source_event_id: d.sourceEventId,
          event_type: d.eventType,
          status: d.status,
          attempt_number: d.attemptNumber,
          response_status: d.responseStatus,
          error: d.error,
          // Truncated fingerprint only — never the full signature.
          signature_short: d.signature ? `${d.signature.slice(0, 8)}…` : null,
          signed: Boolean(d.signature),
          next_retry_at: d.nextRetryAt?.toISOString() ?? null,
          attempted_at: d.attemptedAt?.toISOString() ?? null,
        })),
      },
      200,
    );
  };

  retryDelivery = async (c: Context<AppEnv>) => {
    const service = this.requireService();
    const deliveryId = c.req.param("deliveryId");
    if (!deliveryId) return c.json({ error: "missing delivery_id" }, 400);
    const result = await service.retryDelivery(this.workspaceId(c), deliveryId);
    if (!result) throw Errors.notFound("Webhook delivery not found");
    return c.json({ status: "ok", delivery: result }, 200);
  };

  replayDelivery = async (c: Context<AppEnv>) => {
    const service = this.requireService();
    const deliveryId = c.req.param("deliveryId");
    if (!deliveryId) return c.json({ error: "missing delivery_id" }, 400);
    const result = await service.replayDelivery(
      this.workspaceId(c),
      deliveryId,
    );
    if (!result) throw Errors.notFound("Webhook delivery not found");
    return c.json({ status: "ok", delivery: result }, 200);
  };
}
