import { z } from "zod";

/**
 * All runtime configuration flows through this file.
 *
 * Why a dedicated module instead of reading `process.env` everywhere?
 *  1. The process either starts with a valid configuration or fails loudly at
 *     boot. We never discover a missing variable halfway through a request.
 *  2. Every value has a type (`PORT` is a number, `DATABASE_SSL` is a boolean).
 *  3. Tests can parse an arbitrary env object without mutating `process.env`.
 */

const postgresUrl = z
  .string()
  .min(1)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "postgres:" || url.protocol === "postgresql:";
    } catch {
      return false;
    }
  }, "must be a postgres:// or postgresql:// connection string");

export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  SERVICE_NAME: z.string().min(1).default("rana-call-events"),
  SERVICE_VERSION: z.string().min(1).default("0.1.0"),

  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(10_000),
  READINESS_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),

  DATABASE_URL: postgresUrl,
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_SSL: z.stringbool().default(false),

  /** Server-side pepper for HMAC-SHA256 API-key digests. Never in the DB. */
  API_KEY_PEPPER: z.string().min(32, "must be at least 32 characters"),
  /** Base64-encoded 32-byte AES-256-GCM key for webhook/provider secrets. */
  SECRET_ENCRYPTION_KEY: z.string().refine((value) => {
    try {
      return Buffer.from(value, "base64").length === 32;
    } catch {
      return false;
    }
  }, "must be a base64-encoded 32-byte key"),

  /** Hard cap on an inbound provider webhook body, in bytes. */
  WEBHOOK_MAX_BODY_BYTES: z.coerce.number().int().min(1).max(5_242_880).default(262_144),
  /** Replay window for the `t` value in X-Provider-Signature, in seconds. */
  WEBHOOK_SIGNATURE_TOLERANCE_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(86_400)
    .default(300),

  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
});

export type Config = z.infer<typeof envSchema>;

/**
 * Thrown when the environment is invalid. Holds readable issue strings only —
 * never the offending values, because they can contain credentials.
 */
export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid environment configuration:\n- ${issues.join("\n- ")}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = envSchema.safeParse(env);

  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.map(String).join(".") || "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new ConfigError(issues);
  }

  return result.data;
}
