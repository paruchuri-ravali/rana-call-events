import { randomUUID } from "node:crypto";

import type { Logger } from "../helpers/logger.js";

import type { DatabaseSql } from "../db/client.js";
import {
  createPostgresCustomerWebhookRepository,
  type CustomerWebhookRepository,
  type DeliveryStatus,
  type WebhookEndpointRecord,
} from "../db/repositories/customer-webhooks.js";
import {
  decryptSecret,
  encryptSecret,
  secretLast4,
} from "../helpers/crypto.js";
import { toLogError } from "../helpers/errors.js";
import { computeSignature } from "../handlers/signature.js";

/**
 * Input for delivering a customer webhook.
 */
export interface CustomerWebhookDeliveryInput {
  endpointId: string;
  workspaceId: string;
  url: string;
  secret: string;
  payload: Record<string, unknown>;
  eventType: string;
  eventId: string;
}

/**
 * Result of a customer webhook delivery attempt.
 */
export interface CustomerWebhookDeliveryResult {
  delivered: boolean;
  statusCode: number | null;
  signature: string;
  error: string | null;
}

export interface DispatchResult extends CustomerWebhookDeliveryResult {
  deliveryId: string | null;
  attemptNumber: number;
  endpointId: string | null;
  /** True when no (enabled) endpoint exists for the workspace. */
  skipped: boolean;
  status?: DeliveryStatus;
  nextRetryAt?: string | null;
}

/** Endpoint shape safe to expose over HTTP: never includes the secret. */
export interface PublicWebhookEndpoint {
  id: string;
  workspaceId: string;
  url: string;
  description: string | null;
  enabled: boolean;
  secretLast4: string;
}

export function toPublicWebhookEndpoint(
  record: WebhookEndpointRecord,
): PublicWebhookEndpoint {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    url: record.url,
    description: record.description,
    enabled: record.enabled,
    secretLast4: record.secretLast4,
  };
}

export interface DispatchForCallInput {
  workspaceId: string;
  callId: string;
  providerCallId?: string;
  sourceEventId: string;
  status: string;
  durationSeconds: number | null;
  endedAt?: Date | null;
  revision: number;
  outcome: string;
}

export interface DeliveryRetryOptions {
  /** Attempts at/after this count become dead_letter instead of failed. */
  maxAttempts?: number;
  /** First retry delay; subsequent delays double (capped at 24h). */
  baseDelayMs?: number;
  /** Lease applied while a retry worker delivers a claimed attempt. */
  claimLeaseMs?: number;
}

export interface CustomerWebhookServiceOptions {
  sql?: DatabaseSql;
  encryptionKey?: Buffer;
  repository?: CustomerWebhookRepository;
  deliveryRetry?: DeliveryRetryOptions;
  logger?: Logger;
  /** Injectable clock for deterministic retry scheduling. */
  now?: () => Date;
}

const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Customer webhook event generation and delivery service.
 *
 * Stateless signing/delivery (`generateSignature`, `deliver`) needs no
 * database. When constructed with a repository and encryption key it also
 * dispatches to the workspace's stored endpoint, decrypting its secret in
 * memory and recording every attempt in `webhook_deliveries`.
 */
export function createCustomerWebhookService(
  options: CustomerWebhookServiceOptions = {},
) {
  const repository: CustomerWebhookRepository | undefined =
    options.repository ??
    (options.sql
      ? createPostgresCustomerWebhookRepository(options.sql)
      : undefined);
  const encryptionKey = options.encryptionKey;
  const maxAttempts = options.deliveryRetry?.maxAttempts ?? 5;
  const baseDelayMs = options.deliveryRetry?.baseDelayMs ?? 30_000;
  const claimLeaseMs = options.deliveryRetry?.claimLeaseMs ?? 60_000;
  const logger = options.logger;
  const now = options.now ?? (() => new Date());

  let retryTimer: ReturnType<typeof setInterval> | undefined;
  let retryRunning = false;

  function retryDelayMs(attemptNumber: number): number {
    return Math.min(baseDelayMs * Math.pow(2, attemptNumber - 1), 86_400_000);
  }

  function requireDb(): {
    repository: CustomerWebhookRepository;
    encryptionKey: Buffer;
  } {
    if (!repository || !encryptionKey) {
      throw new Error(
        "Customer webhook dispatch requires a repository and encryption key",
      );
    }
    return { repository, encryptionKey };
  }

  const service = {
    /**
     * Generate a Stripe-style signature for a customer webhook payload.
     * Delegates to the shared signature implementation.
     */
    generateSignature(
      timestamp: number,
      rawBody: Uint8Array,
      secret: string,
    ): string {
      return computeSignature(timestamp, rawBody, secret);
    },

    /**
     * Deliver a webhook to a customer endpoint.
     * Signs the payload and POSTs it to the endpoint URL.
     */
    async deliver(
      input: CustomerWebhookDeliveryInput,
    ): Promise<CustomerWebhookDeliveryResult> {
      const timestamp = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify(input.payload);
      const bodyBytes = Buffer.from(rawBody, "utf8");
      const signature = service.generateSignature(
        timestamp,
        bodyBytes,
        input.secret,
      );
      const signatureHeader = `t=${timestamp},v1=${signature}`;

      try {
        const response = await fetch(input.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-webhook-signature": signatureHeader,
            "x-webhook-event": input.eventType,
            "x-webhook-id": input.eventId,
          },
          body: rawBody,
          signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });

        return {
          delivered: response.ok,
          statusCode: response.status,
          signature,
          error: response.ok ? null : `HTTP ${response.status}`,
        };
      } catch (error) {
        return {
          delivered: false,
          statusCode: null,
          signature,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    /**
     * Dispatch to a stored endpoint (the workspace's active endpoint, or a
     * specific endpoint id) and record the attempt. Endpoint secrets are
     * decrypted in memory only. Returns a skipped result — without an HTTP
     * call or a delivery row — when the workspace has no usable endpoint.
     */
    async dispatchToEndpoint(input: {
      workspaceId: string;
      endpointId?: string;
      payload: Record<string, unknown>;
      eventType: string;
      sourceEventId?: string | null;
      callId?: string | null;
    }): Promise<DispatchResult> {
      const db = requireDb();

      const endpoint = input.endpointId
        ? await db.repository.findEndpointById(
            input.workspaceId,
            input.endpointId,
          )
        : await db.repository.findActiveEndpoint(input.workspaceId);

      if (!endpoint || !endpoint.enabled) {
        return {
          delivered: false,
          statusCode: null,
          signature: "",
          error: null,
          deliveryId: null,
          attemptNumber: 0,
          endpointId: null,
          skipped: true,
        };
      }

      const secret = decryptSecret(endpoint.secretEncrypted, db.encryptionKey);
      const sourceEventId = input.sourceEventId ?? null;
      const attemptNumber =
        (await db.repository.countAttempts(endpoint.id, sourceEventId)) + 1;

      const result = await service.deliver({
        endpointId: endpoint.id,
        workspaceId: input.workspaceId,
        url: endpoint.url,
        secret,
        payload: input.payload,
        eventType: input.eventType,
        eventId: sourceEventId ?? randomUUID(),
      });

      const exhausted = !result.delivered && attemptNumber >= maxAttempts;
      const status: DeliveryStatus = result.delivered
        ? "delivered"
        : exhausted
          ? "dead_letter"
          : "failed";
      const nextRetryAt =
        status === "failed"
          ? new Date(now().getTime() + retryDelayMs(attemptNumber))
          : null;

      const { id: deliveryId } = await db.repository.recordDelivery({
        workspaceId: input.workspaceId,
        endpointId: endpoint.id,
        callId: input.callId ?? null,
        sourceEventId,
        eventType: input.eventType,
        payload: input.payload,
        status,
        attemptNumber,
        responseStatus: result.statusCode,
        error: result.error,
        signature: result.signature,
        nextRetryAt,
      });

      return {
        ...result,
        deliveryId,
        attemptNumber,
        endpointId: endpoint.id,
        skipped: false,
        status,
        nextRetryAt: nextRetryAt?.toISOString() ?? null,
      };
    },

    /**
     * Build and dispatch the `call.completed` customer webhook for a
     * successfully processed call.
     */
    async dispatchForCall(
      input: DispatchForCallInput,
    ): Promise<DispatchResult> {
      const payload: Record<string, unknown> = {
        id: input.sourceEventId,
        type: "call.completed",
        data: {
          call_id: input.callId,
          provider_call_id: input.providerCallId ?? input.callId,
          status: input.status,
          duration_seconds: input.durationSeconds,
          ended_at: input.endedAt ? input.endedAt.toISOString() : null,
          revision: input.revision,
          outcome: input.outcome,
        },
      };

      return service.dispatchToEndpoint({
        workspaceId: input.workspaceId,
        payload,
        eventType: "call.completed",
        sourceEventId: input.sourceEventId,
        callId: input.callId,
      });
    },

    /**
     * Safely re-attempt a failed delivery: re-sends the recorded payload to
     * the same endpoint and records a new attempt row. Retrying an already
     * delivered delivery is a no-op that returns the original result.
     * Returns null when the delivery does not exist in this workspace.
     */
    async retryDelivery(
      workspaceId: string,
      deliveryId: string,
    ): Promise<
      | (DispatchResult & {
          alreadyDelivered?: boolean;
          deadLettered?: boolean;
        })
      | null
    > {
      const db = requireDb();
      const existing = await db.repository.findDelivery(
        workspaceId,
        deliveryId,
      );
      if (!existing) return null;

      if (existing.status === "delivered") {
        return {
          delivered: true,
          statusCode: existing.responseStatus,
          signature: existing.signature ?? "",
          error: null,
          deliveryId: existing.id,
          attemptNumber: existing.attemptNumber,
          endpointId: existing.endpointId,
          skipped: false,
          status: "delivered",
          nextRetryAt: null,
          alreadyDelivered: true,
        };
      }

      if (existing.status === "dead_letter") {
        // Exhausted deliveries are not auto-retried; use replayDelivery.
        return {
          delivered: false,
          statusCode: existing.responseStatus,
          signature: existing.signature ?? "",
          error: existing.error,
          deliveryId: existing.id,
          attemptNumber: existing.attemptNumber,
          endpointId: existing.endpointId,
          skipped: false,
          status: "dead_letter",
          nextRetryAt: null,
          deadLettered: true,
        };
      }

      return service.dispatchToEndpoint({
        workspaceId,
        endpointId: existing.endpointId,
        payload: existing.payload,
        eventType: existing.eventType,
        sourceEventId: existing.sourceEventId,
        callId: existing.callId,
      });
    },

    /**
     * Manual replay: re-attempts a failed or dead-letter delivery regardless
     * of the max-attempts threshold, recording a new attempt. Delivered
     * deliveries are a no-op. Returns null outside the workspace.
     */
    async replayDelivery(
      workspaceId: string,
      deliveryId: string,
    ): Promise<(DispatchResult & { alreadyDelivered?: boolean }) | null> {
      const db = requireDb();
      const existing = await db.repository.findDelivery(
        workspaceId,
        deliveryId,
      );
      if (!existing) return null;

      if (existing.status === "delivered") {
        return {
          delivered: true,
          statusCode: existing.responseStatus,
          signature: existing.signature ?? "",
          error: null,
          deliveryId: existing.id,
          attemptNumber: existing.attemptNumber,
          endpointId: existing.endpointId,
          skipped: false,
          status: "delivered",
          nextRetryAt: null,
          alreadyDelivered: true,
        };
      }

      return service.dispatchToEndpoint({
        workspaceId,
        endpointId: existing.endpointId,
        payload: existing.payload,
        eventType: existing.eventType,
        sourceEventId: existing.sourceEventId,
        callId: existing.callId,
      });
    },

    /**
     * Claim and deliver all currently-due failed deliveries (bounded by
     * `limit`). Claiming is atomic (FOR UPDATE SKIP LOCKED + lease), so
     * concurrent workers process disjoint deliveries. Each delivery
     * produces a new recorded attempt; failures either schedule the next
     * backoff retry or dead-letter at maxAttempts.
     */
    async processDueDeliveries(
      input: {
        limit?: number;
        workspaceId?: string;
      } = {},
    ): Promise<{
      claimed: number;
      delivered: number;
      failed: number;
      deadLettered: number;
    }> {
      const db = requireDb();
      const startedAt = now();
      const claimed = await db.repository.claimDueDeliveries({
        nowIso: startedAt.toISOString(),
        leaseUntilIso: new Date(
          startedAt.getTime() + claimLeaseMs,
        ).toISOString(),
        limit: input.limit ?? 20,
        workspaceId: input.workspaceId,
      });

      let delivered = 0;
      let failed = 0;
      let deadLettered = 0;

      for (const delivery of claimed) {
        try {
          const result = await service.dispatchToEndpoint({
            workspaceId: delivery.workspaceId,
            endpointId: delivery.endpointId,
            payload: delivery.payload,
            eventType: delivery.eventType,
            sourceEventId: delivery.sourceEventId,
            callId: delivery.callId,
          });
          if (result.status === "delivered") delivered += 1;
          else if (result.status === "dead_letter") deadLettered += 1;
          else failed += 1;
        } catch (error) {
          failed += 1;
          logger?.error(
            { err: toLogError(error), deliveryId: delivery.id },
            "customer_webhook_retry_failed",
          );
        }
      }

      return { claimed: claimed.length, delivered, failed, deadLettered };
    },

    startRetryLoop(intervalMs = 30_000): void {
      if (retryTimer) return;
      retryTimer = setInterval(() => {
        if (retryRunning) return;
        retryRunning = true;
        service
          .processDueDeliveries()
          .catch((error: unknown) => {
            logger?.error(
              { err: toLogError(error) },
              "customer_webhook_retry_loop_failed",
            );
          })
          .finally(() => {
            retryRunning = false;
          });
      }, intervalMs);
      retryTimer.unref?.();
    },

    stopRetryLoop(): void {
      if (retryTimer) {
        clearInterval(retryTimer);
        retryTimer = undefined;
      }
    },

    // -- Endpoint management (workspace-scoped; secrets never returned) --

    async createEndpoint(
      workspaceId: string,
      input: {
        url: string;
        secret: string;
        description?: string | null;
        enabled?: boolean;
      },
    ): Promise<PublicWebhookEndpoint> {
      const db = requireDb();
      const record = await db.repository.createEndpoint({
        workspaceId,
        url: input.url,
        secretEncrypted: encryptSecret(input.secret, db.encryptionKey),
        secretLast4: secretLast4(input.secret),
        description: input.description ?? null,
        enabled: input.enabled ?? true,
      });
      return toPublicWebhookEndpoint(record);
    },

    async listEndpoints(workspaceId: string): Promise<PublicWebhookEndpoint[]> {
      const db = requireDb();
      const records = await db.repository.listEndpoints(workspaceId);
      return records.map(toPublicWebhookEndpoint);
    },

    async updateEndpoint(
      workspaceId: string,
      endpointId: string,
      input: {
        url?: string;
        description?: string | null;
        enabled?: boolean;
        secret?: string;
      },
    ): Promise<PublicWebhookEndpoint | null> {
      const db = requireDb();
      const record = await db.repository.updateEndpoint(
        workspaceId,
        endpointId,
        {
          url: input.url,
          description: input.description,
          enabled: input.enabled,
          secretEncrypted: input.secret
            ? encryptSecret(input.secret, db.encryptionKey)
            : undefined,
          secretLast4: input.secret ? secretLast4(input.secret) : undefined,
        },
      );
      return record ? toPublicWebhookEndpoint(record) : null;
    },

    async disableEndpoint(
      workspaceId: string,
      endpointId: string,
    ): Promise<PublicWebhookEndpoint | null> {
      return service.updateEndpoint(workspaceId, endpointId, {
        enabled: false,
      });
    },

    async listDeliveries(workspaceId: string, limit?: number) {
      const db = requireDb();
      return db.repository.listDeliveries(workspaceId, limit);
    },

    async listDeliveriesFiltered(input: {
      workspaceId: string;
      status?: string;
      endpointId?: string;
      sourceEventId?: string;
      limit: number;
      offset: number;
    }) {
      const db = requireDb();
      return db.repository.listDeliveriesFiltered(input);
    },
  };

  return service;
}

export type CustomerWebhookService = ReturnType<
  typeof createCustomerWebhookService
>;
