import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

/**
 * Cryptographic helpers for two different problems:
 *
 *  1. API keys are verified, never used — store an HMAC-SHA256 digest with a
 *     server-side pepper. The plaintext key is shown once, at creation.
 *  2. Webhook signing secrets must be used (to sign outbound requests), so
 *     they have to be recoverable — store AES-256-GCM ciphertext with a key
 *     that lives outside the database.
 *
 * No secret is ever logged or stored in plaintext.
 */

export const API_KEY_HASH_VERSION = 1;
const ENVELOPE_PREFIX = "v1";

export function hashApiKey(plaintext: string, pepper: string): string {
  return createHmac("sha256", pepper).update(plaintext, "utf8").digest("hex");
}

export interface GeneratedApiKey {
  /** Returned to the customer exactly once. */
  plaintext: string;
  /** Safe for storage and display; used for indexed lookup. */
  prefix: string;
  hash: string;
  hashVersion: number;
}

/**
 * Format: `rk_<env>_<8 hex prefix>_<32 random bytes, base64url>`
 * The prefix is indexed; the digest authenticates the whole string.
 */
export function generateApiKey(options: {
  environment: "live" | "dev";
  pepper: string;
}): GeneratedApiKey {
  const prefix = `rk_${options.environment}_${randomBytes(4).toString("hex")}`;
  const plaintext = `${prefix}_${randomBytes(32).toString("base64url")}`;

  return {
    plaintext,
    prefix,
    hash: hashApiKey(plaintext, options.pepper),
    hashVersion: API_KEY_HASH_VERSION,
  };
}

export function decodeEncryptionKey(base64Key: string): Buffer {
  const key = Buffer.from(base64Key, "base64");

  if (key.length !== 32) {
    throw new Error(
      "SECRET_ENCRYPTION_KEY must be a base64-encoded 32-byte key",
    );
  }

  return key;
}

/**
 * Envelope format: `v1.<iv>.<auth tag>.<ciphertext>`, all base64url.
 * The version prefix leaves room for a future algorithm/key rotation.
 */
export function encryptSecret(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_PREFIX,
    iv.toString("base64url"),
    authTag.toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

export function decryptSecret(envelope: string, key: Buffer): string {
  const parts = envelope.split(".");

  if (parts.length !== 4) throw new Error("Invalid secret envelope");

  const [version, ivPart, tagPart, ciphertextPart] = parts;
  if (version !== ENVELOPE_PREFIX)
    throw new Error("Unsupported secret envelope version");
  if (!ivPart || !tagPart || !ciphertextPart)
    throw new Error("Invalid secret envelope");

  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(ivPart, "base64url"),
  );
  decipher.setAuthTag(Buffer.from(tagPart, "base64url"));

  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextPart, "base64url")),
    decipher.final(),
  ]).toString("utf8");
}

/** Display-only suffix; never sufficient to reconstruct the secret. */
export function secretLast4(secret: string): string {
  return secret.slice(-4);
}

/** Constant-time comparison for two lowercase hex digests. */
export function hexDigestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");

  if (left.length !== right.length || left.length === 0) return false;

  return timingSafeEqual(left, right);
}
