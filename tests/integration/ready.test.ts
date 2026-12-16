import { afterAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createDbClient, pingDatabase } from "../../src/db/client.js";
import { createPostgresWebhookRepository } from "../../src/db/repositories/provider-events.js";
import { createApp } from "../../src/http/app.js";
import { createLogger } from "../../src/helpers/logger.js";

/**
 * These tests talk to the real PostgreSQL from docker-compose: readiness is
 * only meaningful if we prove it against a live database.
 *
 * Start it with `npm run db:up`, then `npm run test:integration`.
 */

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  "postgres://rana:rana_dev_password@localhost:5433/rana_call_events_test";

const db = createDbClient({
  url: databaseUrl,
  max: 2,
  ssl: false,
  applicationName: "rana-call-events-test",
});

const logger = createLogger({
  level: "silent",
  serviceName: "rana-call-events",
  serviceVersion: "test",
});

afterAll(async () => {
  await db.close();
});

describe("PostgreSQL connectivity", () => {
  it("connects to the dedicated test database", async () => {
    const [row] = await db.sql<
      { database: string }[]
    >`select current_database() as database`;
    expect(row?.database).toBe("rana_call_events_test");
  });

  it("pings successfully", async () => {
    await expect(pingDatabase(db.sql)).resolves.toBeUndefined();
  });

  it("serves /ready with the real database check", async () => {
    const app = createApp({
      config: loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: databaseUrl,
        API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
        SECRET_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
      }),
      logger,
      checkDatabase: () => pingDatabase(db.sql),
      sql: db.sql,
      repository: createPostgresWebhookRepository(db.sql),
    });

    const response = await app.request("/ready");
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: "ready", checks: { database: "up" } });
  });
});
