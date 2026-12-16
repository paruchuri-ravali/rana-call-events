import type { Logger } from "../helpers/logger.js";
import type {
  ProviderAccountRecord,
  RecordEventResult,
  WebhookRepository,
} from "../db/repositories/provider-events.js";
import { ProviderEventRetryInvariantError } from "../db/repositories/provider-events.js";
import { decryptSecret } from "../helpers/crypto.js";
import { AppError, Errors, toLogError } from "../helpers/errors.js";
import {
  parseProviderEventPayload,
  PayloadValidationError,
  UnsupportedEventTypeError,
  type ValidatedEvent,
} from "./payload.js";
import { verifySignature } from "./signature.js";
import { publishChange } from "../services/change-bus.js";

/**
 * Incoming webhook orchestration.
 *
 * Order matters: the account is resolved from the URL path (never from the
 * body), the secret is decrypted in memory, the signature is checked against
 * the exact raw bytes, and only then are JSON parsing and Zod validation run.
 * An unauthenticated body never reaches the parser.
 */

export interface IngestWebhookInput {
  provider: string;
  externalAccountId: string;
  rawBody: Uint8Array;
  signatureHeader: string | undefined;
  logger: Logger;
}

export type IngestWebhookResult = RecordEventResult;

export interface WebhookService {
  ingest(input: IngestWebhookInput): Promise<IngestWebhookResult>;
}

export interface WebhookServiceOptions {
  repository: WebhookRepository;
  encryptionKey: Buffer;
  signatureToleranceSeconds: number;
  /** Injectable for deterministic timestamp tests. */
  now?: () => Date;
}

export function createWebhookService(
  options: WebhookServiceOptions,
): WebhookService {
  const now = options.now ?? (() => new Date());

  return {
    async ingest(input) {
      const account = await findAccount(input);
      if (!account || !account.enabled) {
        // Unknown and disabled accounts are indistinguishable to the caller.
        throw Errors.notFound("Provider account not found");
      }

      const currentSecret = decryptAccountSecret(
        account.signingSecretEncrypted,
        input.logger,
      );
      const nowDate = now();

      // Try the current secret first. The previous secret is only decrypted
      // and tried when the current one produces a genuine mismatch, so a
      // corrupt previous secret cannot break rotation-complete accounts.
      let verification = verifySignature({
        header: input.signatureHeader,
        rawBody: input.rawBody,
        currentSecret,
        toleranceSeconds: options.signatureToleranceSeconds,
        now: nowDate,
      });

      if (!verification.ok && verification.reason === "mismatch") {
        const previousSecret = loadPreviousSecret(
          account,
          nowDate,
          input.logger,
        );
        if (previousSecret) {
          verification = verifySignature({
            header: input.signatureHeader,
            rawBody: input.rawBody,
            currentSecret: previousSecret,
            toleranceSeconds: options.signatureToleranceSeconds,
            now: nowDate,
          });
        }
      }

      if (!verification.ok) {
        throw Errors.invalidSignature("Invalid signature");
      }

      const signatureTimestamp = new Date(verification.timestamp * 1000);
      const json = parseJson(input.rawBody);

      let event: ValidatedEvent;
      try {
        event = parseProviderEventPayload(json);
      } catch (error) {
        if (error instanceof UnsupportedEventTypeError) {
          input.logger.warn(
            { providerEventId: envelopeId(json), eventType: error.eventType },
            "provider_webhook_unsupported_event_type",
          );
          throw Errors.unsupportedEventType();
        }

        if (error instanceof PayloadValidationError) {
          input.logger.warn(
            { providerEventId: envelopeId(json), issues: error.issues },
            "provider_webhook_payload_invalid",
          );
          throw Errors.invalidPayload();
        }

        throw error;
      }

      const result = await persistEvent(
        account,
        input,
        event,
        signatureTimestamp,
      );

      publishChange(account.workspaceId, "event_ingested");

      input.logger.info(
        {
          provider: input.provider,
          externalAccountId: input.externalAccountId,
          providerEventId: event.providerEventId,
          eventId: result.eventId,
          workspaceId: account.workspaceId,
          providerAccountId: account.id,
          outcome: result.outcome,
          retried: result.outcome === "accepted" ? result.retried : undefined,
        },
        "provider_webhook_ingested",
      );

      return result;
    },
  };

  async function findAccount(
    input: IngestWebhookInput,
  ): Promise<ProviderAccountRecord | null> {
    try {
      return await options.repository.findProviderAccount(
        input.provider,
        input.externalAccountId,
      );
    } catch (error) {
      throw databaseFailure(error, input.logger);
    }
  }

  async function persistEvent(
    account: ProviderAccountRecord,
    input: IngestWebhookInput,
    event: ValidatedEvent,
    signatureTimestamp: Date,
  ): Promise<RecordEventResult> {
    try {
      return await options.repository.recordEvent({
        workspaceId: account.workspaceId,
        providerAccountId: account.id,
        providerEventId: event.providerEventId,
        occurredAt: event.occurredAt,
        providerSequence: event.providerSequence,
        payload: event.payload,
        signatureTimestamp,
      });
    } catch (error) {
      throw databaseFailure(error, input.logger);
    }
  }

  function decryptAccountSecret(envelope: string, logger: Logger): string {
    try {
      return decryptSecret(envelope, options.encryptionKey);
    } catch (error) {
      // A stored secret that cannot be decrypted is our fault, not the
      // caller's. Return 500 instead of 401 so a provider does not retry
      // forever against a broken deployment.
      logger.error(
        { err: toLogError(error) },
        "provider_webhook_secret_decrypt_failed",
      );
      throw Errors.internal(error);
    }
  }

  function loadPreviousSecret(
    account: ProviderAccountRecord,
    nowDate: Date,
    logger: Logger,
  ): string | null {
    if (
      !account.previousSigningSecretEncrypted ||
      !account.previousSecretExpiresAt
    ) {
      return null;
    }

    if (account.previousSecretExpiresAt.getTime() <= nowDate.getTime()) {
      return null;
    }

    try {
      return decryptSecret(
        account.previousSigningSecretEncrypted,
        options.encryptionKey,
      );
    } catch (error) {
      logger.error(
        { err: toLogError(error) },
        "provider_webhook_previous_secret_decrypt_failed",
      );
      throw Errors.internal(error);
    }
  }
}

function parseJson(rawBody: Uint8Array): unknown {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(rawBody);
  } catch {
    throw Errors.malformedJson("Request body is not valid UTF-8");
  }

  try {
    return JSON.parse(text);
  } catch {
    throw Errors.malformedJson("Request body is not valid JSON");
  }
}

function envelopeId(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof (value as { id?: unknown }).id === "string"
  ) {
    return (value as { id: string }).id;
  }
  return undefined;
}

function databaseFailure(error: unknown, logger: Logger): AppError {
  if (error instanceof AppError) return error;

  if (error instanceof ProviderEventRetryInvariantError) {
    logger.error(
      { err: toLogError(error) },
      "provider_event_retry_invariant_violation",
    );
    return Errors.serviceUnavailable();
  }

  if (isTransientDatabaseError(error)) {
    logger.warn(
      { err: toLogError(error) },
      "provider_webhook_database_unavailable",
    );
    return Errors.serviceUnavailable();
  }

  logger.error({ err: toLogError(error) }, "provider_webhook_database_error");
  return Errors.internal(error);
}

/**
 * PostgreSQL SQLSTATE classes that mean "the database is unavailable or the
 * transaction can be retried", mapped to 503. Everything else is a 500: a
 * syntax error or a broken assumption is not fixed by retrying the webhook.
 */
function isTransientDatabaseError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;

  const code = (error as { code?: unknown }).code;
  if (typeof code !== "string") return false;

  if (code.startsWith("08") || code.startsWith("53")) return true;
  if (code === "57P01" || code === "57P02" || code === "57P03") return true;
  if (code === "40001" || code === "40P01") return true;

  return [
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "ENOTFOUND",
    "EAI_AGAIN",
  ].includes(code);
}
