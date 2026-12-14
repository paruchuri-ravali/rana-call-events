import pino, { type DestinationStream, type Logger } from "pino";

/**
 * Structured JSON logs with centralized redaction. JSON (not pretty-printed)
 * in every environment: it is what log collectors expect, and local output can
 * be piped through any JSON formatter.
 *
 * Rule for the whole codebase: never log API keys, webhook secrets, signature
 * headers, authorization headers, or raw phone numbers. This list is the last
 * line of defense; call sites should also mask PII with `maskPhone()`.
 */
export const LOG_REDACT_PATHS = [
  "authorization",
  "*.authorization",
  "req.headers.authorization",
  "headers.authorization",

  "cookie",
  "*.cookie",

  "signature",
  "*.signature",
  'req.headers["x-provider-signature"]',
  'req.headers["x-rana-signature"]',

  "secret",
  "*.secret",
  "secretEncrypted",
  "*.secretEncrypted",
  "secret_encrypted",
  "*.secret_encrypted",

  "apiKey",
  "*.apiKey",
  "api_key",
  "*.api_key",
  "apiKeyHash",
  "*.apiKeyHash",

  "password",
  "*.password",
  "passwordHash",
  "*.passwordHash",

  "phone",
  "*.phone",
  "phoneNumber",
  "*.phoneNumber",
  "fromNumber",
  "*.fromNumber",
  "toNumber",
  "*.toNumber",
  "from_number",
  "*.from_number",
  "to_number",
  "*.to_number",
] as const;

export interface LoggerOptions {
  level: string;
  serviceName: string;
  serviceVersion: string;
  /** Injectable stream, used by tests to assert redaction. */
  destination?: DestinationStream;
}

export function createLogger(options: LoggerOptions): Logger {
  return pino(
    {
      level: options.level,
      base: { service: options.serviceName, version: options.serviceVersion },
      timestamp: pino.stdTimeFunctions.isoTime,
      redact: {
        paths: [...LOG_REDACT_PATHS],
        censor: "[redacted]",
      },
      formatters: {
        level: (label: string) => ({ level: label }),
      },
    },
    options.destination,
  );
}
