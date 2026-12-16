import { randomBytes, randomUUID } from "node:crypto";
import type { Logger } from "../helpers/logger.js";

import type { WebhookRepository } from "../db/repositories/provider-events.js";
import { runOutsideWorkspace } from "../db/workspace-scope.js";
import { decryptSecret } from "../helpers/crypto.js";
import { computeSignature } from "../handlers/signature.js";
import type { WebhookService } from "../handlers/webhook-handler.js";

/**
 * Server-side demo test-event sender.
 *
 * Builds a `call.completed` payload, signs it in memory with the
 * workspace's provider-account secret (decrypted only here, never exposed
 * to clients), and submits it through the exact same ingestion path as a
 * real provider webhook. The dashboard can therefore show a genuine
 * end-to-end result without ever holding a provider secret.
 */

export interface SendTestEventInput {
  durationSeconds?: number;
  status?: "completed" | "failed" | "no_answer" | "busy" | "canceled";
}

export interface SendTestEventResult {
  status: string;
  event_id: string;
  duplicate: boolean;
  provider_event_id: string;
}

export type ScenarioStepKind = "new" | "duplicate" | "late_update" | "stale";

export interface ScenarioStep {
  step: number;
  kind: ScenarioStepKind;
  call_label: string;
  provider_call_id: string;
  provider_event_id: string;
  sequence: string;
  duration_seconds: number;
  /** Ingestion outcome: "accepted" | "duplicate" | ... */
  outcome: string;
  event_id: string;
}

export interface ScenarioResult {
  run_id: string;
  steps: ScenarioStep[];
}

export interface ExampleItem {
  key: string;
  label: string;
  provider_call_id: string;
  provider_event_id: string;
  event_id: string;
}

export interface ExamplesResult {
  run_id: string;
  examples: ExampleItem[];
}

export function createDemoTestEventService(options: {
  repository: WebhookRepository;
  webhookService: WebhookService;
  encryptionKey: Buffer;
}) {
  const { repository, webhookService, encryptionKey } = options;

  async function signAndIngest(
    workspaceId: string,
    logger: Logger,
    payload: Record<string, unknown>,
  ) {
    const account =
      await repository.findFirstProviderAccountByWorkspace(workspaceId);
    if (!account || !account.provider || !account.externalAccountId) {
      throw new Error("No enabled provider account for this workspace");
    }
    const secret = decryptSecret(account.signingSecretEncrypted, encryptionKey);
    const rawBody = Buffer.from(JSON.stringify(payload), "utf8");
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = computeSignature(timestamp, rawBody, secret);
    return webhookService.ingest({
      provider: account.provider,
      externalAccountId: account.externalAccountId,
      rawBody,
      signatureHeader: `t=${timestamp},v1=${signature}`,
      logger,
    });
  }

  return {
    /**
     * Creates one example of every state so each dashboard page has something
     * to show. Everything goes through the real pipeline:
     *  - success: signed events that the worker processes (and delivers)
     *  - webhook retried: the demo receiver fails a call's first deliveries,
     *    then accepts (marker "_flaky")
     *  - webhook dead-lettered: the receiver fails until the retry limit, so the
     *    delivery lands in dead_letter and can be replayed (marker "_dead")
     *  - processing failed, retry waiting: one recorded failure, next retry far
     *    in the future so it stays visible in Retries
     *  - dead-letter queue: failures up to the DLQ threshold, left for the demo
     *    to replay live
     *  - replayed: pushed to the DLQ and then replayed through the real replay
     *    path, so the worker processes it again
     * The events are ingested before this returns; the failure steps then run in
     * the background, once the worker has processed each event.
     */
    async sendExamples(
      workspaceId: string,
      logger: Logger,
      dlqThreshold = 5,
    ): Promise<ExamplesResult> {
      const runId = randomBytes(4).toString("hex");
      const base = Math.floor(Date.now() / 1000);
      const defs = [
        { key: "success_inbound", label: "Success", suffix: "ok1", seconds: 90, direction: "inbound" },
        { key: "success_outbound", label: "Success", suffix: "ok2", seconds: 150, direction: "outbound" },
        { key: "webhook_retried", label: "Webhook fails, is retried, then delivered", suffix: "flaky", seconds: 60, direction: "inbound" },
        { key: "webhook_dead_letter", label: "Webhook dead-lettered, ready to replay", suffix: "dead", seconds: 75, direction: "outbound" },
        { key: "processing_retry_waiting", label: "Processing failed, retry waiting", suffix: "retry", seconds: 45, direction: "inbound" },
        { key: "event_dead_letter", label: "In the dead-letter queue, ready to replay", suffix: "dlq", seconds: 120, direction: "outbound" },
        { key: "event_replayed", label: "Replayed from the dead-letter queue", suffix: "replayed", seconds: 30, direction: "inbound" },
      ] as const;

      const examples: ExampleItem[] = [];
      for (const [i, def] of defs.entries()) {
        const now = new Date();
        const providerEventId = `evt_ex_${runId}_${def.suffix}`;
        const providerCallId = `call_ex_${runId}_${def.suffix}`;
        const result = await signAndIngest(workspaceId, logger, {
          id: providerEventId,
          type: "call.completed",
          occurred_at: now.toISOString(),
          sequence: String(base + i),
          call: {
            id: providerCallId,
            direction: def.direction,
            status: "completed",
            from: "+15550000001",
            to: `+1555000${String(200 + i)}`,
            started_at: new Date(now.getTime() - def.seconds * 1000).toISOString(),
            ended_at: now.toISOString(),
            duration_seconds: def.seconds,
          },
        });
        examples.push({
          key: def.key,
          label: def.label,
          provider_call_id: providerCallId,
          provider_event_id: providerEventId,
          event_id: result.eventId,
        });
      }

      const idOf = (key: string) => examples.find((e) => e.key === key)!.event_id;

      async function waitProcessed(eventId: string): Promise<boolean> {
        for (let i = 0; i < 40; i += 1) {
          const detail = await repository.getEventDetail(workspaceId, eventId);
          if (detail?.event.status === "processed") return true;
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        return false;
      }

      async function failTimes(eventId: string, times: number, reason: string) {
        for (let i = 0; i < times; i += 1) {
          await repository.recordProcessingFailure(eventId, reason, workspaceId);
        }
      }

      void runOutsideWorkspace(async () => {
        const retryId = idOf("processing_retry_waiting");
        if (await waitProcessed(retryId)) {
          await failTimes(retryId, 1, "Downstream service unavailable: HTTP 503 (simulated)");
          // Far in the future so the example stays in Retries until used.
          await repository.scheduleRequeue(retryId, new Date(Date.now() + 10 * 60_000), workspaceId);
        }

        const dlqId = idOf("event_dead_letter");
        if (await waitProcessed(dlqId)) {
          await failTimes(dlqId, dlqThreshold, "Database timeout (simulated)");
        }

        const replayId = idOf("event_replayed");
        if (await waitProcessed(replayId)) {
          await failTimes(replayId, dlqThreshold, "Provider rate limit: HTTP 429 (simulated)");
          await repository.replayDeadLetterEvent(replayId, workspaceId);
        }
      }).catch((error: unknown) => {
        logger.error({ err: error instanceof Error ? error.message : String(error), runId }, "demo_examples_failed");
      });

      return { run_id: runId, examples };
    },

    /**
     * Sends a scripted scenario through the real ingestion path:
     *  - 10 distinct completed calls (steps 1-10)
     *  - 3 exact re-sends of earlier events      -> duplicates, ignored
     *  - 1 later event for call 2 (higher seq)    -> updates the same call
     *  - 1 stale event for call 2 (lower seq)     -> must not overwrite it
     */
    async sendScenario(
      workspaceId: string,
      logger: Logger,
    ): Promise<ScenarioResult> {
      const runId = randomUUID().slice(0, 8);
      const now = new Date();
      const baseSeq = Math.floor(now.getTime() / 1000);
      const durations = [45, 130, 62, 300, 20, 95, 180, 15, 240, 75];

      const payloadFor = (
        i: number,
        eventSuffix: string,
        sequence: number,
        duration: number,
      ) => ({
        id: `evt_demo_${runId}_${String(i).padStart(2, "0")}${eventSuffix}`,
        type: "call.completed",
        occurred_at: now.toISOString(),
        sequence: String(sequence),
        call: {
          id: `call_demo_${runId}_${String(i).padStart(2, "0")}`,
          direction: i % 2 === 0 ? "outbound" : "inbound",
          status: "completed",
          from: "+15550000001",
          to: `+1555000${String(100 + i)}`,
          started_at: new Date(now.getTime() - duration * 1000).toISOString(),
          ended_at: now.toISOString(),
          duration_seconds: duration,
        },
      });

      const plan: Array<{
        kind: ScenarioStepKind;
        callIndex: number;
        payload: ReturnType<typeof payloadFor>;
      }> = [];
      for (let i = 1; i <= 10; i++) {
        plan.push({
          kind: "new",
          callIndex: i,
          payload: payloadFor(i, "", baseSeq + i * 10, durations[i - 1]!),
        });
      }
      for (const i of [1, 4, 7]) {
        plan.push({
          kind: "duplicate",
          callIndex: i,
          payload: payloadFor(i, "", baseSeq + i * 10, durations[i - 1]!),
        });
      }
      plan.push({
        kind: "late_update",
        callIndex: 2,
        payload: payloadFor(2, "_late", baseSeq + 20 + 5, 200),
      });
      plan.push({
        kind: "stale",
        callIndex: 2,
        payload: payloadFor(2, "_stale", baseSeq + 20 - 5, 99),
      });

      const steps: ScenarioStep[] = [];
      for (const [idx, item] of plan.entries()) {
        const result = await signAndIngest(workspaceId, logger, item.payload);
        steps.push({
          step: idx + 1,
          kind: item.kind,
          call_label: `Call ${item.callIndex}`,
          provider_call_id: item.payload.call.id,
          provider_event_id: item.payload.id,
          sequence: item.payload.sequence,
          duration_seconds: item.payload.call.duration_seconds,
          outcome: result.outcome,
          event_id: result.eventId,
        });
      }
      return { run_id: runId, steps };
    },

    /**
     * Re-sends an already stored event of this workspace byte-for-byte as the
     * provider would on a retry. Goes through real ingestion, so the outcome
     * ("duplicate") is the backend's own idempotency decision.
     */
    async sendDuplicate(
      workspaceId: string,
      eventId: string,
      logger: Logger,
    ): Promise<{ outcome: string; event_id: string; provider_event_id: string }> {
      const detail = await repository.getEventDetail(workspaceId, eventId);
      if (!detail) throw new Error("Event not found");
      const result = await signAndIngest(
        workspaceId,
        logger,
        detail.event.payload as Record<string, unknown>,
      );
      return {
        outcome: result.outcome,
        event_id: result.eventId,
        provider_event_id: detail.event.providerEventId,
      };
    },

    async sendTestEvent(
      workspaceId: string,
      logger: Logger,
      input: SendTestEventInput = {},
    ): Promise<SendTestEventResult> {
      const account =
        await repository.findFirstProviderAccountByWorkspace(workspaceId);
      if (!account || !account.provider || !account.externalAccountId) {
        throw new Error("No enabled provider account for this workspace");
      }

      const secret = decryptSecret(
        account.signingSecretEncrypted,
        encryptionKey,
      );
      const now = new Date();
      const startedAt = new Date(now.getTime() - 120_000);
      const providerEventId = `evt_demo_${randomUUID()}`;
      const providerCallId = `call_demo_${randomUUID()}`;

      const payload = {
        id: providerEventId,
        type: "call.completed",
        occurred_at: now.toISOString(),
        sequence: String(Math.floor(now.getTime() / 1000)),
        call: {
          id: providerCallId,
          direction: "inbound",
          status: input.status ?? "completed",
          from: "+15550000001",
          to: "+15550000002",
          started_at: startedAt.toISOString(),
          ended_at: now.toISOString(),
          duration_seconds: input.durationSeconds ?? 42,
        },
      };

      const rawBody = JSON.stringify(payload);
      const timestamp = Math.floor(now.getTime() / 1000);
      const signature = computeSignature(
        timestamp,
        Buffer.from(rawBody, "utf8"),
        secret,
      );

      const result = await webhookService.ingest({
        provider: account.provider,
        externalAccountId: account.externalAccountId,
        rawBody: Buffer.from(rawBody, "utf8"),
        signatureHeader: `t=${timestamp},v1=${signature}`,
        logger,
      });

      return {
        status: result.outcome,
        event_id: result.eventId,
        duplicate: result.outcome === "duplicate",
        provider_event_id: providerEventId,
      };
    },
  };
}

export type DemoTestEventService = ReturnType<
  typeof createDemoTestEventService
>;
