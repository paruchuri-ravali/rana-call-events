import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertOctagon, Layers, RotateCcw, ShieldCheck, Skull } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError, type DlqEvent } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { FailureReason, MetricCard, PageHeader, Panel, StatusPill } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, TableSkeleton } from "@/components/states";
import { classifyReason } from "@/lib/failure";
import { shortId, timeAgo } from "@/lib/utils";
import { refreshSoon } from "@/lib/refresh";

export function DlqPage({ onOpenEvent }: { onOpenEvent: (id: string) => void }) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ["dlq"], queryFn: api.dlq });
  useHandleUnauthorized(query.error);

  const replay = useMutation({
    mutationFn: (id: string) => api.replayEvent(id),
    onSuccess: () => {
      toast.success("Event replayed", { description: "Reset to received; a worker will reprocess it." });
      refreshSoon(qc);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Replay failed"),
  });

  const events = query.data?.events ?? [];
  const reasons = new Map<string, number>();
  for (const e of events) {
    const r = classifyReason(e.last_error).label;
    reasons.set(r, (reasons.get(r) ?? 0) + 1);
  }
  const topReasons = [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Dead Letter Queue (events)"
        description="Events whose processing failed repeatedly and exhausted automatic retries. They stay failed until someone fixes the cause and replays them. Customer webhooks that were dead-lettered are separate: see Deliveries."
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <MetricCard label="Permanently failed" value={query.data?.count ?? "—"} icon={Skull} tone={events.length ? "red" : "slate"} hint="Retries exhausted" />
        <MetricCard label="Distinct failure reasons" value={reasons.size} icon={Layers} tone="amber" />
        <MetricCard label="Recoverable by replay" value={events.length} icon={ShieldCheck} tone="green" hint="Replay resets to received" />
      </div>

      {topReasons.length > 0 ? (
        <Panel title="Top failure reasons">
          <ul className="space-y-2">
            {topReasons.map(([reason, n]) => (
              <li key={reason} className="flex items-center gap-3 text-sm">
                <AlertOctagon className="size-4 shrink-0 text-red-500" />
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-slate-700">{reason}</span>
                <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">{n}</span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel flush>
        {query.isPending ? (
          <TableSkeleton rows={4} />
        ) : query.isError ? (
          <div className="p-6"><ErrorState message={(query.error as Error).message} onRetry={() => void query.refetch()} /></div>
        ) : events.length === 0 ? (
          <EmptyState title="Dead-letter queue is empty" description="Events that fail repeatedly land here. Use the Live Demo to push one." />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>State</TableHead>
                <TableHead>Event</TableHead>
                <TableHead>Call</TableHead>
                <TableHead className="text-right">Retry attempts</TableHead>
                <TableHead>Failure reason</TableHead>
                <TableHead>Received</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.map((e: DlqEvent) => (
                <TableRow key={e.event_id} className="cursor-pointer" onClick={() => onOpenEvent(e.event_id)}>
                  <TableCell><StatusPill status="dead_letter" label="Permanent" /></TableCell>
                  <TableCell className="font-mono text-xs">{e.provider_event_id}</TableCell>
                  <TableCell className="font-mono text-xs text-slate-600">{shortId(e.provider_call_id)}</TableCell>
                  <TableCell className="text-right tabular-nums">{e.failure_count}</TableCell>
                  <TableCell><FailureReason message={e.last_error ?? "Processing failed"} /></TableCell>
                  <TableCell className="text-xs text-slate-500">{timeAgo(e.created_at)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={replay.isPending}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        replay.mutate(e.event_id);
                      }}
                    >
                      <RotateCcw className="mr-1.5 size-3.5" /> Replay
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Panel>
    </div>
  );
}
