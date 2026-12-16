import { describe, expect, it } from "vitest";
import { isIsoDateTime, parseIsoDateTime } from "../../src/helpers/datetime.js";

describe("parseIsoDateTime", () => {
  it("accepts UTC timestamps with and without fractional seconds", () => {
    expect(parseIsoDateTime("2026-12-14T10:00:00Z")?.toISOString()).toBe(
      "2026-12-14T10:00:00.000Z",
    );
    expect(parseIsoDateTime("2026-12-14T10:00:00.1Z")?.toISOString()).toBe(
      "2026-12-14T10:00:00.100Z",
    );
    expect(parseIsoDateTime("2026-12-14T10:00:00.12Z")?.toISOString()).toBe(
      "2026-12-14T10:00:00.120Z",
    );
    expect(parseIsoDateTime("2026-12-14T10:00:00.123Z")?.toISOString()).toBe(
      "2026-12-14T10:00:00.123Z",
    );
  });

  it("normalizes timezone offsets to the correct instant", () => {
    expect(parseIsoDateTime("2026-12-14T10:00:00+05:30")?.toISOString()).toBe(
      "2026-12-14T04:30:00.000Z",
    );
    expect(parseIsoDateTime("2026-12-14T10:00:00-08:00")?.toISOString()).toBe(
      "2026-12-14T18:00:00.000Z",
    );
    expect(parseIsoDateTime("2026-12-14T10:00:00+14:00")?.toISOString()).toBe(
      "2026-12-13T20:00:00.000Z",
    );
    expect(parseIsoDateTime("2026-12-14T10:00:00-12:00")?.toISOString()).toBe(
      "2026-12-14T22:00:00.000Z",
    );
  });

  it("accepts the leap day and the supported year bounds", () => {
    expect(isIsoDateTime("2028-02-29T10:00:00Z")).toBe(true);
    expect(isIsoDateTime("1970-01-01T00:00:00Z")).toBe(true);
    expect(isIsoDateTime("2100-12-31T23:59:59Z")).toBe(true);
  });

  it.each([
    "2026-02-30T00:00:00Z",
    "2026-04-31T10:00:00Z",
    "2027-02-29T10:00:00Z",
    "2026-13-01T10:00:00Z",
    "2026-00-10T10:00:00Z",
    "2026-12-00T10:00:00Z",
    "2026-12-32T10:00:00Z",
    "2026-12-14T24:00:00Z",
    "2026-12-14T10:60:00Z",
    "2026-12-14T10:00:60Z",
  ])("rejects impossible calendar fields: %s", (value) => {
    expect(parseIsoDateTime(value)).toBeNull();
  });

  it.each([
    "2026-12-14T10:00:00.1234Z",
    "2026-12-14T10:00:00.Z",
    "2026-12-14T10:00:00+14:01",
    "2026-12-14T10:00:00+15:00",
    "2026-12-14T10:00:00-12:01",
    "2026-12-14T10:00:00+05:60",
    "2026-12-14T10:00:00",
    "2026-12-14T10:00:00z",
    "2026-12-14 10:00:00Z",
    "2026-12-14",
    "0000-01-01T00:00:00Z",
    "1969-12-31T23:59:59Z",
    "2101-01-01T00:00:00Z",
    " 2026-12-14T10:00:00Z",
    "2026-12-14T10:00:00Z ",
  ])("rejects malformed or out-of-range values: %s", (value) => {
    expect(parseIsoDateTime(value)).toBeNull();
  });
});
