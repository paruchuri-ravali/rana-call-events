import { existsSync } from "node:fs";
import { ConfigError, loadConfig } from "../config.js";
import { createDbClient } from "./client.js";
import { DEV_SEED, seedDemoData } from "./seed.js";

/**
 * CLI wrapper: `pnpm db:seed`
 * Prints the development API keys once; they are not recoverable from the
 * database (only their HMAC digests are stored).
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

// Defense in depth: seedDemoData also refuses production, but fail here
// before opening a database connection at all.
if (config.NODE_ENV === "production") {
  console.error("Refusing to seed development data in production");
  process.exit(1);
}

const client = createDbClient({
  url: config.DATABASE_URL,
  max: 1,
  ssl: config.DATABASE_SSL,
  applicationName: `${config.SERVICE_NAME}-seed`,
});

try {
  const summary = await seedDemoData(client.sql, {
    nodeEnv: config.NODE_ENV,
    apiKeyPepper: config.API_KEY_PEPPER,
    secretEncryptionKey: config.SECRET_ENCRYPTION_KEY,
  });

  console.log("Development seed complete:", summary);
  console.log("\nDevelopment API keys (never use in production):");
  for (const key of DEV_SEED.apiKeys) {
    console.log(`  ${key.workspaceId}  ${key.plaintext}`);
  }
  console.log("\nProvider account ids for webhook URLs:");
  for (const account of DEV_SEED.providerAccounts) {
    console.log(`  ${account.externalAccountId}  ${account.id}`);
  }
} catch (error) {
  console.error(
    "Seed failed:",
    error instanceof Error ? error.message : "unknown error",
  );
  process.exitCode = 1;
} finally {
  await client.close();
}
