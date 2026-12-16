/**
 * Helpers for keeping sensitive values out of logs and API responses.
 */

/**
 * Mask a phone number for logs: keep only the last four digits so support can
 * correlate a call without the log containing a dialable number.
 *
 * `+1 (555) 123-4567` -> `***4567`
 */
export function maskPhone(value: string | null | undefined): string {
  if (!value) return "[none]";

  const digits = value.replace(/\D/g, "");
  if (digits.length < 4) return "[invalid]";

  return `***${digits.slice(-4)}`;
}

/**
 * Reduce a database URL to non-sensitive connection metadata.
 * The username, password and query string (which can hold `sslpassword`) never
 * appear in logs.
 */
export function describeDatabase(connectionString: string): {
  host: string;
  port: string;
  database: string;
} {
  try {
    const url = new URL(connectionString);
    return {
      host: url.hostname,
      port: url.port || "5432",
      database: url.pathname.replace(/^\//, "") || "(unknown)",
    };
  } catch {
    return { host: "(unparseable)", port: "(unknown)", database: "(unknown)" };
  }
}
