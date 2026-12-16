import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { ConfigError, loadConfig } from "../config.js";
import { createDbClient } from "./client.js";

/**
 * Apply committed migrations from `drizzle/` at runtime.
 *
 * Drizzle records applied migrations in `drizzle.__drizzle_migrations`, so
 * running this command repeatedly is safe. Nothing is applied automatically on
 * process start: deployments choose when schema changes happen.
 */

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

const migrationsFolder = resolve(process.cwd(), "drizzle");

if (!existsSync(migrationsFolder)) {
  console.error(`Migrations folder not found: ${migrationsFolder}`);
  process.exit(1);
}

const client = createDbClient({
  url: config.DATABASE_URL,
  max: 1,
  ssl: config.DATABASE_SSL,
  applicationName: `${config.SERVICE_NAME}-migrate`,
});

try {
  await migrate(client.db, { migrationsFolder });
  console.log("Migrations applied successfully.");
} catch (error) {
  // Database errors can contain SQL fragments; print only the message.
  console.error(
    "Migration failed:",
    error instanceof Error ? error.message : "unknown error",
  );
  process.exitCode = 1;
} finally {
  await client.close();
}
