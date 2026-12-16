import { describe, expect, it } from "vitest";
import { describeDatabase, maskPhone } from "../../src/helpers/redact.js";

describe("maskPhone", () => {
  it("keeps only the last four digits", () => {
    expect(maskPhone("+1 (555) 123-4567")).toBe("***4567");
    expect(maskPhone("+15559876543")).toBe("***6543");
  });

  it("handles missing and malformed input without throwing", () => {
    expect(maskPhone(null)).toBe("[none]");
    expect(maskPhone(undefined)).toBe("[none]");
    expect(maskPhone("")).toBe("[none]");
    expect(maskPhone("12")).toBe("[invalid]");
  });

  it("never returns the original value", () => {
    const phone = "+15551234567";
    expect(maskPhone(phone)).not.toBe(phone);
    expect(maskPhone(phone)).not.toContain("555123");
  });
});

describe("describeDatabase", () => {
  it("returns host, port and database without credentials", () => {
    const summary = describeDatabase(
      "postgres://rana:sup3r-secret@db.internal:5432/rana_call_events?sslmode=require",
    );

    expect(summary).toEqual({
      host: "db.internal",
      port: "5432",
      database: "rana_call_events",
    });
    expect(JSON.stringify(summary)).not.toContain("sup3r-secret");
    expect(JSON.stringify(summary)).not.toContain("rana:");
  });

  it("defaults the port and survives unparseable input", () => {
    expect(describeDatabase("postgres://user:pass@localhost/db").port).toBe(
      "5432",
    );
    expect(describeDatabase("not a url").host).toBe("(unparseable)");
  });
});
