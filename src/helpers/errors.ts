import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * Domain errors are explicit and typed. Handlers throw `AppError`; the HTTP
 * layer translates it into the uniform error envelope. Anything that is *not*
 * an `AppError` is treated as a bug and reported as a generic 500.
 */

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "payload_too_large"
  | "invalid_signature"
  | "malformed_json"
  | "invalid_payload"
  | "unsupported_event_type"
  | "unsupported_media_type"
  | "service_unavailable"
  | "internal_error";

export interface AppErrorOptions {
  code: ErrorCode;
  status: ContentfulStatusCode;
  message: string;
  /** True when the caller may safely retry the same request later. */
  retryable?: boolean;
  /** False for internal errors: the message is replaced before leaving the API. */
  expose?: boolean;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: ContentfulStatusCode;
  readonly retryable: boolean;
  readonly expose: boolean;

  constructor(options: AppErrorOptions) {
    super(options.message, { cause: options.cause });
    this.name = "AppError";
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.expose = options.expose ?? true;
  }
}

export const Errors = {
  notFound: (message = "Resource not found") =>
    new AppError({ code: "not_found", status: 404, message }),

  unauthorized: (message = "Authentication required") =>
    new AppError({ code: "unauthorized", status: 401, message }),

  forbidden: (message = "Access denied") =>
    new AppError({ code: "forbidden", status: 403, message }),

  badRequest: (message = "Invalid request") =>
    new AppError({ code: "bad_request", status: 400, message }),

  conflict: (message = "Conflict") =>
    new AppError({ code: "conflict", status: 409, message }),

  invalidSignature: (message = "Invalid signature") =>
    new AppError({ code: "invalid_signature", status: 401, message }),

  malformedJson: (message = "Request body is not valid JSON") =>
    new AppError({ code: "malformed_json", status: 400, message }),

  invalidPayload: (message = "Payload does not match the expected schema") =>
    new AppError({ code: "invalid_payload", status: 400, message }),

  unsupportedEventType: (message = "Unsupported event type") =>
    new AppError({ code: "unsupported_event_type", status: 422, message }),

  unsupportedMediaType: (message = "Content-Type must be application/json") =>
    new AppError({ code: "unsupported_media_type", status: 415, message }),

  payloadTooLarge: (message = "Request body is too large") =>
    new AppError({ code: "payload_too_large", status: 413, message }),

  serviceUnavailable: (message = "Service temporarily unavailable") =>
    new AppError({
      code: "service_unavailable",
      status: 503,
      message,
      retryable: true,
    }),

  internal: (cause?: unknown) =>
    new AppError({
      code: "internal_error",
      status: 500,
      message: "An unexpected error occurred",
      retryable: true,
      expose: false,
      cause,
    }),
} as const;

/**
 * Convert an unknown thrown value into a loggable shape.
 *
 * We deliberately do NOT log the raw error object: database drivers attach
 * query text and parameter values to their errors, and those parameters can
 * contain phone numbers or secrets. Name, message and stack are enough to
 * diagnose a problem.
 */
export function toLogError(error: unknown): Record<string, unknown> {
  if (error instanceof AppError) {
    return {
      name: error.name,
      message: error.message,
      code: error.code,
      retryable: error.retryable,
      stack: error.stack,
    };
  }

  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      cause: error.cause instanceof Error ? error.cause.message : undefined,
    };
  }

  return { message: String(error) };
}
