import type { DeliverySummary } from "@/lib/api";

/**
 * Failure reasons.
 *
 * The backend stores the raw error text (`last_error` on events, `error` +
 * HTTP status on deliveries). These helpers only CATEGORISE that stored text
 * for display; they never invent a reason the backend did not record.
 */

export type ReasonTone = "red" | "amber" | "slate";

export interface ReasonCategory {
  label: string;
  hint: string;
  tone: ReasonTone;
}

export function classifyReason(text: string | null | undefined): ReasonCategory {
  const t = (text ?? "").toLowerCase();
  if (!t) return { label: "Unknown", hint: "No error message was recorded.", tone: "slate" };
  if (/timeout|timed out|deadline/.test(t))
    return { label: "Timeout", hint: "A dependency took too long to respond.", tone: "amber" };
  if (/econnrefused|enotfound|fetch failed|network|unreachable|connection/.test(t))
    return { label: "Network", hint: "The destination could not be reached.", tone: "amber" };
  if (/\b5\d\d\b|unavailable|bad gateway|overloaded/.test(t))
    return { label: "Downstream error", hint: "A downstream service returned a server error.", tone: "amber" };
  if (/invalid|schema|validation|malformed|parse|unprocessable/.test(t))
    return { label: "Invalid data", hint: "The payload could not be processed — retrying will not help until it is fixed.", tone: "red" };
  if (/deadlock|serialization|database|postgres|constraint|sql/.test(t))
    return { label: "Database", hint: "A database operation failed.", tone: "red" };
  if (/lease|crash|worker|stale fence/.test(t))
    return { label: "Worker", hint: "The worker holding this event stopped or lost its lease.", tone: "amber" };
  return { label: "Processing error", hint: "The handler threw while processing.", tone: "red" };
}

/** Plain-English "why did this delivery fail", from stored status + error only. */
export function explainDelivery(d: Pick<DeliverySummary, "status" | "response_status" | "error">): string | null {
  if (d.status === "delivered") return null;
  if (d.response_status === 429)
    return "Customer endpoint is rate limiting us (HTTP 429)";
  if (d.response_status === 502 || d.response_status === 504)
    return `Customer endpoint's gateway failed or timed out (HTTP ${d.response_status})`;
  if (d.response_status === 503)
    return "Customer endpoint is unavailable (HTTP 503)";
  if (d.response_status && d.response_status >= 500)
    return `Customer endpoint returned HTTP ${d.response_status} (server error)`;
  if (d.response_status && d.response_status >= 400)
    return `Customer endpoint rejected the request with HTTP ${d.response_status}`;
  if (d.error && /fetch failed|econnrefused|enotfound/i.test(d.error))
    return "Could not connect to the customer endpoint (nothing listening or wrong URL)";
  if (d.error && /timeout|timed out|abort/i.test(d.error))
    return "Customer endpoint did not respond in time";
  return d.error ?? "Delivery failed (no error recorded)";
}

/** Reasons offered by the demo "simulate failure" actions. They are sent as the real error message. */
export const DEMO_REASONS = [
  { value: "Database timeout: query exceeded 5000ms (simulated)", label: "Database timeout" },
  { value: "Downstream service unavailable: HTTP 503 (simulated)", label: "Downstream 503" },
  { value: "Invalid payload: call.duration_seconds is not a number (simulated)", label: "Invalid payload" },
  { value: "Worker crashed: lease expired before completion (simulated)", label: "Worker crash" },
] as const;
