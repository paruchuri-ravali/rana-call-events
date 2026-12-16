import { describe, expect, it } from "vitest";
import {
  compareSequences,
  parseOptionalProviderSequence,
  parseProviderSequence,
  sequenceFromDate,
  sequenceToJson,
  SequenceError,
} from "../../src/helpers/sequence.js";

describe("parseProviderSequence", () => {
  it("accepts bigints unchanged", () => {
    expect(parseProviderSequence(9_007_199_254_740_993n)).toBe(
      9_007_199_254_740_993n,
    );
    expect(parseProviderSequence(0n)).toBe(0n);
  });

  it("accepts safe integer numbers", () => {
    expect(parseProviderSequence(42)).toBe(42n);
    expect(parseProviderSequence(Number.MAX_SAFE_INTEGER)).toBe(
      BigInt(Number.MAX_SAFE_INTEGER),
    );
  });

  it("rejects numbers that cannot be represented exactly", () => {
    expect(() => parseProviderSequence(Number.MAX_SAFE_INTEGER + 1)).toThrow(
      SequenceError,
    );
    expect(() => parseProviderSequence(1.5)).toThrow(SequenceError);
    expect(() => parseProviderSequence(Number.NaN)).toThrow(SequenceError);
  });

  it("accepts decimal strings, including values beyond 2^53", () => {
    expect(parseProviderSequence("9007199254740993")).toBe(
      9_007_199_254_740_993n,
    );
    expect(parseProviderSequence("0")).toBe(0n);
  });

  it("rejects invalid strings instead of coercing them", () => {
    expect(() => parseProviderSequence("12.5")).toThrow(SequenceError);
    expect(() => parseProviderSequence("-1")).toThrow(SequenceError);
    expect(() => parseProviderSequence("abc")).toThrow(SequenceError);
    expect(() => parseProviderSequence("1e9")).toThrow(SequenceError);
  });

  it("rejects unsupported types", () => {
    expect(() => parseProviderSequence(true)).toThrow(SequenceError);
    expect(() => parseProviderSequence({})).toThrow(SequenceError);
  });
});

describe("parseOptionalProviderSequence", () => {
  it("maps absent values to null", () => {
    expect(parseOptionalProviderSequence(null)).toBeNull();
    expect(parseOptionalProviderSequence(undefined)).toBeNull();
    expect(parseOptionalProviderSequence("")).toBeNull();
  });

  it("parses present values", () => {
    expect(parseOptionalProviderSequence("17")).toBe(17n);
  });
});

describe("sequence helpers", () => {
  it("derives a safe ordering value from a date", () => {
    const date = new Date("2026-12-14T10:00:00.000Z");
    expect(sequenceFromDate(date)).toBe(BigInt(date.getTime()));
  });

  it("compares bigints without precision loss", () => {
    const huge = 9_007_199_254_740_993n;

    expect(compareSequences(1n, 2n)).toBe(-1);
    expect(compareSequences(2n, 2n)).toBe(0);
    expect(compareSequences(3n, 2n)).toBe(1);
    expect(compareSequences(huge, huge - 1n)).toBe(1);
  });

  it("serializes bigints as strings for JSON", () => {
    expect(sequenceToJson(9_007_199_254_740_993n)).toBe("9007199254740993");
    expect(typeof sequenceToJson(1n)).toBe("string");
  });
});
