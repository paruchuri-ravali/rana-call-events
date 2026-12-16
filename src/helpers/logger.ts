/**
 * Simple human-readable console logger.
 *
 * Output format (one event per line, stack traces indented below):
 *
 *   [INFO] server_started port=3000
 *   [WARN] readiness_check_failed err=Error: boom
 *   [ERROR] request_failed err=Error: connect ECONNREFUSED
 *       at ... (stack)
 *
 * Call sites keep the familiar pino-style signatures —
 * `logger.info({ requestId }, "message")`, `logger.child({ requestId })` —
 * so services did not need to change. Context objects are rendered as
 * `key=value` pairs after the message.
 *
 * Rule for the whole codebase: never log API keys, webhook secrets, signature
 * headers, authorization headers, or raw phone numbers. The key-based
 * redaction below is the last line of defense; call sites should also mask
 * PII with `maskPhone()`.
 */

export type LogLevel =
  "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";

export interface Logger {
  level: LogLevel;
  fatal(first?: unknown, ...rest: unknown[]): void;
  error(first?: unknown, ...rest: unknown[]): void;
  warn(first?: unknown, ...rest: unknown[]): void;
  info(first?: unknown, ...rest: unknown[]): void;
  debug(first?: unknown, ...rest: unknown[]): void;
  trace(first?: unknown, ...rest: unknown[]): void;
  child(bindings: Record<string, unknown>): Logger;
}

export interface LogDestination {
  write(chunk: string): unknown;
}

export interface LoggerOptions {
  level: string;
  serviceName: string;
  serviceVersion: string;
  /** Injectable destination, used by tests to capture output. */
  destination?: LogDestination;
}

/**
 * Kept for backwards compatibility with the previous structured logger:
 * the names protected by the redactor below.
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

const SEVERITY: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
  silent: Number.POSITIVE_INFINITY,
};

const PREFIX: Record<Exclude<LogLevel, "silent">, string> = {
  trace: "[TRACE]",
  debug: "[DEBUG]",
  info: "[INFO]",
  warn: "[WARN]",
  error: "[ERROR]",
  fatal: "[FATAL]",
};

const REDACTED = "[redacted]";

/** Object keys (matched case-insensitively) whose values are never printed. */
const SENSITIVE_KEYS = new Set([
  "authorization",
  "cookie",
  "signature",
  "secret",
  "secretencrypted",
  "secret_encrypted",
  "apikey",
  "api_key",
  "apikeyhash",
  "api_key_hash",
  "password",
  "passwordhash",
  "phone",
  "phonenumber",
  "fromnumber",
  "tonumber",
  "from_number",
  "to_number",
]);

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase());
}

/** Deep-copy a context value, replacing sensitive-keyed values. */
function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    if (value instanceof Error) return value;
    if (value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(
      value as Record<string, unknown>,
    )) {
      out[key] = isSensitiveKey(key) ? REDACTED : redact(entry);
    }
    return out;
  }
  return value;
}

function formatScalar(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (value instanceof Date) return value.toISOString();
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
    case "bigint":
      return String(value);
    default:
      return JSON.stringify(redact(value)) ?? String(value);
  }
}

function formatErrorValue(error: unknown): string {
  if (error instanceof Error) {
    return error.stack ?? `${error.name}: ${error.message}`;
  }
  if (
    error !== null &&
    typeof error === "object" &&
    "stack" in error &&
    typeof (error as { stack?: unknown }).stack === "string"
  ) {
    return (error as { stack: string }).stack;
  }
  if (
    error !== null &&
    typeof error === "object" &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    const record = error as Record<string, unknown>;
    const name = typeof record.name === "string" ? `${record.name}: ` : "";
    return `${name}${String(record.message)}`;
  }
  return formatScalar(redact(error));
}

interface ParsedArgs {
  message: string;
  context: Record<string, unknown>;
}

function parseArgs(args: unknown[]): ParsedArgs {
  let message = "";
  const context: Record<string, unknown> = {};

  for (const arg of args) {
    if (typeof arg === "string") {
      if (!message) message = arg;
      else context.message2 = arg;
    } else if (arg !== null && typeof arg === "object") {
      Object.assign(context, arg as Record<string, unknown>);
    } else if (arg !== undefined) {
      context.value = arg;
    }
  }

  return { message, context };
}

function createLoggerInternal(config: {
  level: LogLevel;
  bindings: Record<string, unknown>;
  destination?: LogDestination;
}): Logger {
  const threshold = SEVERITY[config.level];

  function emit(level: Exclude<LogLevel, "silent">, args: unknown[]): void {
    if (SEVERITY[level] < threshold) return;

    const { message, context: callContext } = parseArgs(args);
    const context: Record<string, unknown> = {
      ...config.bindings,
      ...callContext,
    };

    const { err, ...rest } = context;
    const parts: string[] = [];
    for (const [key, value] of Object.entries(rest)) {
      if (value === undefined) continue;
      const formatted = isSensitiveKey(key)
        ? REDACTED
        : formatScalar(redact(value));
      parts.push(`${key}=${formatted}`);
    }

    let line = `${PREFIX[level]} ${message || "(no message)"}`;
    if (parts.length > 0) line += ` ${parts.join(" ")}`;
    if (err !== undefined) {
      line += `\n${formatErrorValue(err)}`;
    }

    if (config.destination) {
      config.destination.write(`${line}\n`);
      return;
    }
    if (level === "warn") {
      console.warn(line);
    } else if (level === "error" || level === "fatal") {
      console.error(line);
    } else {
      console.log(line);
    }
  }

  const logger: Logger = {
    level: config.level,
    fatal: (...args: unknown[]) => emit("fatal", args),
    error: (...args: unknown[]) => emit("error", args),
    warn: (...args: unknown[]) => emit("warn", args),
    info: (...args: unknown[]) => emit("info", args),
    debug: (...args: unknown[]) => emit("debug", args),
    trace: (...args: unknown[]) => emit("trace", args),
    child: (bindings: Record<string, unknown>) =>
      createLoggerInternal({
        level: config.level,
        bindings: { ...config.bindings, ...bindings },
        destination: config.destination,
      }),
  };

  return logger;
}

function normalizeLevel(level: string): LogLevel {
  return level in SEVERITY ? (level as LogLevel) : "info";
}

export function createLogger(options: LoggerOptions): Logger {
  return createLoggerInternal({
    level: normalizeLevel(options.level),
    bindings: {},
    destination: options.destination,
  });
}
