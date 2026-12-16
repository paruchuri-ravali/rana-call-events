import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/http/app.js";
import { AppError } from "../../src/helpers/errors.js";
import { createLogger } from "../../src/helpers/logger.js";

const config = loadConfig({
  NODE_ENV: "test",
  DATABASE_URL: "postgres://user:pass@localhost:5432/rana_test",
  API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
  SECRET_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
});

const logger = createLogger({
  level: "silent",
  serviceName: "rana-call-events",
  serviceVersion: "test",
});

function buildApp(checkDatabase: () => Promise<void> = async () => undefined) {
  return createApp({
    config,
    logger,
    checkDatabase,
    sql: {} as any,
    repository: {} as any,
  });
}

describe("health endpoints", () => {
  it("returns liveness without touching the database", async () => {
    let checked = false;
    const app = buildApp(async () => {
      checked = true;
    });

    const response = await app.request("/health");
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      status: "ok",
      service: "rana-call-events",
      version: "0.1.0",
    });
    expect(typeof body.uptime_seconds).toBe("number");
    expect(checked).toBe(false);
  });

  it("reports ready when the database responds", async () => {
    const response = await buildApp().request("/ready");
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ status: "ready", checks: { database: "up" } });
  });

  it("reports 503 without leaking the failure cause", async () => {
    const app = buildApp(async () => {
      throw new Error("password authentication failed for user rana");
    });

    const response = await app.request("/ready");
    const raw = await response.text();

    expect(response.status).toBe(503);
    expect(raw).toContain("not_ready");
    expect(raw).not.toContain("password");
    expect(raw).not.toContain("rana");
  });

  it("times out a hung database check instead of hanging the request", async () => {
    const app = createApp({
      config: loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: "postgres://user:pass@localhost:5432/rana_test",
        API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
        SECRET_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
        READINESS_TIMEOUT_MS: "100",
      }),
      logger,
      checkDatabase: () => new Promise<void>(() => undefined),
      sql: {} as any,
      repository: {} as any,
    });

    const response = await app.request("/ready");
    expect(response.status).toBe(503);
  });
});

describe("request context", () => {
  it("echoes a safe client-supplied request id", async () => {
    const response = await buildApp().request("/health", {
      headers: { "x-request-id": "client-req-12345" },
    });

    expect(response.headers.get("x-request-id")).toBe("client-req-12345");
  });

  it("replaces an unsafe request id instead of reflecting it", async () => {
    const response = await buildApp().request("/health", {
      headers: { "x-request-id": "<script>alert(1)</script>" },
    });

    const requestId = response.headers.get("x-request-id");
    expect(requestId).not.toBe("<script>alert(1)</script>");
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("error handling", () => {
  it("returns the uniform envelope for unknown routes", async () => {
    const response = await buildApp().request("/does-not-exist");
    const body = (await response.json()) as {
      error: { code: string; message: string; request_id: string };
    };

    expect(response.status).toBe(404);
    expect(body.error.code).toBe("not_found");
    expect(body.error.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("maps AppError to its status and message", async () => {
    const app = buildApp();
    app.get("/__test/forbidden", () => {
      throw new AppError({
        code: "forbidden",
        status: 403,
        message: "No access",
      });
    });

    const response = await app.request("/__test/forbidden");
    const body = (await response.json()) as {
      error: { code: string; message: string };
    };

    expect(response.status).toBe(403);
    expect(body.error).toMatchObject({
      code: "forbidden",
      message: "No access",
    });
  });

  it("hides internal error details from the client", async () => {
    const app = buildApp();
    app.get("/__test/boom", () => {
      throw new Error("connection string postgres://rana:secret@db");
    });

    const response = await app.request("/__test/boom");
    const raw = await response.text();

    expect(response.status).toBe(500);
    expect(raw).toContain("internal_error");
    expect(raw).not.toContain("secret");
    expect(raw).not.toContain("postgres://");
  });
});
