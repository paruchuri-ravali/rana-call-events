import { describe, expect, it } from "vitest";
import {
  parseProviderEventPayload,
  PayloadValidationError,
  UnsupportedEventTypeError,
} from "../../src/webhooks/payload.js";
import { buildCompletedEvent } from "../helpers/webhook.js";

describe("parseProviderEventPayload", () => {
  it("normalizes a complete call.completed event", () => {
    const event = parseProviderEventPayload(
      buildCompletedEvent({
        id: "evt_full",
        sequence: "9007199254740993",
        occurredAt: "2026-12-14T10:00:00+05:30",
        call: { id: "call_full", duration_seconds: 120 },
      }),
    );

    expect(event.providerEventId).toBe("evt_full");
    expect(event.eventType).toBe("call.completed");
    expect(event.occurredAt.toISOString()).toBe("2026-12-14T04:30:00.000Z");
    expect(event.providerSequence).toBe(9007199254740993n);
    expect(event.payload).toMatchObject({
      id: "evt_full",
      type: "call.completed",
      occurred_at: "2026-12-14T04:30:00.000Z",
      sequence: "9007199254740993",
      call: {
        id: "call_full",
        direction: "inbound",
        status: "completed",
        from: "+15550000001",
        to: "+15550000002",
        started_at: "2026-12-14T09:58:00.000Z",
        ended_at: "2026-12-14T10:00:00.000Z",
        duration_seconds: 120,
      },
    });
  });

  it("accepts a minimal event without sequence, ended_at or duration", () => {
    const event = parseProviderEventPayload({
      id: "evt_min",
      type: "call.completed",
      occurred_at: "2026-12-14T10:00:00Z",
      call: {
        id: "call_min",
        direction: "outbound",
        status: "no_answer",
        from: "+15550000003",
        to: "+15550000004",
        started_at: "2026-12-14T10:00:00Z",
      },
    });

    expect(event.providerSequence).toBeNull();
    expect(event.payload).not.toHaveProperty("sequence");
    expect(event.payload.call).not.toHaveProperty("ended_at");
    expect(event.payload.call).not.toHaveProperty("duration_seconds");
  });

  it("strips workspace and account identifiers supplied by the client", () => {
    const event = parseProviderEventPayload(
      buildCompletedEvent({
        id: "evt_injected",
        call: { workspace_id: "22222222-2222-4222-8222-222222222222" },
      }),
    );

    expect(event.payload).not.toHaveProperty("workspace_id");
    expect(event.payload).not.toHaveProperty("provider_account_id");
    expect(event.payload.call).not.toHaveProperty("workspace_id");
  });

  it("rejects a missing required field", () => {
    const payload = buildCompletedEvent();
    delete payload.call;

    expect(() => parseProviderEventPayload(payload)).toThrow(PayloadValidationError);
  });

  it.each([
    ["impossible date", { occurredAt: "2026-02-30T00:00:00Z" }],
    ["missing offset", { occurredAt: "2026-12-14T10:00:00" }],
    ["lowercase z", { occurredAt: "2026-12-14T10:00:00z" }],
  ])("rejects a bad occurred_at: %s", (_label, options) => {
    expect(() => parseProviderEventPayload(buildCompletedEvent(options))).toThrow(
      PayloadValidationError,
    );
  });

  it.each([
    ["negative duration", { duration_seconds: -1 }],
    ["fractional duration", { duration_seconds: 1.5 }],
    ["oversized duration", { duration_seconds: 604_801 }],
    ["unknown direction", { direction: "sideways" }],
    ["unknown status", { status: "ringing" }],
    ["bad phone number", { from: "not-a-phone" }],
  ])("rejects an invalid call field: %s", (_label, call) => {
    expect(() =>
      parseProviderEventPayload(buildCompletedEvent({ call })),
    ).toThrow(PayloadValidationError);
  });

  it("rejects unsafe numeric sequences instead of coercing them", () => {
    expect(() =>
      parseProviderEventPayload(
        buildCompletedEvent({ sequence: Number.MAX_SAFE_INTEGER + 1 }),
      ),
    ).toThrow(PayloadValidationError);

    expect(() =>
      parseProviderEventPayload(buildCompletedEvent({ sequence: 1.5 })),
    ).toThrow(PayloadValidationError);
  });

  it("accepts an exact sequence string beyond 2^53", () => {
    const event = parseProviderEventPayload(
      buildCompletedEvent({ sequence: "9007199254740993" }),
    );

    expect(event.providerSequence).toBe(9007199254740993n);
    expect(event.payload.sequence).toBe("9007199254740993");
  });

  it("raises a distinct error for an unsupported event type", () => {
    expect(() =>
      parseProviderEventPayload(
        buildCompletedEvent({ type: "call.ringing" }),
      ),
    ).toThrow(UnsupportedEventTypeError);
  });
});
