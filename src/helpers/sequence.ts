/**
 * Provider ordering values are PostgreSQL `bigint`. JavaScript `number` can
 * only represent integers up to 2^53-1 exactly, so a bigint column mapped to a
 * number would silently round large provider sequences — and two different
 * events could compare as equal.
 *
 * Rules enforced here:
 *  - anything accepted or returned by the service is a `bigint`;
 *  - a JSON number is accepted only if it is a safe integer;
 *  - numeric strings are parsed with BigInt (no float step);
 *  - bigints are serialized to strings, never to numbers.
 */

export class SequenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SequenceError";
  }
}

function assertNonNegative(value: bigint): bigint {
  if (value < 0n)
    throw new SequenceError("provider sequence must be non-negative");
  return value;
}

export function parseProviderSequence(value: unknown): bigint {
  if (typeof value === "bigint") {
    return assertNonNegative(value);
  }

  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new SequenceError(
        "provider sequence number is outside the safe integer range; send it as a string",
      );
    }
    return assertNonNegative(BigInt(value));
  }

  if (typeof value === "string") {
    if (!/^\d+$/.test(value)) {
      throw new SequenceError(
        "provider sequence string must contain only digits",
      );
    }
    return assertNonNegative(BigInt(value));
  }

  throw new SequenceError(
    "provider sequence must be a bigint, a safe integer or a numeric string",
  );
}

export function parseOptionalProviderSequence(value: unknown): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  return parseProviderSequence(value);
}

/** Fallback ordering key when the provider supplies no sequence. */
export function sequenceFromDate(value: Date): bigint {
  const millis = value.getTime();

  if (!Number.isSafeInteger(millis) || millis < 0) {
    throw new SequenceError("cannot derive a sequence from an invalid date");
  }

  return BigInt(millis);
}

export function compareSequences(left: bigint, right: bigint): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Bigints are not JSON-serializable; API payloads use decimal strings. */
export function sequenceToJson(value: bigint): string {
  return value.toString();
}
