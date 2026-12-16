import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, RotateCcw, Skull, Timer } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError } from "@/lib/api";
import { DEMO_MODE } from "@/lib/demo-workspaces";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  CopyText,
  Drawer,
  Fact,
  JsonViewer,
  Panel,
  ProviderTag,
  StatusPill,
} from "@/components/kit";
import {
  buildHistory,
  ErrorCallout,
  HistoryList,
  LifecycleFacts,
  LifecycleStepper,
} from "@/components/lifecycle";
import { DEMO_REASONS } from "@/lib/failure";
import { formatDateTime, formatDuration } from "@/lib/utils";

/** Same default as the backend RETRY_MAX_ATTEMPTS. */
const DLQ_THRESHOLD = 5;

export function EventDrawer({
  eventId,
  workspaceName,
  onClose,
}: {
  eventId: string | null;
  workspaceName?: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<string>(DEMO_REASONS[0].value);

  const query = useQuery({
    queryKey: ["event", eventId],
    queryFn: () => api.eventDetail(eventId!),
    enabled: !!eventId,
    refetchInterval: (q) => {
      const st = (q.state.data as any)?.event?.status as string | undefined;
      return st === "processed" ? 5_000 : 1_500;
    },
  });
  useHandleUnauthorized(query.error);

  const refresh = () => qc.invalidateQueries();

  const retry = useMutation({
    mutationFn: () => api.scheduleRetry(eventId!),
    onSuccess: () => {
      toast.success("Retry scheduled", {
        description: "Exponential backoff applies before it is re-queued.",
      });
      void refresh();
    },
    onError: (e) =>
      toast.error(e instanceof ApiError ? e.message : "Could not schedule retry"),
  });
  const replay = useMutation({
    mutationFn: () => api.replayEvent(eventId!),
    onSuccess: () => {
      toast.success("Event replayed", {
        description: "Reset to received; a worker will reprocess it.",
      });
      void refresh();
    },
    onError: (e) =>
      toast.error(e instanceof ApiError ? e.message : "Replay failed"),
  });

  const simulate = async (times: number) => {
    setBusy(true);
    try {
      for (let i = 0; i < times; i++)
        await api.failEvent(eventId!, reason);
      toast.warning(
        times >= DLQ_THRESHOLD ? "Moved to the dead-letter queue" : "Failure recorded",
      );
      await refresh();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  const d = query.data;
  const e = d?.event;
  const inDlq = !!e && e.status === "failed" && e.failure_count >= DLQ_THRESHOLD;

  return (
    <Drawer
      open={!!eventId}
      onClose={onClose}
      title={
        e ? (
          <span className="flex flex-wrap items-center gap-3">
            Event
            <StatusPill status={inDlq ? "dead_letter" : e.status} />
          </span>
        ) : (
          "Event"
        )
      }
      subtitle={e ? <CopyText text={e.provider_event_id} /> : undefined}
      footer={
        e ? (
          <>
            {e.status === "failed" && !inDlq ? (
              <Button
                size="sm"
                onClick={() => retry.mutate()}
                disabled={retry.isPending}
              >
                <Timer className="mr-1.5 size-4" /> Schedule retry
              </Button>
            ) : null}
            {inDlq ? (
              <Button
                size="sm"
                onClick={() => replay.mutate()}
                disabled={replay.isPending}
              >
                <RotateCcw className="mr-1.5 size-4" /> Replay from DLQ
              </Button>
            ) : null}
            {DEMO_MODE ? (
              <>
                <select
                  className="h-8 rounded-md border bg-white px-2 text-xs"
                  value={reason}
                  onChange={(ev) => setReason(ev.target.value)}
                  aria-label="Simulated failure reason"
                >
                  {DEMO_REASONS.map((r) => (
                    <option key={r.value} value={r.value}>{r.label}</option>
                  ))}
                </select>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void simulate(1)}
                >
                  <AlertTriangle className="mr-1.5 size-4" /> Simulate failure
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void simulate(DLQ_THRESHOLD)}
                >
                  <Skull className="mr-1.5 size-4" /> Push to DLQ
                </Button>
              </>
            ) : null}
            <Button size="sm" variant="ghost" className="ml-auto" onClick={onClose}>
              Close
            </Button>
          </>
        ) : undefined
      }
    >
      {query.isPending ? (
        <div className="space-y-4">
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-48 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      ) : query.isError || !d || !e ? (
        <p className="text-sm text-red-600">
          {(query.error as Error | null)?.message ?? "Could not load this event."}
        </p>
      ) : (
        <>
          <Panel title="Processing lifecycle">
            <div className="space-y-5">
              <LifecycleStepper detail={d} />
              <div className="border-t border-slate-100 pt-4">
                <LifecycleFacts detail={d} />
              </div>
            </div>
          </Panel>

          {e.last_error ? (
            <ErrorCallout message={e.last_error} failures={e.failure_count} />
          ) : null}
          {e.next_retry_at ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
              Next retry scheduled for {formatDateTime(e.next_retry_at)}.
            </p>
          ) : null}
          {inDlq ? (
            <p className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
              <b>Permanently failed.</b> Automatic retries are exhausted
              ({e.failure_count} ≥ {DLQ_THRESHOLD}). Replay it manually once the
              cause is fixed.
            </p>
          ) : null}

          <Panel title="Event details">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4">
              <Fact label="Event ID">
                <CopyText text={e.id} />
              </Fact>
              <Fact label="Provider event ID">
                <CopyText text={e.provider_event_id} />
              </Fact>
              <Fact label="Provider">
                <ProviderTag name={e.provider} />
              </Fact>
              <Fact label="Event type">
                <code className="text-xs">{e.event_type}</code>
              </Fact>
              <Fact label="Workspace">{workspaceName ?? "—"}</Fact>
              <Fact label="Provider sequence">
                <code className="text-xs">{e.provider_sequence ?? "—"}</code>
              </Fact>
              <Fact label="Received">{formatDateTime(e.created_at)}</Fact>
              <Fact label="Processed">{formatDateTime(e.processed_at)}</Fact>
              <Fact label="Occurred at provider">
                {formatDateTime(e.occurred_at)}
              </Fact>
              <Fact label="Signature timestamp">
                {formatDateTime(e.signature_timestamp)}
              </Fact>
            </dl>
          </Panel>

          <Panel title="Processing history" description="Every row is backed by a stored timestamp. ≈ marks a value derived from the lease.">
            <HistoryList items={buildHistory(d)} />
          </Panel>

          {d.call ? (
            <Panel title="Resulting call & usage">
              <dl className="grid grid-cols-2 gap-x-6 gap-y-4">
                <Fact label="Call ID">
                  <CopyText text={d.call.provider_call_id} />
                </Fact>
                <Fact label="Status">
                  <StatusPill status={d.call.status} />
                </Fact>
                <Fact label="Direction">
                  <span className="capitalize">{d.call.direction}</span>
                </Fact>
                <Fact label="From → To">
                  <code className="text-xs">
                    {d.call.from_number} → {d.call.to_number}
                  </code>
                </Fact>
                <Fact label="Duration">{formatDuration(d.call.duration_seconds)}</Fact>
                <Fact label="Revision">{d.call.revision}</Fact>
                {d.usage ? (
                  <>
                    <Fact label="Billable units">{d.usage.billable_units}</Fact>
                    <Fact label="Usage corrections">{d.usage.correction_count}</Fact>
                  </>
                ) : null}
              </dl>
            </Panel>
          ) : null}

          <Panel title={`Customer webhook deliveries (${d.deliveries.length})`}>
            {d.deliveries.length === 0 ? (
              <p className="text-sm text-slate-500">
                No deliveries recorded for this event.
              </p>
            ) : (
              <ul className="divide-y divide-slate-100">
                {d.deliveries.map((x) => (
                  <li key={x.id} className="flex flex-wrap items-center gap-3 py-2.5 text-sm">
                    <StatusPill status={x.status} />
                    <span className="text-slate-500">attempt {x.attempt_number}</span>
                    <span className="font-mono text-xs">HTTP {x.response_status ?? "—"}</span>
                    {x.error ? (
                      <span className="max-w-full truncate text-xs text-red-600">{x.error}</span>
                    ) : null}
                    <span className="ml-auto text-xs text-slate-400">
                      {formatDateTime(x.attempted_at)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Original payload" description="As validated and stored at ingestion.">
            <JsonViewer data={e.payload} />
          </Panel>
        </>
      )}
    </Drawer>
  );
}
