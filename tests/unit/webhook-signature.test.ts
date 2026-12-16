import { describe, expect, it } from "vitest";
import {
  computeSignature,
  parseSignatureHeader,
  verifySignature,
} from "../../src/handlers/signature.js";

const SECRET = "whsec_test_secret_0123456789abcdef";
const PREVIOUS_SECRET = "whsec_test_previous_fedcba9876543210";
const TIMESTAMP = 1_797_242_400;
const BODY = Buffer.from('{"id":"evt_123","type":"call.completed"}', "utf8");
const NOW = new Date(TIMESTAMP * 1000);
const KNOWN_SIGNATURE =
  "14c77b8bbc83bdf8b3c7df2b3be48cc6bc7ddfc80db27630878b8df69c88f973";

function header(timestamp: number, signature: string): string {
  return `t=${timestamp},v1=${signature}`;
}

function verify(
  overrides: Partial<Parameters<typeof verifySignature>[0]> = {},
) {
  return verifySignature({
    header: header(TIMESTAMP, computeSignature(TIMESTAMP, BODY, SECRET)),
    rawBody: BODY,
    currentSecret: SECRET,
    toleranceSeconds: 300,
    now: NOW,
    ...overrides,
  });
}

describe("computeSignature", () => {
  it("matches the documented HMAC-SHA256 wire format", () => {
    // Independently computed with `openssl dgst -sha256 -hmac`.
    expect(computeSignature(TIMESTAMP, BODY, SECRET)).toBe(KNOWN_SIGNATURE);
  });
});

describe("parseSignatureHeader", () => {
  it("parses one timestamp and any number of candidate signatures", () => {
    const parsed = parseSignatureHeader(
      `t=123,v1=${"a".repeat(64)},v1=${"b".repeat(64)}`,
    );

    expect(parsed).toEqual({
      timestamp: 123,
      signatures: ["a".repeat(64), "b".repeat(64)],
    });
  });

  it.each([
    undefined,
    null,
    "",
    "v1=aaaa",
    `t=123`,
    `t=123,v1=${"a".repeat(64)},t=124`,
    `t=123,v2=${"a".repeat(64)}`,
    `t=123,v1=not-hex`,
    `t=abc,v1=${"a".repeat(64)}`,
    `t=-1,v1=${"a".repeat(64)}`,
    `t=123,v1=${"a".repeat(64)},v1=${"b".repeat(64)},v1=${"c".repeat(64)},v1=${"d".repeat(64)},v1=${"e".repeat(64)},v1=${"f".repeat(64)}`,
  ])("rejects ambiguous or malformed headers: %s", (value) => {
    expect(parseSignatureHeader(value)).toBeNull();
  });

  it("rejects an oversized header", () => {
    expect(parseSignatureHeader(`t=123,v1=${"a".repeat(2000)}`)).toBeNull();
  });
});

describe("verifySignature", () => {
  it("accepts a signature made with the current secret", () => {
    expect(verify()).toEqual({
      ok: true,
      matched: "current",
      timestamp: TIMESTAMP,
    });
  });

  it("accepts a signature made with the previous secret inside the grace window", () => {
    const previousSignature = computeSignature(
      TIMESTAMP,
      BODY,
      PREVIOUS_SECRET,
    );

    expect(
      verify({
        header: header(TIMESTAMP, previousSignature),
        previousSecret: PREVIOUS_SECRET,
        previousSecretExpiresAt: new Date(NOW.getTime() + 60_000),
      }),
    ).toEqual({ ok: true, matched: "previous", timestamp: TIMESTAMP });
  });

  it("rejects the previous secret after it expires", () => {
    const previousSignature = computeSignature(
      TIMESTAMP,
      BODY,
      PREVIOUS_SECRET,
    );

    expect(
      verify({
        header: header(TIMESTAMP, previousSignature),
        previousSecret: PREVIOUS_SECRET,
        previousSecretExpiresAt: new Date(NOW.getTime() - 1),
      }),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("accepts any matching v1 candidate", () => {
    const wrong = "0".repeat(64);
    const right = computeSignature(TIMESTAMP, BODY, SECRET);

    expect(
      verify({ header: `t=${TIMESTAMP},v1=${wrong},v1=${right}` }),
    ).toMatchObject({
      ok: true,
      matched: "current",
    });
  });

  it("rejects a body modified after signing", () => {
    const modified = Buffer.from(`${BODY.toString("utf8")} `, "utf8");

    expect(verify({ rawBody: modified })).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  it("rejects a signature made with the wrong secret", () => {
    expect(
      verify({
        header: header(
          TIMESTAMP,
          computeSignature(TIMESTAMP, BODY, "wrong-secret"),
        ),
      }),
    ).toEqual({ ok: false, reason: "mismatch" });
  });

  it("accepts timestamps at the tolerance boundary and rejects one second beyond", () => {
    expect(
      verify({
        header: header(
          TIMESTAMP + 300,
          computeSignature(TIMESTAMP + 300, BODY, SECRET),
        ),
      }),
    ).toMatchObject({ ok: true });
    expect(
      verify({
        header: header(
          TIMESTAMP - 300,
          computeSignature(TIMESTAMP - 300, BODY, SECRET),
        ),
      }),
    ).toMatchObject({ ok: true });

    expect(
      verify({
        header: header(
          TIMESTAMP + 301,
          computeSignature(TIMESTAMP + 301, BODY, SECRET),
        ),
      }),
    ).toEqual({
      ok: false,
      reason: "stale",
    });
    expect(
      verify({
        header: header(
          TIMESTAMP - 301,
          computeSignature(TIMESTAMP - 301, BODY, SECRET),
        ),
      }),
    ).toEqual({
      ok: false,
      reason: "stale",
    });
  });
});
