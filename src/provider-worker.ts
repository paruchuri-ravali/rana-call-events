#!/usr/bin/env node
/**
 * Standalone provider-event worker entrypoint.
 *
 * Claims provider events and processes them atomically, without the HTTP
 * server. The main server also runs a worker in-process unless
 * PROVIDER_WORKER_ENABLED=false — run it in exactly one place (any number
 * of worker processes is safe: claiming is atomic).
 *
 *   npm run build && node dist/provider-worker.js
 */

import { existsSync } from "node:fs";

import { ConfigError, loadConfig } from "./config.js";
import { createDbClient } from "./db/client.js";
import { createPostgresWebhookRepository } from "./db/repositories/provider-events.js";
import { toLogError } from "./helpers/errors.js";
import { createLogger } from "./helpers/logger.js";
import { decodeEncryptionKey } from "./helpers/crypto.js";
import { createProviderEventWorker } from "./services/provider-event-worker.service.js";
import { createCustomerWebhookService } from "./services/customer-webhook.service.js";

async function main(): Promise<void> {
  const envFile = process.env.ENV_FILE ?? ".env";
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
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
    applicationName: `${config.SERVICE_NAME}-worker`,
  });

  const worker = createProviderEventWorker(
    db.sql,
    createPostgresWebhookRepository(db.sql),
    {
      batchSize: config.PROVIDER_WORKER_BATCH_SIZE,
      pollIntervalMs: config.PROVIDER_WORKER_POLL_INTERVAL_MS,
      logger,
      customerWebhooks: createCustomerWebhookService({
        sql: db.sql,
        encryptionKey: decodeEncryptionKey(config.SECRET_ENCRYPTION_KEY),
        logger,
        deliveryRetry: {
          maxAttempts: config.CUSTOMER_WEBHOOK_MAX_ATTEMPTS,
          baseDelayMs: config.CUSTOMER_WEBHOOK_RETRY_BASE_DELAY_MS,
        },
      }),
    },
  );
  worker.start();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "provider_worker_shutdown_started");
    worker.stop();
    await db.close();
    logger.info({ signal }, "provider_worker_shutdown_complete");
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  console.error(
    "Fatal error during provider worker startup:",
    toLogError(error),
  );
  process.exit(1);
});
