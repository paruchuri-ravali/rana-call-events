import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/helpers/logger.js";

function captureLogs() {
  const lines: string[] = [];

  const destination = new Writable({
    write(chunk, _encoding, callback) {
      for (const line of chunk.toString().split("\n")) {
        if (line.trim().length > 0) lines.push(line);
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

    const raw = lines.join("\n");
    expect(raw).not.toContain("rk_live_super_secret");
    expect(raw).not.toContain("rk_live_abc123");
    expect(raw).not.toContain("deadbeef");
    expect(raw).not.toContain("whsec_123");
    expect(raw).not.toContain("5551234567");
    expect(raw).not.toContain("5559876543");
    expect(raw).toContain("[redacted]");
    expect(raw).toContain("dlv_123");
    expect(raw).toContain("[INFO] delivery_attempted");
  });

  it("prints a readable prefix, the message and context values", () => {
    const { lines, destination } = captureLogs();
    const logger = createLogger({ ...loggerOptions, destination });

    logger.info({ requestId: "req-12345678" }, "request_completed");

    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("[INFO] request_completed requestId=req-12345678");
  });

  it("keeps child bindings (request id) on every line", () => {
    const { lines, destination } = captureLogs();
    const logger = createLogger({ ...loggerOptions, destination });

    logger
      .child({ requestId: "req-99999999" })
      .warn({ status: 503 }, "readiness_failed");

    expect(lines[0]).toContain("[WARN] readiness_failed");
    expect(lines[0]).toContain("requestId=req-99999999");
    expect(lines[0]).toContain("status=503");
  });

  it("prints error messages with stack traces on error lines", () => {
    const { lines, destination } = captureLogs();
    const logger = createLogger({ ...loggerOptions, destination });

    logger.error(
      { err: new Error("database connection failed") },
      "startup_failed",
    );

    const raw = lines.join("\n");
    expect(raw).toContain("[ERROR] startup_failed");
    expect(raw).toContain("database connection failed");
    expect(raw).toContain("Error:");
  });

  it("honours the configured level (debug suppressed at info, silent mutes all)", () => {
    const { lines, destination } = captureLogs();
    const logger = createLogger({ ...loggerOptions, destination });

    logger.debug("chatty_debug_line");
    logger.info("visible_info_line");
    expect(lines.join("\n")).not.toContain("chatty_debug_line");
    expect(lines.join("\n")).toContain("[INFO] visible_info_line");

    const silentLines: string[] = [];
    const silent = createLogger({
      ...loggerOptions,
      level: "silent",
      destination: {
        write(chunk: string) {
          silentLines.push(chunk);
        },
      },
    });
    silent.error("must_not_appear");
    expect(silentLines).toEqual([]);
  });
});
