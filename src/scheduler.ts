#!/usr/bin/env node
/**
 * Standalone retry-scheduler entrypoint.
 *
 * Runs only the background scheduler (no HTTP server) for deployments that
 * scale scheduling separately from the API:
 *
 *   npm run build && node dist/scheduler.js
 *
 * The main server also starts the scheduler in-process unless
 * RETRY_SCHEDULER_ENABLED=false — enable it in exactly one place.
 */

import { existsSync } from "node:fs";

import { ConfigError, loadConfig } from "./config.js";
import { createDbClient } from "./db/client.js";
import { toLogError } from "./helpers/errors.js";
import { createLogger } from "./helpers/logger.js";
import { createRetryScheduler } from "./services/retry-scheduler.service.js";
import { decodeEncryptionKey } from "./helpers/crypto.js";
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
    applicationName: `${config.SERVICE_NAME}-scheduler`,
  });

  const scheduler = createRetryScheduler(db.sql, {
    maxAttempts: config.RETRY_MAX_ATTEMPTS,
    batchSize: config.RETRY_BATCH_SIZE,
    intervalMs: config.RETRY_SCHEDULER_INTERVAL_MS,
    logger,
  });
  scheduler.start();

  const customerWebhooks = createCustomerWebhookService({
    sql: db.sql,
    encryptionKey: decodeEncryptionKey(config.SECRET_ENCRYPTION_KEY),
    logger,
    deliveryRetry: {
      maxAttempts: config.CUSTOMER_WEBHOOK_MAX_ATTEMPTS,
      baseDelayMs: config.CUSTOMER_WEBHOOK_RETRY_BASE_DELAY_MS,
    },
  });
  customerWebhooks.startRetryLoop(config.CUSTOMER_WEBHOOK_RETRY_INTERVAL_MS);

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "scheduler_shutdown_started");
    scheduler.stop();
    customerWebhooks.stopRetryLoop();
    await db.close();
    logger.info({ signal }, "scheduler_shutdown_complete");
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error: unknown) => {
  console.error("Fatal error during scheduler startup:", toLogError(error));
  process.exit(1);
});
