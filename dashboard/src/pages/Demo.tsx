import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Layers,
  PlayCircle,
  RotateCcw,
  Send,
  Skull,
  Timer,
  Webhook,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Fact, PageHeader, Panel, StatusPill } from "@/components/kit";
import {
  buildHistory,
  ErrorCallout,
  HistoryList,
  LifecycleFacts,
  LifecycleStepper,
} from "@/components/lifecycle";
import { ScenarioPanel } from "@/pages/Scenario";
import { DEMO_REASONS } from "@/lib/failure";
import { cn, shortId, timeAgo } from "@/lib/utils";
import { refreshSoon } from "@/lib/refresh";

const STORAGE_KEY = "rana_demo_current_event";
const DLQ_THRESHOLD = 5;

function loadCurrent(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

interface FeedItem {
  at: string;
  icon: typeof Send;
  tone: "ok" | "bad" | "info" | "warn";
  text: string;
  eventId: string | null;
}

export function DemoPage({ onOpenEvent }: { onOpenEvent: (id: string) => void }) {
  const qc = useQueryClient();
  const [current, setCurrentState] = useState<string | null>(loadCurrent);
  const [dupCount, setDupCount] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [reason, setReason] = useState<string>(DEMO_REASONS[0].value);

  const setCurrent = (id: string | null) => {
    setCurrentState(id);
    try {
      if (id) sessionStorage.setItem(STORAGE_KEY, id);
      else sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  };

  const detail = useQuery({
    queryKey: ["event", current],
    queryFn: () => api.eventDetail(current!),
    enabled: !!current,
  });
  // The remembered event can disappear (database reset, different workspace).
  // Forget it instead of showing an error.
  useEffect(() => {
    if (current && detail.error instanceof ApiError && detail.error.status === 404) {
      setCurrent(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current, detail.error]);

  const events = useQuery({
    queryKey: ["demo-feed-events"],
    queryFn: () => api.events({ limit: 25, offset: 0 }),
  });
  const deliveries = useQuery({
    queryKey: ["demo-feed-deliveries"],
    queryFn: () => api.deliveries({ limit: 25, offset: 0 }),
  });

  const refresh = () => refreshSoon(qc);

  const examples = useMutation({
    mutationFn: api.sendExamples,
    onSuccess: () => {
      toast.success("Loading examples through the real pipeline", {
        description:
          "Success, retry waiting, dead-letter, replayed, and webhook retried or dead-lettered. Open Events, Retries, Dead Letter Queue and Deliveries; they fill in over the next 30 seconds.",
      });
      refresh();
    },
    onError: (err) =>
      toast.error(
        err instanceof ApiError && err.status === 404
          ? "Demo mode is off. Set DEMO_TEST_EVENT_ENABLED=true in .env and restart the API."
          : err instanceof Error
            ? err.message
            : "Could not load examples",
      ),
  });
  const e = detail.data?.event;
  const inDlq = !!e && e.status === "failed" && e.failure_count >= DLQ_THRESHOLD;

  async function run(name: string, fn: () => Promise<void>) {
    setBusy(name);
    try {
      await fn();
      refresh();
    } catch (err) {
      toast.error(
        err instanceof ApiError && err.status === 404 && /disabled/i.test(err.message)
          ? "Demo mode is off — set DEMO_TEST_EVENT_ENABLED=true and restart the API."
          : err instanceof Error
            ? err.message
            : "Action failed",
      );
    } finally {
      setBusy(null);
    }
  }

  const send = useMutation({
    mutationFn: () => api.sendTestEvent({ duration_seconds: 90 }),
    onSuccess: (r) => {
      setCurrent(r.event_id);
      setDupCount(0);
      toast.success("Event ingested", { description: "Signature verified and stored once. A worker will pick it up." });
      refresh();
    },
    onError: (err) => toast.error(err instanceof Error ? err.message : "Send failed"),
  });

  const feed = useMemo<FeedItem[]>(() => {
    const items: FeedItem[] = [];
    for (const ev of events.data?.events ?? []) {
      items.push({
        at: ev.created_at,
        icon: Send,
        tone: "info",
        text: `Webhook received · ${shortId(ev.provider_event_id, 18)}`,
        eventId: ev.id,
      });
      if (ev.processed_at)
        items.push({
          at: ev.processed_at,
          icon: CheckCircle2,
          tone: "ok",
          text: `Processed · ${shortId(ev.provider_event_id, 18)}`,
          eventId: ev.id,
        });
      if (ev.status === "failed")
        items.push({
          at: ev.next_retry_at ?? ev.created_at,
          icon: XCircle,
          tone: "bad",
          text: `Failed (${ev.failure_count}×) · ${ev.last_error ?? "error"}`,
          eventId: ev.id,
        });
    }
    for (const d of deliveries.data?.deliveries ?? []) {
      if (!d.attempted_at) continue;
      items.push({
        at: d.attempted_at,
        icon: Webhook,
        tone: d.status === "delivered" ? "ok" : "bad",
        text:
          d.status === "delivered"
            ? `Customer webhook delivered · HTTP ${d.response_status ?? "—"}`
            : `Customer webhook ${d.status === "dead_letter" ? "dead-lettered" : "failed"} · attempt ${d.attempt_number}`,
        eventId: d.source_event_id,
      });
    }
    return items.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 14);
  }, [events.data, deliveries.data]);

  const stepBtn = "h-9 justify-start";
  const disabledNoEvent = !current || !e;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Live Demo Console"
        description="Drive the real pipeline step by step and watch every stage update live. Each button calls the actual backend API."
        actions={
          <Button
            variant="outline"
            disabled={examples.isPending}
            onClick={() => examples.mutate()}
            title="Creates one example of every state through the real pipeline: success, failed with retry waiting, dead-letter, replayed, and webhook retried or dead-lettered"
          >
            <Layers className="mr-2 size-4" />
            {examples.isPending ? "Loading…" : "Load examples of every state"}
          </Button>
        }
      />

      <div className="grid gap-5 xl:grid-cols-[320px_minmax(0,1fr)_340px]">
        {/* Controls */}
        <Panel title="Demo controls" description="Run in order, or jump to any step.">
          <ol className="space-y-5">
            <li className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">1 · Ingest</p>
              <Button className={cn(stepBtn, "w-full bg-blue-600 hover:bg-blue-700")} disabled={send.isPending} onClick={() => send.mutate()}>
                <Send className="mr-2 size-4" /> {send.isPending ? "Sending…" : "Send sample event"}
              </Button>
              <p className="text-xs text-slate-500">A signed <code>call.completed</code> webhook, ingested exactly like a real provider call.</p>
            </li>
            <li className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">2 · Idempotency</p>
              <Button
                variant="outline"
                className={cn(stepBtn, "w-full")}
                disabled={disabledNoEvent || busy !== null}
                onClick={() =>
                  void run("dup", async () => {
                    const r = await api.sendDuplicate(current!);
                    setDupCount((n) => n + 1);
                    if (r.outcome === "duplicate")
                      toast.info("Duplicate ignored", { description: "Same event ID — no second call, no double billing, no second webhook." });
                    else toast.warning(`Backend outcome: ${r.outcome}`);
                  })
                }
              >
                <Copy className="mr-2 size-4" /> Re-send same event{dupCount ? ` (${dupCount}× ignored)` : ""}
              </Button>
            </li>
            <li className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">3 · Failure</p>
              <label className="block text-xs text-slate-500">
                Why should it fail?
                <select
                  className="mt-1 h-9 w-full rounded-md border bg-white px-2 text-sm text-slate-800"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                >
                  {DEMO_REASONS.map((r) => (
                    <option key={r.value} value={r.value}>{r.label}</option>
                  ))}
                </select>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  className={stepBtn}
                  disabled={disabledNoEvent || busy !== null}
                  onClick={() =>
                    void run("fail", async () => {
                      await api.failEvent(current!, reason);
                      toast.warning("Failure recorded", { description: reason });
                    })
                  }
                >
                  <AlertTriangle className="mr-1.5 size-4" /> Fail once
                </Button>
                <Button
                  variant="outline"
                  className={stepBtn}
                  disabled={disabledNoEvent || busy !== null}
                  onClick={() =>
                    void run("dlq", async () => {
                      for (let i = 0; i < DLQ_THRESHOLD; i++)
                        await api.failEvent(current!, reason);
                      toast.error("Moved to dead-letter queue", { description: `${DLQ_THRESHOLD} failures — retries exhausted.` });
                    })
                  }
                >
                  <Skull className="mr-1.5 size-4" /> To DLQ
                </Button>
              </div>
              <p className="text-xs text-slate-500">The reason is stored as the event&apos;s real error and shown on Events, Retries and the DLQ. Sent through the same <code>/fail</code> endpoint a worker calls.</p>
            </li>
            <li className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">4 · Recovery</p>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="outline"
                  className={stepBtn}
                  disabled={disabledNoEvent || busy !== null || e?.status !== "failed" || inDlq}
                  onClick={() =>
                    void run("retry", async () => {
                      await api.scheduleRetry(current!);
                      toast.success("Retry scheduled", { description: "Exponential backoff before re-queue." });
                    })
                  }
                >
                  <Timer className="mr-1.5 size-4" /> Retry
                </Button>
                <Button
                  variant="outline"
                  className={stepBtn}
                  disabled={disabledNoEvent || busy !== null || !inDlq}
                  onClick={() =>
                    void run("replay", async () => {
                      await api.replayEvent(current!);
                      toast.success("Replayed from DLQ", { description: "Reset to received — a worker reprocesses it." });
                    })
                  }
                >
                  <RotateCcw className="mr-1.5 size-4" /> Replay
                </Button>
              </div>
              <p className="text-xs text-slate-500">Retry is for a failed event; Replay is for one in the DLQ.</p>
            </li>
          </ol>
        </Panel>

        {/* Lifecycle */}
        <Panel
          title={
            <span className="flex items-center gap-3">
              Event lifecycle
              {e ? <StatusPill status={inDlq ? "dead_letter" : e.status} /> : null}
            </span>
          }
          description={e ? e.provider_event_id : "Send a sample event to begin"}
          actions={
            e ? (
              <Button variant="outline" size="sm" onClick={() => onOpenEvent(e.id)}>
                Open details
              </Button>
            ) : undefined
          }
        >
          {!current ? (
            <div className="flex h-72 flex-col items-center justify-center gap-3 text-center">
              <PlayCircle className="size-10 text-slate-300" />
              <p className="text-sm text-slate-500">Nothing running yet. Click <b>Send sample event</b> to ingest a call.</p>
            </div>
          ) : detail.isPending ? (
            <Skeleton className="h-72 w-full" />
          ) : detail.isError || !detail.data || !e ? (
            <p className="text-sm text-red-600">Could not load this event.</p>
          ) : (
            <div className="space-y-6">
              <LifecycleStepper detail={detail.data} />
              <div className="border-t border-slate-100 pt-4"><LifecycleFacts detail={detail.data} /></div>
              {e.last_error ? <ErrorCallout message={e.last_error} failures={e.failure_count} /> : null}
              {inDlq ? (
                <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
                  <b>Permanently failed</b> — in the dead-letter queue. Use <b>Replay</b> to recover it.
                </p>
              ) : null}
              {detail.data.call ? (
                <dl className="grid grid-cols-2 gap-4 rounded-lg bg-slate-50 p-4 sm:grid-cols-4">
                  <Fact label="Call created">{shortId(detail.data.call.provider_call_id, 14)}</Fact>
                  <Fact label="Duration">{detail.data.call.duration_seconds ?? "—"}s</Fact>
                  <Fact label="Billable units">{detail.data.usage?.billable_units ?? "—"}</Fact>
                  <Fact label="Webhooks sent">{detail.data.deliveries.filter((d) => d.status === "delivered").length}</Fact>
                </dl>
              ) : null}
              <div>
                <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-slate-400">History</p>
                <HistoryList items={buildHistory(detail.data)} />
              </div>
            </div>
          )}
        </Panel>

        {/* Activity feed */}
        <Panel title="Live activity" description="Real timestamps from events and deliveries" flush>
          {feed.length === 0 ? (
            <p className="p-6 text-center text-sm text-slate-400">No activity yet.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {feed.map((f, i) => (
                <li key={`${f.at}-${i}`}>
                  <button
                    type="button"
                    disabled={!f.eventId}
                    onClick={() => f.eventId && onOpenEvent(f.eventId)}
                    className={cn("flex w-full items-start gap-3 px-5 py-2.5 text-left hover:bg-slate-50", f.eventId === current && "bg-blue-50/50")}
                  >
                    <span
                      className={cn(
                        "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full",
                        f.tone === "ok" && "bg-emerald-50 text-emerald-600",
                        f.tone === "bad" && "bg-red-50 text-red-600",
                        f.tone === "info" && "bg-blue-50 text-blue-600",
                        f.tone === "warn" && "bg-amber-50 text-amber-600",
                      )}
                    >
                      <f.icon className="size-3.5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] text-slate-800">{f.text}</span>
                      <span className="text-[11px] text-slate-400">{timeAgo(f.at)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      <div>
        <div className="mb-3 flex items-center gap-2">
          <Layers className="size-4 text-slate-500" />
          <h2 className="text-sm font-semibold text-slate-900">Batch scenario — 10 calls at once</h2>
        </div>
        <ScenarioPanel />
      </div>
    </div>
  );
}
