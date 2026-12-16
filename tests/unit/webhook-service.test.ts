import { describe, expect, it } from "vitest";
import type {
  ProviderAccountRecord,
  RecordEventInput,
  RecordEventResult,
  WebhookRepository,
} from "../../src/db/repositories/provider-events.js";
import {
  decodeEncryptionKey,
  encryptSecret,
} from "../../src/helpers/crypto.js";
import { createLogger } from "../../src/helpers/logger.js";
import {
  createWebhookService,
  type IngestWebhookInput,
} from "../../src/handlers/webhook-handler.js";
import { TEST_SECRET_ENCRYPTION_KEY } from "../helpers/test-db.js";
import {
  buildCompletedEvent,
  signWebhookHeader,
  TEST_NOW,
  TEST_NOW_SECONDS,
  TEST_PREVIOUS_SECRET,
  TEST_SIGNING_SECRET,
} from "../helpers/webhook.js";

const ENCRYPTION_KEY = decodeEncryptionKey(TEST_SECRET_ENCRYPTION_KEY);

function account(
  overrides: Partial<ProviderAccountRecord> = {},
): ProviderAccountRecord {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: "11111111-1111-4111-8111-111111111111",
    signingSecretEncrypted: encryptSecret(TEST_SIGNING_SECRET, ENCRYPTION_KEY),
    previousSigningSecretEncrypted: null,
    previousSecretExpiresAt: null,
    enabled: true,
    ...overrides,
  };
}

interface FakeRepository {
  repository: WebhookRepository;
  recordCalls: RecordEventInput[];
  accountResult: ProviderAccountRecord | null;
  recordResult: RecordEventResult;
  findError: unknown;
  recordError: unknown;
}

function fakeRepository(
  accountResult: ProviderAccountRecord | null,
): FakeRepository {
  const state: FakeRepository = {
    repository: {
      async findProviderAccount() {
        if (state.findError) throw state.findError;
        return state.accountResult;
      },
      async recordEvent(input) {
        state.recordCalls.push(input);
        if (state.recordError) throw state.recordError;
        return state.recordResult;
      },
      async claimEvent() {
        return null;
      },
      async listExpiredProcessingEvents() {
        return [];
      },
      async listWorkspacesWithPendingEvents() {
        return [];
      },
      async reclaimEvent() {
        return false;
      },
      async recordProcessingFailure() {
        return undefined;
      },
      async scheduleRequeue() {
        return undefined;
      },
      async getEventFailureCount() {
        return null;
      },
      async getDeadLetterEvents() {
        return [];
      },
      async replayDeadLetterEvent() {
        return undefined;
      },
      async getDashboardStats() {
        return {
          events: {
            total: 0,
            received: 0,
            processing: 0,
            processed: 0,
            failed: 0,
          },
          dlq: 0,
          totalDurationSeconds: 0,
          totalBillableUnits: 0,
          deliveries: { delivered: 0, failed: 0, deadLetter: 0 },
        };
      },
      async listEvents() {
        return { items: [], total: 0 };
      },
      async getEventDetail() {
        return null;
      },
      async getWorkspaceOverview() {
        return null;
      },
      async listProviderAccountsForDashboard() {
        return [];
      },
      async listCalls() {
        return { items: [], total: 0 };
      },
      async getUsageOverview() {
        return { months: [], corrections: [] };
      },
      async findFirstProviderAccountByWorkspace() {
        return null;
      },
    },
    recordCalls: [],
    accountResult,
    recordResult: {
      outcome: "accepted",
      eventId: "event-uuid",
      retried: false,
    },
    findError: undefined,
    recordError: undefined,
  };

  return state;
}

function captureLogger() {
  const lines: string[] = [];
  const logger = createLogger({
    level: "info",
    serviceName: "rana-call-events",
    serviceVersion: "test",
    destination: {
      write(chunk: string) {
        lines.push(chunk);
      },
    },
  });
  return { logger, lines };
}

function serviceFor(repository: WebhookRepository, now = TEST_NOW) {
  return createWebhookService({
    repository,
    encryptionKey: ENCRYPTION_KEY,
    signatureToleranceSeconds: 300,
    now: () => now,
  });
}

function ingestInput(
  overrides: Partial<IngestWebhookInput> = {},
): IngestWebhookInput {
  const body = JSON.stringify(
    buildCompletedEvent({ id: "evt_service", call: { id: "call_service" } }),
  );

  return {
    provider: "demo",
    externalAccountId: "acct_acme_demo",
    rawBody: Buffer.from(body, "utf8"),
    signatureHeader: signWebhookHeader({
      secret: TEST_SIGNING_SECRET,
      timestamp: TEST_NOW_SECONDS,
      body,
    }),
    logger: captureLogger().logger,
    ...overrides,
  };
}

describe("webhook service", () => {
  it("persists under the authenticated account and workspace, not body values", async () => {
    const state = fakeRepository(account());
    const service = serviceFor(state.repository);

    const body = JSON.stringify(
      buildCompletedEvent({
        id: "evt_service",
        call: {
          id: "call_service",
          workspace_id: "22222222-2222-4222-8222-222222222222",
        },
      }),
    );

    const result = await service.ingest(
      ingestInput({
        rawBody: Buffer.from(body, "utf8"),
        signatureHeader: signWebhookHeader({
          secret: TEST_SIGNING_SECRET,
          timestamp: TEST_NOW_SECONDS,
          body,
        }),
      }),
    );

    expect(result).toEqual({
      outcome: "accepted",
      eventId: "event-uuid",
      retried: false,
    });
    expect(state.recordCalls).toHaveLength(1);
    expect(state.recordCalls[0]).toMatchObject({
      workspaceId: "11111111-1111-4111-8111-111111111111",
      providerAccountId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      providerEventId: "evt_service",
      signatureTimestamp: new Date(TEST_NOW_SECONDS * 1000),
    });
    expect(state.recordCalls[0]?.payload).not.toHaveProperty("workspace_id");
    expect(
      state.recordCalls[0]?.payload.call as Record<string, unknown> | undefined,
    ).not.toHaveProperty("workspace_id");
  });

  it("returns the duplicate and retry outcomes from the repository", async () => {
    const state = fakeRepository(account());
    const service = serviceFor(state.repository);

    state.recordResult = { outcome: "duplicate", eventId: "existing-uuid" };
    await expect(service.ingest(ingestInput())).resolves.toEqual({
      outcome: "duplicate",
      eventId: "existing-uuid",
    });

    state.recordResult = {
      outcome: "accepted",
      eventId: "existing-uuid",
      retried: true,
    };
    await expect(service.ingest(ingestInput())).resolves.toEqual({
      outcome: "accepted",
      eventId: "existing-uuid",
      retried: true,
    });
  });

  it("returns 404 for an unknown account and never touches the repository write path", async () => {
    const state = fakeRepository(null);
    const service = serviceFor(state.repository);

    await expect(service.ingest(ingestInput())).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
    expect(state.recordCalls).toHaveLength(0);
  });

  it("treats a disabled account as unavailable", async () => {
    const state = fakeRepository(account({ enabled: false }));
    const service = serviceFor(state.repository);

    await expect(service.ingest(ingestInput())).rejects.toMatchObject({
      code: "not_found",
      status: 404,
    });
    expect(state.recordCalls).toHaveLength(0);
  });

  it("returns 500, not 401, when the stored secret cannot be decrypted", async () => {
    const state = fakeRepository(
      account({ signingSecretEncrypted: "v1.bad.bad.bad" }),
    );
    const service = serviceFor(state.repository);

    await expect(service.ingest(ingestInput())).rejects.toMatchObject({
      code: "internal_error",
      status: 500,
    });
    expect(state.recordCalls).toHaveLength(0);
  });

  it("accepts the previous secret during its grace window", async () => {
    const state = fakeRepository(
      account({
        previousSigningSecretEncrypted: encryptSecret(
          TEST_PREVIOUS_SECRET,
          ENCRYPTION_KEY,
        ),
        previousSecretExpiresAt: new Date(TEST_NOW.getTime() + 60_000),
      }),
    );
    const service = serviceFor(state.repository);

    const body = JSON.stringify(buildCompletedEvent({ id: "evt_previous" }));
    const result = await service.ingest(
      ingestInput({
        rawBody: Buffer.from(body, "utf8"),
        signatureHeader: signWebhookHeader({
          secret: TEST_PREVIOUS_SECRET,
          timestamp: TEST_NOW_SECONDS,
          body,
        }),
      }),
    );

    expect(result.outcome).toBe("accepted");
  });

  it("rejects the previous secret after it expires", async () => {
    const state = fakeRepository(
      account({
        previousSigningSecretEncrypted: encryptSecret(
          TEST_PREVIOUS_SECRET,
          ENCRYPTION_KEY,
        ),
        previousSecretExpiresAt: new Date(TEST_NOW.getTime() - 1),
      }),
    );
    const service = serviceFor(state.repository);

    const body = JSON.stringify(buildCompletedEvent({ id: "evt_previous" }));
    await expect(
      service.ingest(
        ingestInput({
          rawBody: Buffer.from(body, "utf8"),
          signatureHeader: signWebhookHeader({
            secret: TEST_PREVIOUS_SECRET,
            timestamp: TEST_NOW_SECONDS,
            body,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_signature", status: 401 });
  });

  it("rejects a bad signature before parsing or writing", async () => {
    const state = fakeRepository(account());
    const service = serviceFor(state.repository);

    await expect(
      service.ingest(
        ingestInput({
          signatureHeader: signWebhookHeader({
            secret: "wrong-secret",
            timestamp: TEST_NOW_SECONDS,
            body: "{}",
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_signature", status: 401 });
    expect(state.recordCalls).toHaveLength(0);
  });

  it("rejects malformed JSON only after the signature is valid", async () => {
    const state = fakeRepository(account());
    const service = serviceFor(state.repository);
    const rawBody = "{not-json";

    await expect(
      service.ingest(
        ingestInput({
          rawBody: Buffer.from(rawBody, "utf8"),
          signatureHeader: signWebhookHeader({
            secret: TEST_SIGNING_SECRET,
            timestamp: TEST_NOW_SECONDS,
            body: rawBody,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "malformed_json", status: 400 });
    expect(state.recordCalls).toHaveLength(0);
  });

  it("maps an unsupported event type to 422", async () => {
    const state = fakeRepository(account());
    const service = serviceFor(state.repository);
    const body = JSON.stringify(buildCompletedEvent({ type: "call.ringing" }));

    await expect(
      service.ingest(
        ingestInput({
          rawBody: Buffer.from(body, "utf8"),
          signatureHeader: signWebhookHeader({
            secret: TEST_SIGNING_SECRET,
            timestamp: TEST_NOW_SECONDS,
            body,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "unsupported_event_type", status: 422 });
    expect(state.recordCalls).toHaveLength(0);
  });

  it("maps an invalid payload to 400", async () => {
    const state = fakeRepository(account());
    const service = serviceFor(state.repository);
    const body = JSON.stringify(
      buildCompletedEvent({ call: { duration_seconds: -1 } }),
    );

    await expect(
      service.ingest(
        ingestInput({
          rawBody: Buffer.from(body, "utf8"),
          signatureHeader: signWebhookHeader({
            secret: TEST_SIGNING_SECRET,
            timestamp: TEST_NOW_SECONDS,
            body,
          }),
        }),
      ),
    ).rejects.toMatchObject({ code: "invalid_payload", status: 400 });
    expect(state.recordCalls).toHaveLength(0);
  });

  it("maps a transient database error to a retryable 503", async () => {
    const state = fakeRepository(account());
    state.findError = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const service = serviceFor(state.repository);

    await expect(service.ingest(ingestInput())).rejects.toMatchObject({
      code: "service_unavailable",
      status: 503,
      retryable: true,
    });
  });

  it("maps an unexpected database error to 500", async () => {
    const state = fakeRepository(account());
    state.recordError = new Error("syntax error in generated SQL");
    const service = serviceFor(state.repository);

    await expect(service.ingest(ingestInput())).rejects.toMatchObject({
      code: "internal_error",
      status: 500,
    });
  });

  it("never logs secrets, signatures, raw bodies or full phone numbers", async () => {
    const state = fakeRepository(account());
    const service = serviceFor(state.repository);
    const capture = captureLogger();
    const input = ingestInput({ logger: capture.logger });

    await service.ingest(input);

    const logs = capture.lines.join("\n");
    expect(logs).toContain("provider_webhook_ingested");
    expect(logs).toContain("evt_service");
    expect(logs).not.toContain(TEST_SIGNING_SECRET);
    expect(logs).not.toContain(input.signatureHeader ?? "");
    expect(logs).not.toContain("+15550000001");
    expect(logs).not.toContain("+15550000002");
  });
});
