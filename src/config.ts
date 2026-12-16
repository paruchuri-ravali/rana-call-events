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

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(["development", "test", "production"])
      .default("development"),
    SERVICE_NAME: z.string().min(1).default("rana-call-events"),
    SERVICE_VERSION: z.string().min(1).default("0.1.0"),

    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    SHUTDOWN_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(500)
      .max(60_000)
      .default(10_000),
    READINESS_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(10_000)
      .default(2_000),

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
    WEBHOOK_MAX_BODY_BYTES: z.coerce
      .number()
      .int()
      .min(1)
      .max(5_242_880)
      .default(262_144),
    /** Replay window for the `t` value in X-Provider-Signature, in seconds. */
    WEBHOOK_SIGNATURE_TOLERANCE_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(86_400)
      .default(300),

    /** Background retry scheduler: promotes due failed events to received. */
    RETRY_SCHEDULER_ENABLED: z.stringbool().default(true),
    RETRY_SCHEDULER_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(3_600_000)
      .default(30_000),
    /** Events with failure_count >= this are dead-lettered, never auto-retried. */
    RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).default(5),
    RETRY_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),

    /** Automatic retries for failed customer webhook deliveries. */
    CUSTOMER_WEBHOOK_RETRY_ENABLED: z.stringbool().default(true),
    CUSTOMER_WEBHOOK_MAX_ATTEMPTS: z.coerce
      .number()
      .int()
      .min(1)
      .max(20)
      .default(5),
    CUSTOMER_WEBHOOK_RETRY_BASE_DELAY_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(3_600_000)
      .default(30_000),
    CUSTOMER_WEBHOOK_RETRY_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(3_600_000)
      .default(30_000),

    /** Background provider-event worker (claim -> process loop). */
    PROVIDER_WORKER_ENABLED: z.stringbool().default(true),
    PROVIDER_WORKER_POLL_INTERVAL_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(60_000)
      .default(1_000),
    PROVIDER_WORKER_BATCH_SIZE: z.coerce
      .number()
      .int()
      .min(1)
      .max(100)
      .default(10),

    /** Dashboard origin allowed by CORS (browser calls to this API). */
    DASHBOARD_ORIGIN: z.string().min(1).default("http://localhost:5173"),
    /**
     * Enables POST /v1/demo/test-event (server-side signed test event).
     * Explicit opt-in only; keep disabled in production.
     */
    DEMO_TEST_EVENT_ENABLED: z.stringbool().default(false),
    /**
     * Demo mode only, off by default so the demo starts empty. When true, on
     * startup every workspace with no events gets one example of each state
     * (success, retry waiting, dead-letter, replayed, webhook retried and
     * dead-lettered) through the real pipeline. The same set is available on
     * demand from the Live Demo page and POST /v1/demo/examples.
     */
    DEMO_LOAD_EXAMPLES_ON_START: z.stringbool().default(false),

    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
  })
  .superRefine((data, ctx) => {
    // Production must never run with the publicly known development secrets
    // from .env.example / the test suite: anyone could then forge API keys
    // or decrypt stored webhook secrets. Messages stay generic (no values).
    if (data.NODE_ENV !== "production") return;

    if (KNOWN_DEV_PEPPERS.has(data.API_KEY_PEPPER)) {
      ctx.addIssue({
        code: "custom",
        path: ["API_KEY_PEPPER"],
        message:
          "is a known development value and must not be used in production",
      });
    }
    if (KNOWN_DEV_ENCRYPTION_KEYS.has(data.SECRET_ENCRYPTION_KEY)) {
      ctx.addIssue({
        code: "custom",
        path: ["SECRET_ENCRYPTION_KEY"],
        message:
          "is a known development value and must not be used in production",
      });
    }
  });

/** Public development-only values (repository / .env.example / tests). */
const KNOWN_DEV_PEPPERS = new Set([
  "dev-only-pepper-change-me-0123456789abcdef",
  "test-pepper-0123456789abcdef0123456789abcdef",
  "seed-test-pepper-0123456789abcdef0123456789",
]);

const KNOWN_DEV_ENCRYPTION_KEYS = new Set([
  // base64 of ASCII "0123456789abcdef0123456789abcdef" (.env.example + tests)
  "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
]);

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

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Config {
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
