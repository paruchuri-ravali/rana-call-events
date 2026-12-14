import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";

/**
 * Drizzle Kit configuration (schema generation only).
 *
 * `pnpm db:generate` diffs `src/db/schema` against the committed migrations
 * and writes SQL to `drizzle/`. The migration runner (`src/db/migrate.ts`)
 * applies those files at runtime; nothing is auto-applied on import.
 */

const envFile = process.env.ENV_FILE ?? ".env";
if (existsSync(envFile)) process.loadEnvFile(envFile);

const url = process.env.DATABASE_URL;

if (!url) {
  throw new Error("DATABASE_URL is required to run drizzle-kit");
}

export default defineConfig({
  schema: "./src/db/schema/index.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: { url },
  strict: true,
  verbose: true,
});
