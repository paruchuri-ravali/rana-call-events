import { useEffect, useState } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { BASE_URL } from "@/lib/api";

// Live updates over server-sent events. The API sends a tiny "change" message
// whenever something in this workspace changes (an event arrives from a
// provider, the worker claims or finishes it, or any API write succeeds,
// including from Postman). We then reload what is on screen. No timers.

let connected = false;
export const isLive = () => connected;

// Everything except the health pill, which has its own meaning.
const reloadData = (qc: QueryClient) =>
  void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== "health" });

export function useLiveUpdates(apiKey: string | null, qc: QueryClient): boolean {
  const [live, setLive] = useState(false);

  useEffect(() => {
    if (!apiKey) return;
    let stopped = false;
    let controller: AbortController | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let reloadTimer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;

    // Several signals arrive within milliseconds of each other for one event:
    // collapse them into a single reload.
    const scheduleReload = () => {
      if (reloadTimer) return;
      reloadTimer = setTimeout(() => {
        reloadTimer = undefined;
        reloadData(qc);
      }, 250);
    };

    const setState = (value: boolean) => {
      connected = value;
      setLive(value);
    };

    async function connect() {
      controller = new AbortController();
      try {
        const res = await fetch(`${BASE_URL}/v1/stream`, {
          headers: { Authorization: `Bearer ${apiKey}`, Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) throw new Error(`stream ${res.status}`);
        setState(true);
        delay = 1000;
        reloadData(qc); // catch up on anything missed while disconnected

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let cut: number;
          while ((cut = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, cut);
            buffer = buffer.slice(cut + 2);
            if (/^event:\s*change/m.test(frame)) scheduleReload();
          }
        }
      } catch {
        // fall through to reconnect
      }
      setState(false);
      if (!stopped) {
        retryTimer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10_000);
      }
    }

    void connect();
    return () => {
      stopped = true;
      controller?.abort();
      clearTimeout(retryTimer);
      clearTimeout(reloadTimer);
      setState(false);
    };
  }, [apiKey, qc]);

  return live;
}
