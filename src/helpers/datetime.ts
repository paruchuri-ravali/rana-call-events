/**
 * Strict ISO-8601 timestamp parsing for provider payloads.
 *
 * `Date.parse` is deliberately not used as the source of truth: JavaScript
 * rolls impossible calendar dates forward (`2026-02-30` becomes March 2) and
 * accepts a wider grammar than we want to store. Provider payloads must be
 * unambiguous, so this parser:
 *
 *  1. accepts only `YYYY-MM-DDTHH:MM:SS[.fff](Z|±HH:MM)`;
 *  2. validates every calendar field before constructing a `Date`;
 *  3. restricts offsets to the real-world range `-12:00 … +14:00`;
 *  4. round-trips the instant in the supplied offset and compares all
 *     wall-clock fields, which rejects impossible dates independently of
 *     the JavaScript `Date` implementation.
 */

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

const MIN_YEAR = 1970;
const MAX_YEAR = 2100;
const MIN_OFFSET_MINUTES = -12 * 60;
const MAX_OFFSET_MINUTES = 14 * 60;

export function parseIsoDateTime(value: string): Date | null {
  const match = ISO_PATTERN.exec(value);
  if (!match) return null;

  const year = Number(match[1]!);
  const month = Number(match[2]!);
  const day = Number(match[3]!);
  const hour = Number(match[4]!);
  const minute = Number(match[5]!);
  const second = Number(match[6]!);
  const millisecond = match[7] ? Number(match[7].padEnd(3, "0")) : 0;
  const offsetText = match[8]!;

  if (year < MIN_YEAR || year > MAX_YEAR) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMinutes = 0;
  if (offsetText !== "Z") {
    const sign = offsetText[0] === "+" ? 1 : -1;
    const offsetHours = Number(offsetText.slice(1, 3));
    const offsetMins = Number(offsetText.slice(4, 6));

    if (offsetMins > 59) return null;

    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
    if (
      offsetMinutes < MIN_OFFSET_MINUTES ||
      offsetMinutes > MAX_OFFSET_MINUTES
    ) {
      return null;
    }
  }

  // `Date.UTC` rolls over invalid days (Feb 30 -> Mar 2). The round-trip below
  // detects that, so only truly valid calendar dates survive.
  const utcMillis =
    Date.UTC(year, month - 1, day, hour, minute, second, millisecond) -
    offsetMinutes * 60_000;

  if (!Number.isFinite(utcMillis)) return null;

  const instant = new Date(utcMillis);
  if (Number.isNaN(instant.getTime())) return null;

  const wallClock = new Date(utcMillis + offsetMinutes * 60_000);
  if (
    wallClock.getUTCFullYear() !== year ||
    wallClock.getUTCMonth() + 1 !== month ||
    wallClock.getUTCDate() !== day ||
    wallClock.getUTCHours() !== hour ||
    wallClock.getUTCMinutes() !== minute ||
    wallClock.getUTCSeconds() !== second ||
    wallClock.getUTCMilliseconds() !== millisecond
  ) {
    return null;
  }

  return instant;
}

/** True when `value` is a timestamp this service is willing to store. */
export function isIsoDateTime(value: string): boolean {
  return parseIsoDateTime(value) !== null;
}
