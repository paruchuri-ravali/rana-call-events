import { z } from "zod";
import { parseIsoDateTime } from "../helpers/datetime.js";
import {
  parseOptionalProviderSequence,
  SequenceError,
} from "../helpers/sequence.js";

/**
 * Incoming provider event validation.
 *
 * The envelope is parsed first so an unsupported event type is a distinct 422,
 * not a generic schema failure. Unknown keys are stripped by Zod's default
 * object behaviour, which also removes any client-supplied `workspace_id` or
 * `provider_account_id` before persistence.
 */

const controlFreeString = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^\u0000-\u001F\u007F]+$/, "must not contain control characters");

const isoDateTime = z
  .string()
  .max(35)
  .refine((value) => parseIsoDateTime(value) !== null, {
    message: "must be a real ISO-8601 timestamp with a timezone offset",
  })
  .transform((value) => parseIsoDateTime(value) as Date);

const providerSequence = z
  .unknown()
  .optional()
  .transform((value, ctx) => {
    try {
      return parseOptionalProviderSequence(value);
    } catch (error) {
      ctx.addIssue({
        code: "custom",
        message:
          error instanceof SequenceError
            ? error.message
            : "provider sequence must be a safe integer or a numeric string",
      });
      return z.NEVER;
    }
  });

const phoneNumber = z
  .string()
  .min(4)
  .max(32)
  .regex(/^[0-9+()\-. ]+$/, "must be a phone number");

const envelopeSchema = z.object({
  id: controlFreeString(128),
  type: z.string().min(1).max(64),
});

const callCompletedSchema = z.object({
  id: controlFreeString(128),
  type: z.literal("call.completed"),
  occurred_at: isoDateTime,
  sequence: providerSequence,
  call: z.object({
    id: controlFreeString(128),
    direction: z.enum(["inbound", "outbound"]),
    status: z.enum(["completed", "failed", "no_answer", "busy", "canceled"]),
    from: phoneNumber,
    to: phoneNumber,
    started_at: isoDateTime,
    ended_at: isoDateTime.optional(),
    duration_seconds: z.number().int().min(0).max(604_800).optional(),
  }),
});

export class UnsupportedEventTypeError extends Error {
  readonly eventType: string;

  constructor(eventType: string) {
    super(`Unsupported event type: ${eventType}`);
    this.name = "UnsupportedEventTypeError";
    this.eventType = eventType;
  }
}

export class PayloadValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super("Webhook payload failed validation");
    this.name = "PayloadValidationError";
    this.issues = issues;
  }
}

export interface ValidatedEvent {
  providerEventId: string;
  eventType: "call.completed";
  occurredAt: Date;
  providerSequence: bigint | null;
  /** Validated, stripped, JSON-safe representation stored in `provider_events.payload`. */
  payload: Record<string, unknown>;
}

export function parseProviderEventPayload(input: unknown): ValidatedEvent {
  const envelope = envelopeSchema.safeParse(input);
  if (!envelope.success)
    throw new PayloadValidationError(issuePaths(envelope.error));

  if (envelope.data.type !== "call.completed") {
    throw new UnsupportedEventTypeError(envelope.data.type);
  }

  const result = callCompletedSchema.safeParse(input);
  if (!result.success)
    throw new PayloadValidationError(issuePaths(result.error));

  const data = result.data;
  const call: Record<string, unknown> = {
    id: data.call.id,
    direction: data.call.direction,
    status: data.call.status,
    from: data.call.from,
    to: data.call.to,
    started_at: data.call.started_at.toISOString(),
  };

  if (data.call.ended_at) call.ended_at = data.call.ended_at.toISOString();
  if (data.call.duration_seconds !== undefined) {
    call.duration_seconds = data.call.duration_seconds;
  }

  const payload: Record<string, unknown> = {
    id: data.id,
    type: data.type,
    occurred_at: data.occurred_at.toISOString(),
    call,
  };

  if (data.sequence !== null) payload.sequence = data.sequence.toString();

  return {
    providerEventId: data.id,
    eventType: "call.completed",
    occurredAt: data.occurred_at,
    providerSequence: data.sequence,
    payload,
  };
}

function issuePaths(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join(".") || "(root)";
    return `${path}: ${issue.message}`;
  });
}
