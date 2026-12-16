import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  Loader2,
  Percent,
  Server,
  Skull,
  Webhook,
  XCircle,
} from "lucide-react";
import { api, fetchSystemHealth, type ProviderEventSummary } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { FailureReason, MetricCard, PageHeader, Panel, ProviderTag, StatusPill } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/states";
import { shortId, timeAgo } from "@/lib/utils";

const TOOLTIP_STYLE = {
  borderRadius: 8,
  border: "1px solid #e5e7eb",
  boxShadow: "0 4px 12px rgba(16,24,40,.08)",
  fontSize: 12,
};

function bucketEvents(events: ProviderEventSummary[]) {
  const map = new Map<number, { t: number; label: string; events: number; processed: number; failed: number }>();
  for (const e of events) {
    const d = new Date(e.created_at);
    d.setMinutes(Math.floor(d.getMinutes() / 5) * 5, 0, 0);
    const t = d.getTime();
    const b = map.get(t) ?? {
      t,
      label: d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      events: 0,
      processed: 0,
      failed: 0,
    };
    b.events += 1;
    if (e.status === "processed") b.processed += 1;
    if (e.status === "failed") b.failed += 1;
    map.set(t, b);
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}

export function OverviewPage({
  workspaceName,
  onOpenEvent,
  onNavigate,
}: {
  workspaceName: string;
  onOpenEvent: (id: string) => void;
  onNavigate: (view: string) => void;
}) {
  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats, refetchInterval: 5_000 });
  const recent = useQuery({
    queryKey: ["events", "overview"],
    queryFn: () => api.events({ limit: 100, offset: 0 }),
    refetchInterval: 5_000,
  });
  const failures = useQuery({
    queryKey: ["events", "overview-failed"],
    queryFn: () => api.events({ status: "failed", limit: 5, offset: 0 }),
    refetchInterval: 5_000,
  });
  const health = useQuery({ queryKey: ["health"], queryFn: fetchSystemHealth, refetchInterval: 10_000 });
  useHandleUnauthorized(stats.error);

  const buckets = useMemo(() => bucketEvents(recent.data?.events ?? []), [recent.data]);

  if (stats.isPending)
    return (
      <div className="space-y-6">
        <PageHeader title="Overview" />
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-6">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-32 rounded-xl" />
          ))}
        </div>
        <Skeleton className="h-72 rounded-xl" />
      </div>
    );
  if (stats.isError)
    return <ErrorState message={(stats.error as Error).message} onRetry={() => void stats.refetch()} />;

  const s = stats.data.stats;
  const settled = s.events.processed + s.events.failed;
  const successRate = settled === 0 ? null : (s.events.processed / settled) * 100;
  const inFlight = s.events.received + s.events.processing;
  const deliveryTotal = s.deliveries.delivered + s.deliveries.failed + s.deliveries.deadLetter;
  const deliveryRate = deliveryTotal === 0 ? null : (s.deliveries.delivered / deliveryTotal) * 100;
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  return (
    <div className="space-y-6">
      <PageHeader
        title={`${greeting}, ${workspaceName}`}
        description="Live view of webhook ingestion, processing and customer delivery for this workspace."
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-6">
        <MetricCard label="Total events" value={s.events.total.toLocaleString()} icon={Activity} tone="blue" hint="Received from providers" />
        <MetricCard label="Processed" value={s.events.processed.toLocaleString()} icon={CheckCircle2} tone="green" hint="Completed end-to-end" />
        <MetricCard label="Processing" value={inFlight} icon={Loader2} tone="blue" hint={`${s.events.received} queued · ${s.events.processing} running`} />
        <MetricCard label="Failed" value={s.events.failed} icon={XCircle} tone="red" hint="Awaiting retry or replay" />
        <MetricCard label="Dead-letter queue" value={s.dlq} icon={Skull} tone={s.dlq > 0 ? "red" : "slate"} hint="Retries exhausted" />
        <MetricCard
          label="Success rate"
          value={successRate === null ? "—" : `${successRate.toFixed(1)}%`}
          icon={Percent}
          tone="green"
          progress={successRate ?? 0}
          hint={settled === 0 ? "No settled events yet" : `${s.events.processed} of ${settled} settled`}
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Event processing activity" description="Events received per 5 minutes (latest 100 events)">
          <div className="h-60">
            {buckets.length === 0 ? (
              <p className="pt-24 text-center text-sm text-slate-400">No activity yet — send a sample event.</p>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={buckets} margin={{ left: -16, right: 8, top: 8 }}>
                  <defs>
                    <linearGradient id="evFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#2563eb" stopOpacity={0.25} />
                      <stop offset="100%" stopColor="#2563eb" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} stroke="#eef0f3" />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} />
                  <Area type="monotone" dataKey="events" name="Events" stroke="#2563eb" strokeWidth={2} fill="url(#evFill)" />
                </AreaChart>
              </ResponsiveContainer>
            )}
          </div>
        </Panel>
        <Panel title="Successful vs failed" description="Outcome of those events, per 5 minutes">
          <div className="h-60">
            {buckets.length === 0 ? (
              <p className="pt-24 text-center text-sm text-slate-400">Nothing to chart yet.</p>
            ) : (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={buckets} margin={{ left: -16, right: 8, top: 8 }}>
                  <CartesianGrid vertical={false} stroke="#eef0f3" />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: "#94a3b8" }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={TOOLTIP_STYLE} cursor={{ fill: "#f8fafc" }} />
                  <Bar dataKey="processed" name="Processed" stackId="a" fill="#10b981" />
                  <Bar dataKey="failed" name="Failed" stackId="a" fill="#ef4444" radius={[3, 3, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </Panel>
      </div>

      <div className="grid gap-4 xl:grid-cols-3">
        <Panel
          className="xl:col-span-2"
          title="Recent events"
          flush
          actions={
            <Button variant="ghost" size="sm" onClick={() => onNavigate("events")}>
              View all <ArrowRight className="ml-1 size-3.5" />
            </Button>
          }
        >
          {recent.isPending ? (
            <div className="space-y-2 p-5">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-9 w-full" />
              ))}
            </div>
          ) : (recent.data?.events.length ?? 0) === 0 ? (
            <p className="p-8 text-center text-sm text-slate-400">No events yet.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {recent.data!.events.slice(0, 7).map((e) => (
                <li key={e.id}>
                  <button
                    type="button"
                    onClick={() => onOpenEvent(e.id)}
                    className="flex w-full items-center gap-4 px-5 py-3 text-left transition-colors hover:bg-slate-50"
                  >
                    <StatusPill status={e.status} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-mono text-xs text-slate-800">{e.provider_event_id}</span>
                      <span className="block truncate text-xs text-slate-400">call {shortId(e.provider_call_id)}</span>
                    </span>
                    <ProviderTag name={e.provider} />
                    <span className="w-16 text-right text-xs text-slate-400">{timeAgo(e.created_at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <div className="space-y-4">
          <Panel title="System health">
            <ul className="space-y-3 text-sm">
              {[
                { icon: Server, label: "API", ok: health.data?.apiUp, detail: health.data?.uptimeSeconds != null ? `up ${Math.floor(health.data.uptimeSeconds / 60)}m` : "—" },
                { icon: Database, label: "PostgreSQL", ok: health.data?.databaseUp, detail: health.data?.databaseUp ? "ready" : "unreachable" },
                { icon: Activity, label: "Event pipeline", ok: s.events.failed === 0, detail: s.events.failed === 0 ? `${inFlight} in flight` : `${s.events.failed} failing` },
                { icon: Webhook, label: "Customer delivery", ok: s.deliveries.deadLetter === 0, detail: deliveryRate === null ? "no deliveries yet" : `${deliveryRate.toFixed(0)}% delivered` },
              ].map((r) => (
                <li key={r.label} className="flex items-center gap-3">
                  <span className="flex size-8 items-center justify-center rounded-lg bg-slate-100 text-slate-600">
                    <r.icon className="size-4" />
                  </span>
                  <span className="font-medium text-slate-700">{r.label}</span>
                  <span className="ml-auto flex items-center gap-2 text-xs text-slate-500">
                    {r.detail}
                    <span className={`size-2 rounded-full ${r.ok ? "bg-emerald-500" : r.ok === undefined ? "bg-slate-300" : "bg-amber-500"}`} />
                  </span>
                </li>
              ))}
            </ul>
          </Panel>

          <Panel
            title="Recent failures"
            flush
            actions={
              <Button variant="ghost" size="sm" onClick={() => onNavigate("retries")}>
                Retries <ArrowRight className="ml-1 size-3.5" />
              </Button>
            }
          >
            {(failures.data?.events.length ?? 0) === 0 ? (
              <p className="flex items-center gap-2 p-5 text-sm text-slate-500">
                <CheckCircle2 className="size-4 text-emerald-500" /> No failing events.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {failures.data!.events.map((e) => (
                  <li key={e.id}>
                    <button type="button" onClick={() => onOpenEvent(e.id)} className="flex w-full items-start gap-3 px-5 py-3 text-left hover:bg-slate-50">
                      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-red-500" />
                      <span className="min-w-0">
                        <span className="block truncate font-mono text-xs">{e.provider_event_id}</span>
                        <FailureReason message={e.last_error ?? "Processing failed"} />
                        <span className="text-[11px] text-slate-400">{e.failure_count} failure(s)</span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
