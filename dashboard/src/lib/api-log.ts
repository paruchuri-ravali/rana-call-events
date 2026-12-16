import { useSyncExternalStore } from "react";

/**
 * In-memory log of the dashboard's own API calls, shown in the API inspector.
 * It records what the browser actually sent and received. The Authorization
 * header (the API key) is never stored.
 */

export interface ApiLogEntry {
  id: number;
  at: number;
  method: string;
  path: string;
  status: number; // 0 = network error
  ms: number;
  requestBody: unknown;
  response: unknown;
  /** true for automatic polling reads, false for user-triggered calls */
  background: boolean;
}

const MAX_ENTRIES = 200;
const MAX_RESPONSE_CHARS = 20_000;
let entries: ApiLogEntry[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

export function recordApiCall(
  entry: Omit<ApiLogEntry, "id" | "background"> & { background?: boolean },
): void {
  let response = entry.response;
  try {
    const text = JSON.stringify(response);
    if (text && text.length > MAX_RESPONSE_CHARS) {
      response = { truncated: true, preview: text.slice(0, MAX_RESPONSE_CHARS) };
    }
  } catch {
    response = String(response);
  }
  const background = entry.background ?? entry.method === "GET";
  entries = [{ ...entry, response, id: nextId++, background }, ...entries].slice(
    0,
    MAX_ENTRIES,
  );
  emit();
}

export function clearApiLog(): void {
  entries = [];
  emit();
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useApiLog(): ApiLogEntry[] {
  return useSyncExternalStore(subscribe, () => entries);
}
