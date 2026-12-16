import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { createApp } from "../../src/http/app.js";
import { Errors } from "../../src/helpers/errors.js";
import { createLogger } from "../../src/helpers/logger.js";
import type {
  IngestWebhookInput,
  IngestWebhookResult,
  WebhookService,
} from "../../src/handlers/webhook-handler.js";
import {
  buildCompletedEvent,
  signWebhookHeader,
  TEST_NOW_SECONDS,
  TEST_SIGNING_SECRET,
} from "../helpers/webhook.js";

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

function fakeService(
  ingest: (input: IngestWebhookInput) => Promise<IngestWebhookResult>,
): WebhookService {
  return { ingest };
}

function buildApp(
  service: WebhookService,
  maxBodyBytes = 262_144,
  appLogger = logger,
) {
  return createApp({
    config,
    logger: appLogger,
    checkDatabase: async () => undefined,
    sql: {} as any,
    repository: {} as any,
    webhooks: { service, maxBodyBytes },
  });
}

const BODY = JSON.stringify(buildCompletedEvent({ id: "evt_route" }));

function signedHeaders(overrides: Record<string, string> = {}) {
  return {
    "content-type": "application/json",
    "x-provider-signature": signWebhookHeader({
      secret: TEST_SIGNING_SECRET,
      timestamp: TEST_NOW_SECONDS,
      body: BODY,
    }),
    ...overrides,
  };
}

describe("provider webhook route", () => {
  it("accepts a new event with 202 and passes the exact raw bytes to the service", async () => {
    const ingest = vi.fn<WebhookService["ingest"]>(async () => ({
      outcome: "accepted",
      eventId: "event-1",
      retried: false,
    }));
    const app = buildApp(fakeService(ingest));

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: BODY,
      },
    );
    const json = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(202);
    expect(json).toEqual({
      status: "accepted",
      event_id: "event-1",
      duplicate: false,
    });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(Buffer.from(ingest.mock.calls[0]![0].rawBody).toString("utf8")).toBe(
      BODY,
    );
    expect(ingest.mock.calls[0]![0].signatureHeader).toBe(
      signedHeaders()["x-provider-signature"],
    );
  });

  it("returns 202 with retried for a failed event requeued on the same row", async () => {
    const app = buildApp(
      fakeService(async () => ({
        outcome: "accepted",
        eventId: "event-1",
        retried: true,
      })),
    );

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: BODY,
      },
    );
    const json = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(202);
    expect(json).toEqual({
      status: "accepted",
      event_id: "event-1",
      duplicate: true,
      retried: true,
    });
  });

  it("returns 200 for a duplicate delivery", async () => {
    const app = buildApp(
      fakeService(async () => ({ outcome: "duplicate", eventId: "event-1" })),
    );

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: BODY,
      },
    );
    const json = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(json).toEqual({
      status: "duplicate",
      event_id: "event-1",
      duplicate: true,
    });
  });

  it("maps invalid signatures to a 401 envelope", async () => {
    const app = buildApp(
      fakeService(async () => {
        throw Errors.invalidSignature();
      }),
    );

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: BODY,
      },
    );
    const json = (await response.json()) as { error: Record<string, unknown> };

    expect(response.status).toBe(401);
    expect(json.error).toMatchObject({
      code: "invalid_signature",
      retryable: false,
    });
    expect(json.error.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ["malformed_json", 400],
    ["invalid_payload", 400],
    ["unsupported_event_type", 422],
    ["not_found", 404],
  ] as const)("maps %s to the expected status", async (code, status) => {
    const app = buildApp(
      fakeService(async () => {
        if (code === "malformed_json") throw Errors.malformedJson();
        if (code === "invalid_payload") throw Errors.invalidPayload();
        if (code === "unsupported_event_type")
          throw Errors.unsupportedEventType();
        throw Errors.notFound("Provider account not found");
      }),
    );

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: BODY,
      },
    );
    const json = (await response.json()) as { error: { code: string } };

    expect(response.status).toBe(status);
    expect(json.error.code).toBe(code);
  });

  it("rejects missing or non-JSON content types without calling the service", async () => {
    const ingest = vi.fn<WebhookService["ingest"]>(async () => ({
      outcome: "duplicate",
      eventId: "event-1",
    }));
    const app = buildApp(fakeService(ingest));

    const missing = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: {
          "x-provider-signature": signedHeaders()["x-provider-signature"],
        },
        body: BODY,
      },
    );
    expect(missing.status).toBe(415);

    const text = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders({ "content-type": "text/plain" }),
        body: BODY,
      },
    );
    expect(text.status).toBe(415);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("rejects a non-identity content encoding", async () => {
    const app = buildApp(
      fakeService(async () => ({ outcome: "duplicate", eventId: "event-1" })),
    );

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders({ "content-encoding": "gzip" }),
        body: BODY,
      },
    );
    expect(response.status).toBe(415);
  });

  it("rejects a body above the configured limit with 413", async () => {
    const ingest = vi.fn<WebhookService["ingest"]>(async () => ({
      outcome: "duplicate",
      eventId: "event-1",
    }));
    const app = buildApp(fakeService(ingest), 32);

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: BODY,
      },
    );
    const json = (await response.json()) as { error: { code: string } };

    expect(response.status).toBe(413);
    expect(json.error.code).toBe("payload_too_large");
    expect(ingest).not.toHaveBeenCalled();
  });

  it("rejects a streamed body above the limit even without content-length", async () => {
    const ingest = vi.fn<WebhookService["ingest"]>(async () => ({
      outcome: "duplicate",
      eventId: "event-1",
    }));
    const app = buildApp(fakeService(ingest), 5);

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("123456"));
        controller.close();
      },
    });

    const request = new Request(
      "http://localhost/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: stream,
        duplex: "half",
      } as RequestInit,
    );

    const response = await app.request(request);
    expect(response.status).toBe(413);
    expect(ingest).not.toHaveBeenCalled();
  });

  it("returns a retryable 503 without leaking the database error", async () => {
    const app = buildApp(
      fakeService(async () => {
        throw Object.assign(Errors.serviceUnavailable(), {
          cause: new Error("connect ECONNREFUSED postgres://rana:secret@db"),
        });
      }),
    );

    const response = await app.request(
      "/v1/webhooks/providers/demo/acct_acme_demo",
      {
        method: "POST",
        headers: signedHeaders(),
        body: BODY,
      },
    );
    const raw = await response.text();

    expect(response.status).toBe(503);
    expect(raw).toContain("service_unavailable");
    expect(raw).toContain('"retryable":true');
    expect(raw).not.toContain("ECONNREFUSED");
    expect(raw).not.toContain("secret");
    expect(raw).not.toContain("postgres://");
  });

  it("does not log signatures, bodies or phone numbers", async () => {
    const lines: string[] = [];
    const captureLogger = createLogger({
      level: "info",
      serviceName: "rana-call-events",
      serviceVersion: "test",
      destination: {
        write(chunk: string) {
          lines.push(chunk);
        },
      },
    });

    const app = buildApp(
      fakeService(async () => {
        throw Errors.invalidSignature();
      }),
      262_144,
      captureLogger,
    );

    await app.request("/v1/webhooks/providers/demo/acct_acme_demo", {
      method: "POST",
      headers: signedHeaders(),
      body: BODY,
    });

    const logs = lines.join("\n");
    expect(logs).toContain("request_rejected");
    expect(logs).not.toContain(TEST_SIGNING_SECRET);
    expect(logs).not.toContain(signedHeaders()["x-provider-signature"]);
    expect(logs).not.toContain("+15550000001");
    expect(logs).not.toContain("+15550000002");
    expect(logs).not.toContain('"duration_seconds"');
  });
});
