import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { ConfigError, loadConfig } from "./config.js";
import { createScopedSql } from "./db/workspace-scope.js";
import { createDbClient, pingDatabase } from "./db/client.js";
import { createPostgresWebhookRepository } from "./db/repositories/provider-events.js";
import { createApp } from "./http/app.js";
import { createDemoTestEventService } from "./services/demo-test-event.service.js";
import { decodeEncryptionKey } from "./helpers/crypto.js";
import { toLogError } from "./helpers/errors.js";
import { createLogger } from "./helpers/logger.js";
import { describeDatabase } from "./helpers/redact.js";
import { createWebhookService } from "./handlers/webhook-handler.js";
import { createCustomerWebhookService } from "./services/customer-webhook.service.js";
import { createRetryScheduler } from "./services/retry-scheduler.service.js";
import { createProviderEventWorker } from "./services/provider-event-worker.service.js";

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

  // Unscoped calls behave like db.sql (system paths); calls made inside an
  // authenticated request run as the RLS-enforced tenant role.
  const sql = createScopedSql(db.sql);

  // Decode the key once: an invalid key is a startup error, not a per-request
  // failure. Individual provider secrets are decrypted per request.
  const encryptionKey = decodeEncryptionKey(config.SECRET_ENCRYPTION_KEY);
  const webhookService = createWebhookService({
    repository: createPostgresWebhookRepository(sql),
    encryptionKey,
    signatureToleranceSeconds: config.WEBHOOK_SIGNATURE_TOLERANCE_SECONDS,
  });

  const customerWebhooks = createCustomerWebhookService({
    sql: sql,
    encryptionKey,
    logger,
    deliveryRetry: {
      maxAttempts: config.CUSTOMER_WEBHOOK_MAX_ATTEMPTS,
      baseDelayMs: config.CUSTOMER_WEBHOOK_RETRY_BASE_DELAY_MS,
    },
  });

  const app = createApp({
    config,
    logger,
    checkDatabase: () => pingDatabase(sql),
    sql: sql,
    repository: createPostgresWebhookRepository(sql),
    customerWebhooks,
    webhooks: {
      service: webhookService,
      maxBodyBytes: config.WEBHOOK_MAX_BODY_BYTES,
    },
  });

  const retryScheduler = createRetryScheduler(sql, {
    maxAttempts: config.RETRY_MAX_ATTEMPTS,
    batchSize: config.RETRY_BATCH_SIZE,
    intervalMs: config.RETRY_SCHEDULER_INTERVAL_MS,
    logger,
  });
  if (config.RETRY_SCHEDULER_ENABLED) {
    retryScheduler.start();
  }
  if (config.CUSTOMER_WEBHOOK_RETRY_ENABLED) {
    customerWebhooks.startRetryLoop(config.CUSTOMER_WEBHOOK_RETRY_INTERVAL_MS);
  }

  const providerWorker = createProviderEventWorker(
    sql,
    createPostgresWebhookRepository(sql),
    {
      batchSize: config.PROVIDER_WORKER_BATCH_SIZE,
      pollIntervalMs: config.PROVIDER_WORKER_POLL_INTERVAL_MS,
      logger,
      customerWebhooks,
    },
  );
  if (config.PROVIDER_WORKER_ENABLED) {
    providerWorker.start();
  }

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

  // Demo mode: a freshly reset database starts with an example of every state
  // instead of empty pages. Only workspaces with no events are touched, so a
  // restart never adds duplicates. Delayed slightly so the built-in webhook
  // receiver on this server is already accepting connections.
  if (
    config.DEMO_TEST_EVENT_ENABLED &&
    config.DEMO_LOAD_EXAMPLES_ON_START &&
    config.PROVIDER_WORKER_ENABLED
  ) {
    const demoService = createDemoTestEventService({
      repository: createPostgresWebhookRepository(sql),
      webhookService,
      encryptionKey,
    });
    setTimeout(() => {
      void (async () => {
        const empty = await db.sql<{ id: string }[]>`
          SELECT w.id
          FROM workspaces w
          WHERE EXISTS (
                  SELECT 1 FROM provider_accounts pa
                  WHERE pa.workspace_id = w.id AND pa.enabled
                )
            AND NOT EXISTS (
                  SELECT 1 FROM provider_events pe WHERE pe.workspace_id = w.id
                )
        `;
        for (const { id } of empty) {
          await demoService.sendExamples(id, logger, config.RETRY_MAX_ATTEMPTS);
          logger.info({ workspaceId: id }, "demo_examples_loaded");
        }
      })().catch((error: unknown) => {
        logger.warn(
          { err: error instanceof Error ? error.message : String(error) },
          "demo_examples_on_start_failed",
        );
      });
    }, 1500).unref();
  }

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
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      // HTTP/2 servers do not expose closeIdleConnections; guard at runtime.
      if ("closeIdleConnections" in server) server.closeIdleConnections();
      await closed;

      retryScheduler.stop();
      customerWebhooks.stopRetryLoop();
      providerWorker.stop();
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
