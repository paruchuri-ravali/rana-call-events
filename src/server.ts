import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { ConfigError, loadConfig } from "./config.js";
import { createDbClient, pingDatabase } from "./db/client.js";
import { createPostgresWebhookRepository } from "./db/repositories/provider-events.js";
import { createApp } from "./http/app.js";
import { decodeEncryptionKey } from "./lib/crypto.js";
import { toLogError } from "./lib/errors.js";
import { createLogger } from "./lib/logger.js";
import { describeDatabase } from "./lib/redact.js";
import { createWebhookService } from "./webhooks/service.js";

/**
 * Process entrypoint: load config -> build infrastructure -> listen ->
 * shut down gracefully.
 *
 * Nothing here logs a connection string, API key, secret or phone number.
 */

async function main(): Promise<void> {
  // Node's built-in .env loader (no dependency). Variables already present in
  // the real environment win, which is what containers and CI expect.
  const envFile = process.env.ENV_FILE ?? ".env";
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      // Written to stderr instead of the logger because there is no valid
      // config to build a logger from yet.
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger({
    level: config.LOG_LEVEL,
    serviceName: config.SERVICE_NAME,
    serviceVersion: config.SERVICE_VERSION,
  });

  const db = createDbClient({
    url: config.DATABASE_URL,
    max: config.DATABASE_POOL_MAX,
    ssl: config.DATABASE_SSL,
    applicationName: config.SERVICE_NAME,
  });

  // Decode the key once: an invalid key is a startup error, not a per-request
  // failure. Individual provider secrets are decrypted per request.
  const encryptionKey = decodeEncryptionKey(config.SECRET_ENCRYPTION_KEY);
  const webhookService = createWebhookService({
    repository: createPostgresWebhookRepository(db.sql),
    encryptionKey,
    signatureToleranceSeconds: config.WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  });

  const app = createApp({
    config,
    logger,
    checkDatabase: () => pingDatabase(db.sql),
    webhooks: {
      service: webhookService,
      maxBodyBytes: config.WEBHOOK_MAX_BODY_BYTES,
    },
  });

  const server = serve({ fetch: app.fetch, port: config.PORT }, (info) => {
    logger.info(
      {
        port: info.port,
        env: config.NODE_ENV,
        database: describeDatabase(config.DATABASE_URL),
      },
      "server_started",
    );
  });

  let shuttingDown = false;

  const shutdown = async (signal: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal, exitCode }, "shutdown_started");

    // Hard deadline: if a connection refuses to drain, exit anyway.
    const forceExit = setTimeout(() => {
      logger.error({ signal }, "shutdown_timed_out");
      process.exit(exitCode === 0 ? 1 : exitCode);
    }, config.SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    try {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      // HTTP/2 servers do not expose closeIdleConnections; guard at runtime.
      if ("closeIdleConnections" in server) server.closeIdleConnections();
      await closed;

      await db.close();

      clearTimeout(forceExit);
      logger.info({ signal }, "shutdown_complete");
      process.exit(exitCode);
    } catch (error) {
      logger.error({ err: toLogError(error) }, "shutdown_failed");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));

  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: toLogError(reason) }, "unhandled_rejection");
    void shutdown("unhandledRejection", 1);
  });

  process.on("uncaughtException", (error) => {
    logger.fatal({ err: toLogError(error) }, "uncaught_exception");
    void shutdown("uncaughtException", 1);
  });
}

void main().catch((error: unknown) => {
  console.error("Fatal error during startup:", toLogError(error));
  process.exit(1);
});
