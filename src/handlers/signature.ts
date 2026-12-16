import { createHmac } from "node:crypto";
import { hexDigestsEqual } from "../helpers/crypto.js";

/**
 * Stripe-style provider signature:
 *
 *   X-Provider-Signature: t=<unix-seconds>,v1=<hex HMAC-SHA256>
 *
 * The signed bytes are `t + "." + <exact raw request body>`. The body is the
 * byte buffer received on the wire; it is never re-serialized from parsed JSON,
 * because that would let a body with different whitespace or key order keep a
 * valid signature.
 */

export const MAX_SIGNATURE_HEADER_LENGTH = 1024;
export const MAX_SIGNATURES_PER_HEADER = 5;

const TIMESTAMP_PATTERN = /^\d{1,12}$/;
const HEX_SIGNATURE_PATTERN = /^[0-9a-fA-F]{64}$/;

export interface ParsedSignatureHeader {
  timestamp: number;
  signatures: string[];
}

/**
 * Parse the header. Returns `null` for anything ambiguous: duplicate `t`,
 * unknown schemes, non-hex digests, more than five candidates, or an oversized
 * header. Ambiguity is rejected rather than guessed.
 */
export function parseSignatureHeader(
  header: string | null | undefined,
): ParsedSignatureHeader | null {
  if (!header || header.length > MAX_SIGNATURE_HEADER_LENGTH) return null;

  let timestamp: number | undefined;
  const signatures: string[] = [];

  for (const rawPart of header.split(",")) {
    const part = rawPart.trim();
    if (!part) continue;

    const separator = part.indexOf("=");
    if (separator <= 0) return null;

    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();

    if (key === "t") {
      if (timestamp !== undefined) return null;
      if (!TIMESTAMP_PATTERN.test(value)) return null;

      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed)) return null;
      timestamp = parsed;
    } else if (key === "v1") {
      if (!HEX_SIGNATURE_PATTERN.test(value)) return null;
      signatures.push(value.toLowerCase());
    } else {
      // Unknown scheme: fail closed rather than silently ignoring part of the
      // header.
      return null;
    }
  }

  if (timestamp === undefined || signatures.length === 0) return null;
  if (signatures.length > MAX_SIGNATURES_PER_HEADER) return null;

  return { timestamp, signatures };
}

/** HMAC-SHA256 over `timestamp + "." + rawBody`, lowercase hex. */
export function computeSignature(
  timestamp: number,
  rawBody: Uint8Array,
  secret: string,
): string {
  const hmac = createHmac("sha256", secret);
  hmac.update(`${timestamp}.`, "utf8");
  hmac.update(rawBody);
  return hmac.digest("hex");
}

export interface VerifySignatureInput {
  header: string | null | undefined;
  rawBody: Uint8Array;
  currentSecret: string;
  previousSecret?: string | null;
  previousSecretExpiresAt?: Date | null;
  toleranceSeconds: number;
  now: Date;
}

export type SignatureVerification =
  | { ok: true; matched: "current" | "previous"; timestamp: number }
  | { ok: false; reason: "malformed" | "stale" | "mismatch" };

export function verifySignature(
  input: VerifySignatureInput,
): SignatureVerification {
  const parsed = parseSignatureHeader(input.header);
  if (!parsed) return { ok: false, reason: "malformed" };

  const nowSeconds = Math.floor(input.now.getTime() / 1000);
  if (Math.abs(nowSeconds - parsed.timestamp) > input.toleranceSeconds) {
    return { ok: false, reason: "stale" };
  }

  const current = computeSignature(
    parsed.timestamp,
    input.rawBody,
    input.currentSecret,
  );
  if (
    parsed.signatures.some((candidate) => hexDigestsEqual(candidate, current))
  ) {
    return { ok: true, matched: "current", timestamp: parsed.timestamp };
  }

  if (
    input.previousSecret &&
    input.previousSecretExpiresAt &&
    input.previousSecretExpiresAt.getTime() > input.now.getTime()
  ) {
    const previous = computeSignature(
      parsed.timestamp,
      input.rawBody,
      input.previousSecret,
    );
    if (
      parsed.signatures.some((candidate) =>
        hexDigestsEqual(candidate, previous),
      )
    ) {
      return { ok: true, matched: "previous", timestamp: parsed.timestamp };
    }
  }

  return { ok: false, reason: "mismatch" };
}
