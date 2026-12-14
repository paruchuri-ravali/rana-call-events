import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/lib/logger.js";

function captureLogs() {
  const lines: Record<string, unknown>[] = [];

  const destination = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim().length > 0) lines.push(JSON.parse(line) as Record<string, unknown>);
      }
      callback();
    },
  });

  return { lines, destination };
}

const loggerOptions = {
  level: "info",
  serviceName: "rana-call-events",
  serviceVersion: "0.1.0",
};

describe("createLogger redaction", () => {
  it("redacts secrets, signatures, API keys and phone numbers", () => {
    const { lines, destination } = captureLogs();
    const logger = createLogger({ ...loggerOptions, destination });

    logger.info(
      {
        authorization: "Bearer rk_live_super_secret",
        signature: "v1=deadbeef",
        apiKey: "rk_live_abc123",
        phone: "+15551234567",
        nested: { secret: "whsec_123", phoneNumber: "+15559876543" },
        deliveryId: "dlv_123",
      },
      "delivery_attempted",
    );

    const raw = JSON.stringify(lines);
    expect(raw).not.toContain("rk_live_super_secret");
    expect(raw).not.toContain("rk_live_abc123");
    expect(raw).not.toContain("deadbeef");
    expect(raw).not.toContain("whsec_123");
    expect(raw).not.toContain("5551234567");
    expect(raw).not.toContain("5559876543");
    expect(raw).toContain("[redacted]");
    expect(raw).toContain("dlv_123");
  });

  it("adds service metadata and a level label to every line", () => {
    const { lines, destination } = captureLogs();
    const logger = createLogger({ ...loggerOptions, destination });

    logger.info({ requestId: "req-12345678" }, "request_completed");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      service: "rana-call-events",
      version: "0.1.0",
      level: "info",
      msg: "request_completed",
      requestId: "req-12345678",
    });
  });
});
