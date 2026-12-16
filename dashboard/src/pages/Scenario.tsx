import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowRight,
  CheckCircle2,
  CircleDashed,
  Loader2,
  Play,
  RotateCcw,
} from "lucide-react";
import {
  api,
  ApiError,
  type DeliverySummary,
  type ScenarioResponse,
  type ScenarioStep,
} from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDuration } from "@/lib/utils";
import { refreshSoon } from "@/lib/refresh";

const STORAGE_KEY = "rana_demo_run";

function loadRun(): { run: ScenarioResponse; startedAt: number } | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** What each kind of step means, in plain words. */
const KIND_INFO: Record<
  ScenarioStep["kind"],
  { label: string; sent: string; door: string; variant: any }
> = {
  new: {
    label: "New call",
    sent: "A normal “call completed” event from the phone provider.",
    door: "Signature checked → stored once → queued for processing.",
    variant: "secondary",
  },
  duplicate: {
    label: "Duplicate",
    sent: "The exact same event sent again (providers retry, so this happens).",
    door: "Same event ID already stored → ignored. No second call, no double billing, no second webhook.",
    variant: "warning",
  },
  late_update: {
    label: "Update (newer)",
    sent: "A newer event for Call 2 with a corrected duration (200s).",
    door: "Stored as a new event. It has a higher sequence, so it updates the SAME call (revision 2) and corrects usage.",
    variant: "processing",
  },
  stale: {
    label: "Stale (older)",
    sent: "An older event for Call 2 that arrives late (out of order).",
    door: "Stored, but its sequence is older than what we already have → it must NOT overwrite the newer data.",
    variant: "outline",
  },
};

function EventStage({ status }: { status: string | undefined }) {
  if (!status)
    return <span className="text-xs text-muted-foreground">waiting…</span>;
  if (status === "processed")
    return (
      <span className="flex items-center gap-1 text-xs font-medium text-emerald-700">
        <CheckCircle2 className="size-4" /> Processed
      </span>
    );
  if (status === "failed")
    return <Badge variant="destructive">Failed (will retry)</Badge>;
  return (
    <span className="flex items-center gap-1 text-xs font-medium text-sky-700">
      <Loader2 className="size-4 animate-spin" />{" "}
      {status === "processing" ? "Processing…" : "Queued"}
    </span>
  );
}

function WebhookStage({
  step,
  eventStatus,
  delivery,
}: {
  step: ScenarioStep;
  eventStatus: string | undefined;
  delivery: DeliverySummary | undefined;
}) {
  if (step.outcome === "duplicate")
    return <span className="text-xs text-muted-foreground">none (duplicate)</span>;
  if (delivery) {
    if (delivery.status === "delivered")
      return (
        <Badge variant="success">
          Delivered{delivery.response_status ? ` (${delivery.response_status})` : ""}
        </Badge>
      );
    if (delivery.status === "dead_letter")
      return <Badge variant="destructive">Dead letter</Badge>;
    return (
      <Badge variant="warning">
        Failed · retry #{delivery.attempt_number + 1} scheduled
      </Badge>
    );
  }
  if (step.kind === "stale")
    return <span className="text-xs text-muted-foreground">none</span>;
  if (eventStatus === "processed")
    return (
      <span className="flex items-center gap-1 text-xs text-sky-700">
        <Loader2 className="size-4 animate-spin" /> sending…
      </span>
    );
  return <span className="text-xs text-muted-foreground">after processing</span>;
}

function StageTile({
  n,
  title,
  value,
  total,
  note,
  done,
}: {
  n: number;
  title: string;
  value: number;
  total: number;
  note: string;
  done: boolean;
}) {
  const pct = total === 0 ? 0 : Math.round((value / total) * 100);
  return (
    <div
      className={`rounded-lg border p-4 ${done ? "border-emerald-300 bg-emerald-50" : "bg-white"}`}
    >
      <div className="flex items-center gap-2 text-sm font-medium">
        <span
          className={`flex size-6 items-center justify-center rounded-full text-xs text-white ${done ? "bg-emerald-600" : "bg-slate-800"}`}
        >
          {done ? "✓" : n}
        </span>
        {title}
      </div>
      <p className="mt-2 text-2xl font-semibold">
        {value}
        <span className="text-base font-normal text-muted-foreground">
          {" "}
          / {total}
        </span>
      </p>
      <div className="mt-2 h-1.5 overflow-hidden rounded bg-slate-200">
        <div
          className={`h-full transition-all ${done ? "bg-emerald-600" : "bg-sky-600"}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      <p className="mt-2 text-xs text-muted-foreground">{note}</p>
    </div>
  );
}

export function ScenarioPanel() {
  const queryClient = useQueryClient();
  const [state, setState] = useState(loadRun);
  const [error, setError] = useState<string | null>(null);
  const run = state?.run ?? null;

  const start = useMutation({
    mutationFn: api.sendScenario,
    onSuccess: (data) => {
      setError(null);
      const next = { run: data, startedAt: Date.now() };
      setState(next);
      try {
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      refreshSoon(queryClient);
    },
    onError: (e) =>
      setError(
        e instanceof ApiError && e.status === 404
          ? "Demo mode is off. Set DEMO_TEST_EVENT_ENABLED=true in .env and restart the API."
          : e instanceof Error
            ? e.message
            : "Could not start the demo",
      ),
  });

  const reset = () => {
    setState(null);
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* ignore */
    }
  };

  const eventsQ = useQuery({
    queryKey: ["demo-events", run?.run_id],
    queryFn: () => api.events({ limit: 100, offset: 0 }),
    enabled: !!run,
  });
  const deliveriesQ = useQuery({
    queryKey: ["demo-deliveries", run?.run_id],
    queryFn: () => api.deliveries({ limit: 100, offset: 0 }),
    enabled: !!run,
  });
  const callsQ = useQuery({
    queryKey: ["demo-calls", run?.run_id],
    queryFn: () => api.calls({ limit: 100, offset: 0 }),
    enabled: !!run,
  });

  // After a database reset the remembered run points at events that no longer
  // exist. Forget it, but only when that is certain: the list is complete (not
  // truncated), none of the run's events are in it, and it was fetched after
  // this run started.
  useEffect(() => {
    if (!state || !eventsQ.isSuccess || eventsQ.dataUpdatedAt <= state.startedAt) return;
    const { events, total } = eventsQ.data;
    if (total > events.length) return;
    const ids = new Set(events.map((e) => e.id));
    if (state.run.steps.every((s) => !ids.has(s.event_id))) reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, eventsQ.isSuccess, eventsQ.dataUpdatedAt]);

  const view = useMemo(() => {
    if (!run) return null;
    const eventStatus = new Map<string, string>();
    for (const e of eventsQ.data?.events ?? []) eventStatus.set(e.id, e.status);

    // Latest attempt per source event.
    const latest = new Map<string, DeliverySummary>();
    for (const d of deliveriesQ.data?.deliveries ?? []) {
      if (!d.source_event_id) continue;
      const cur = latest.get(d.source_event_id);
      if (!cur || d.attempt_number > cur.attempt_number)
        latest.set(d.source_event_id, d);
    }

    const calls = (callsQ.data?.calls ?? []).filter((c) =>
      c.provider_call_id.includes(`_${run.run_id}_`),
    );

    const unique = new Map<string, ScenarioStep>();
    for (const s of run.steps)
      if (s.outcome !== "duplicate") unique.set(s.event_id, s);

    const total = run.steps.length;
    const duplicates = run.steps.filter((s) => s.outcome === "duplicate").length;
    const uniqueIds = [...unique.keys()];
    const processed = uniqueIds.filter(
      (id) => eventStatus.get(id) === "processed",
    ).length;
    const expectedHooks = [...unique.values()].filter(
      (s) => s.kind === "new" || s.kind === "late_update",
    );
    const delivered = expectedHooks.filter(
      (s) => latest.get(s.event_id)?.status === "delivered",
    ).length;
    const retrying = expectedHooks.filter((s) => {
      const d = latest.get(s.event_id);
      return d && d.status !== "delivered";
    }).length;

    const processingDone = processed === uniqueIds.length;
    const deliveryDone = delivered === expectedHooks.length;
    const billable = calls.reduce((n, c) => n + (c.billable_units ?? 0), 0);
    const talk = calls.reduce((n, c) => n + (c.duration_seconds ?? 0), 0);

    return {
      eventStatus,
      latest,
      calls,
      total,
      duplicates,
      uniqueCount: uniqueIds.length,
      processed,
      expectedHooks: expectedHooks.length,
      delivered,
      retrying,
      processingDone,
      deliveryDone,
      allDone: processingDone && deliveryDone,
      billable,
      talk,
    };
  }, [run, eventsQ.data, deliveriesQ.data, callsQ.data]);

  // Tick so "sending…" states re-render even between polls.
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>What happens when 10 calls arrive?</CardTitle>
          <p className="text-sm text-muted-foreground">
            One click sends 15 provider webhooks through the real pipeline:{" "}
            <b>10 new calls</b>, <b>3 duplicates</b> (re-sent events),{" "}
            <b>1 newer update</b> and <b>1 stale (older) event</b> for the same
            call. Watch each stage fill in below.
          </p>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              onClick={() => start.mutate()}
              disabled={start.isPending}
              size="lg"
            >
              <Play className="mr-2 size-4" />
              {start.isPending
                ? "Sending…"
                : run
                  ? "Run again with 10 new calls"
                  : "Run the 10-call demo"}
            </Button>
            {run ? (
              <Button variant="outline" onClick={reset}>
                <RotateCcw className="mr-2 size-4" /> Clear
              </Button>
            ) : null}
            {view ? (
              view.allDone ? (
                <Badge variant="success">Complete</Badge>
              ) : (
                <Badge variant="processing">
                  <Loader2 className="mr-1 size-3 animate-spin" /> Processing…
                </Badge>
              )
            ) : null}
          </div>
          {error ? <p className="text-sm text-destructive">{error}</p> : null}

          <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
            <span className="rounded bg-slate-100 px-2 py-1">Provider sends webhook</span>
            <ArrowRight className="size-4" />
            <span className="rounded bg-slate-100 px-2 py-1">① We verify signature &amp; store once</span>
            <ArrowRight className="size-4" />
            <span className="rounded bg-slate-100 px-2 py-1">② Worker saves call + usage</span>
            <ArrowRight className="size-4" />
            <span className="rounded bg-slate-100 px-2 py-1">③ We call the customer’s webhook</span>
            <ArrowRight className="size-4" />
            <span className="rounded bg-slate-100 px-2 py-1">④ Failures retry, then dead-letter</span>
          </div>
        </CardContent>
      </Card>

      {!run || !view ? (
        <Card>
          <CardContent className="flex items-center gap-3 py-10 text-muted-foreground">
            <CircleDashed className="size-5" /> Nothing running yet. Click “Run
            the 10-call demo”.
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
            <StageTile
              n={1}
              title="Webhooks received"
              value={view.uniqueCount}
              total={view.total}
              done
              note={`${view.total} sent → ${view.uniqueCount} stored, ${view.duplicates} duplicates ignored`}
            />
            <StageTile
              n={2}
              title="Processed"
              value={view.processed}
              total={view.uniqueCount}
              done={view.processingDone}
              note="Worker claims each event, saves the call, records usage"
            />
            <StageTile
              n={3}
              title="Customer webhooks delivered"
              value={view.delivered}
              total={view.expectedHooks}
              done={view.deliveryDone}
              note={
                view.retrying > 0
                  ? `${view.retrying} failed — retrying with backoff`
                  : "Signed POST to the customer endpoint"
              }
            />
            <StageTile
              n={4}
              title="Calls stored"
              value={view.calls.length}
              total={10}
              done={view.calls.length === 10}
              note="Exactly 10 — duplicates & stale events never add rows"
            />
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Step by step — what happened to each webhook</CardTitle>
            </CardHeader>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>#</TableHead>
                    <TableHead>What was sent</TableHead>
                    <TableHead>At the door (①)</TableHead>
                    <TableHead>Processing (②)</TableHead>
                    <TableHead>Customer webhook (③)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {run.steps.map((s) => {
                    const info = KIND_INFO[s.kind];
                    return (
                      <TableRow
                        key={s.step}
                        className={
                          s.kind === "duplicate"
                            ? "bg-amber-50"
                            : s.kind === "stale"
                              ? "bg-slate-50"
                              : undefined
                        }
                      >
                        <TableCell className="font-mono text-xs">
                          {s.step}
                        </TableCell>
                        <TableCell className="max-w-xs">
                          <div className="flex items-center gap-2">
                            <Badge variant={info.variant}>{info.label}</Badge>
                            <span className="font-medium">{s.call_label}</span>
                            <span className="text-xs text-muted-foreground">
                              {formatDuration(s.duration_seconds)}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {info.sent}
                          </p>
                        </TableCell>
                        <TableCell className="max-w-sm text-xs">
                          <b>
                            {s.outcome === "duplicate"
                              ? "Duplicate — ignored"
                              : "Accepted"}
                          </b>
                          <p className="text-muted-foreground">{info.door}</p>
                        </TableCell>
                        <TableCell>
                          {s.outcome === "duplicate" ? (
                            <span className="text-xs text-muted-foreground">
                              nothing to process
                            </span>
                          ) : (
                            <EventStage
                              status={view.eventStatus.get(s.event_id)}
                            />
                          )}
                        </TableCell>
                        <TableCell>
                          <WebhookStage
                            step={s}
                            eventStatus={view.eventStatus.get(s.event_id)}
                            delivery={view.latest.get(s.event_id)}
                          />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>

          <Card
            className={view.allDone ? "border-emerald-300" : "opacity-80"}
          >
            <CardHeader>
              <CardTitle>
                {view.allDone
                  ? "✅ Result after processing"
                  : "Result so far (updates live)"}
              </CardTitle>
              <p className="text-sm text-muted-foreground">
                {view.calls.length} calls stored · {formatDuration(view.talk)}{" "}
                total talk time · <b>{view.billable} billable minutes</b> ·{" "}
                {view.delivered} customer webhooks delivered ·{" "}
                {view.duplicates} duplicates ignored
              </p>
            </CardHeader>
            <CardContent className="p-0">
              {view.calls.length === 0 ? (
                <p className="p-6 text-sm text-muted-foreground">
                  Calls appear here as the worker processes them…
                </p>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Call</TableHead>
                      <TableHead>Direction</TableHead>
                      <TableHead>Duration</TableHead>
                      <TableHead>Billable min</TableHead>
                      <TableHead>Revision</TableHead>
                      <TableHead>Note</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {[...view.calls]
                      .sort((a, b) =>
                        a.provider_call_id.localeCompare(b.provider_call_id),
                      )
                      .map((c) => {
                        const n = Number(c.provider_call_id.slice(-2));
                        return (
                          <TableRow key={c.id}>
                            <TableCell className="font-medium">
                              Call {n}
                            </TableCell>
                            <TableCell className="capitalize">
                              {c.direction}
                            </TableCell>
                            <TableCell>
                              {formatDuration(c.duration_seconds)}
                            </TableCell>
                            <TableCell>{c.billable_units ?? "—"}</TableCell>
                            <TableCell>{c.revision}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {c.revision > 1
                                ? "Updated by the newer event; the older (stale) one was ignored"
                                : [1, 4, 7].includes(n)
                                  ? "Sent twice — stored once"
                                  : ""}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
