import { describe, expect, it } from "vitest";
import {
  decodeEncryptionKey,
  decryptSecret,
  encryptSecret,
  generateApiKey,
  hashApiKey,
  hexDigestsEqual,
  secretLast4,
} from "../../src/helpers/crypto.js";

const pepper = "unit-test-pepper-0123456789abcdef0123456789";
const encryptionKey = decodeEncryptionKey(
  Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
);

describe("API key hashing", () => {
  it("produces a deterministic 64-character hex digest", () => {
    const first = hashApiKey("rk_dev_abc_secret", pepper);
    const second = hashApiKey("rk_dev_abc_secret", pepper);

    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is pepper-dependent", () => {
    expect(hashApiKey("rk_dev_abc_secret", pepper)).not.toBe(
      hashApiKey("rk_dev_abc_secret", `${pepper}-different`),
    );
  });

  it("never returns the plaintext", () => {
    const plaintext = "rk_dev_abc_secret";
    expect(hashApiKey(plaintext, pepper)).not.toContain("secret");
  });

  it("generates prefixed keys whose stored digest verifies", () => {
    const generated = generateApiKey({ environment: "dev", pepper });

    expect(generated.prefix).toMatch(/^rk_dev_[0-9a-f]{8}$/);
    expect(generated.plaintext.startsWith(`${generated.prefix}_`)).toBe(true);
    expect(generated.hash).toBe(hashApiKey(generated.plaintext, pepper));
    expect(generated.hashVersion).toBe(1);
  });

  it("generates distinct keys each time", () => {
    const first = generateApiKey({ environment: "live", pepper });
    const second = generateApiKey({ environment: "live", pepper });

    expect(first.plaintext).not.toBe(second.plaintext);
    expect(first.hash).not.toBe(second.hash);
  });
});

describe("secret encryption", () => {
  const secret = "whsec_test_0123456789";

  it("round-trips a secret", () => {
    const envelope = encryptSecret(secret, encryptionKey);
    expect(decryptSecret(envelope, encryptionKey)).toBe(secret);
  });

  it("never stores the plaintext in the envelope", () => {
    const envelope = encryptSecret(secret, encryptionKey);

    expect(envelope.startsWith("v1.")).toBe(true);
    expect(envelope).not.toContain(secret);
    expect(envelope.split(".")).toHaveLength(4);
  });

  it("produces a different ciphertext for the same input (random IV)", () => {
    expect(encryptSecret(secret, encryptionKey)).not.toBe(
      encryptSecret(secret, encryptionKey),
    );
  });

  it("rejects a tampered ciphertext or auth tag", () => {
    const envelope = encryptSecret(secret, encryptionKey);
    const parts = envelope.split(".");
    const tampered = [parts[0], parts[1], parts[2], `${parts[3]}AA`].join(".");

    expect(() => decryptSecret(tampered, encryptionKey)).toThrow();
  });

  it("rejects the wrong key", () => {
    const otherKey = decodeEncryptionKey(
      Buffer.from("fedcba9876543210fedcba9876543210").toString("base64"),
    );
    const envelope = encryptSecret(secret, encryptionKey);

    expect(() => decryptSecret(envelope, otherKey)).toThrow();
  });

  it("rejects malformed envelopes", () => {
    expect(() => decryptSecret("not-an-envelope", encryptionKey)).toThrow();
    expect(() => decryptSecret("v2.a.b.c", encryptionKey)).toThrow();
  });

  it("exposes only the last four characters for display", () => {
    expect(secretLast4("whsec_abcdef1234")).toBe("1234");
    expect(secretLast4("whsec_abcdef1234")).toHaveLength(4);
  });
});

describe("key decoding and comparison", () => {
  it("requires a 32-byte encryption key", () => {
    expect(() =>
      decodeEncryptionKey(Buffer.from("too-short").toString("base64")),
    ).toThrow();
  });

  it("compares hex digests in constant time semantics", () => {
    const digest = hashApiKey("value", pepper);

    expect(hexDigestsEqual(digest, digest)).toBe(true);
    expect(hexDigestsEqual(digest, hashApiKey("other", pepper))).toBe(false);
    expect(hexDigestsEqual(digest, "short")).toBe(false);
    expect(hexDigestsEqual("", "")).toBe(false);
  });
});
