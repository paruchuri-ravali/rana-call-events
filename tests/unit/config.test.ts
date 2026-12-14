import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../../src/config.js";

const baseEnv = {
  DATABASE_URL: "postgres://user:pass@localhost:5432/rana_test",
  API_KEY_PEPPER: "test-pepper-0123456789abcdef0123456789abcdef",
  SECRET_ENCRYPTION_KEY: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=",
};

describe("loadConfig", () => {
  it("parses a minimal environment and applies safe defaults", () => {
    const config = loadConfig({ ...baseEnv, NODE_ENV: "test" });

    expect(config.PORT).toBe(3000);
    expect(config.DATABASE_POOL_MAX).toBe(10);
    expect(config.DATABASE_SSL).toBe(false);
    expect(config.LOG_LEVEL).toBe("info");
    expect(config.SHUTDOWN_TIMEOUT_MS).toBe(10_000);
    expect(config.SERVICE_NAME).toBe("rana-call-events");
  });

  it("coerces numeric strings and boolean flags from the environment", () => {
    const config = loadConfig({
      ...baseEnv,
      NODE_ENV: "production",
      PORT: "8080",
      DATABASE_POOL_MAX: "25",
      DATABASE_SSL: "true",
    });

    expect(config.PORT).toBe(8080);
    expect(config.DATABASE_POOL_MAX).toBe(25);
    expect(config.DATABASE_SSL).toBe(true);
  });

  it("rejects an unknown NODE_ENV", () => {
    expect(() => loadConfig({ ...baseEnv, NODE_ENV: "staging" })).toThrow(ConfigError);
  });

  it("rejects a missing DATABASE_URL with a readable issue", () => {
    expect(() => loadConfig({ NODE_ENV: "test" })).toThrow(ConfigError);

    try {
      loadConfig({ NODE_ENV: "test" });
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const configError = error as ConfigError;
      expect(configError.issues.join("\n")).toContain("DATABASE_URL");
    }
  });

  it("rejects a non-postgres URL", () => {
    expect(() =>
      loadConfig({ ...baseEnv, DATABASE_URL: "mysql://user:pass@localhost/db" }),
    ).toThrow(ConfigError);
  });

  it("rejects an out-of-range port", () => {
    expect(() => loadConfig({ ...baseEnv, PORT: "70000" })).toThrow(ConfigError);
    expect(() => loadConfig({ ...baseEnv, PORT: "not-a-number" })).toThrow(ConfigError);
  });

  it("requires a strong API key pepper", () => {
    expect(() => loadConfig({ ...baseEnv, API_KEY_PEPPER: "too-short" })).toThrow(ConfigError);
  });

  it("requires a base64-encoded 32-byte encryption key", () => {
    expect(() =>
      loadConfig({ ...baseEnv, SECRET_ENCRYPTION_KEY: Buffer.from("short").toString("base64") }),
    ).toThrow(ConfigError);
    expect(() =>
      loadConfig({ ...baseEnv, SECRET_ENCRYPTION_KEY: "not base64 at all" }),
    ).toThrow(ConfigError);
  });

  it("never echoes credentials in its error message", () => {
    try {
      loadConfig({ ...baseEnv, DATABASE_URL: "mysql://user:sup3r-secret@localhost/db" });
      expect.unreachable("expected loadConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).not.toContain("sup3r-secret");
      expect((error as Error).message).not.toContain("mysql://");
    }
  });
});
