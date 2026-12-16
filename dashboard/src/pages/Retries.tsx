import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock3, RotateCcw, Skull, Timer } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError, type ProviderEventSummary } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { FailureReason, MetricCard, PageHeader, Panel, StatusPill } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, PaginationControls, TableSkeleton } from "@/components/states";
import { shortId, timeUntil } from "@/lib/utils";
import { refreshSoon } from "@/lib/refresh";

const PAGE_SIZE = 15;
const DLQ_THRESHOLD = 5;

export function RetriesPage({ onOpenEvent }: { onOpenEvent: (id: string) => void }) {
  const [page, setPage] = useState(0);
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ["events", "failed", page],
    queryFn: () => api.events({ status: "failed", limit: PAGE_SIZE, offset: page * PAGE_SIZE }),
  });
  useHandleUnauthorized(query.error);

  const schedule = useMutation({
    mutationFn: (id: string) => api.scheduleRetry(id),
    onSuccess: () => {
      toast.success("Retry scheduled", { description: "Re-queued after exponential backoff." });
      refreshSoon(qc);
    },
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Scheduling retry failed"),
  });

  const rows = query.data?.events ?? [];
  const retryable = rows.filter((e) => e.failure_count < DLQ_THRESHOLD);
  const scheduled = rows.filter((e) => e.next_retry_at).length;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Retries"
        description="Failed events that are still retryable. Each failure schedules the next attempt with exponential backoff; after the maximum attempts an event moves to the dead-letter queue."
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <MetricCard label="Failed events" value={query.data?.total ?? "—"} icon={Timer} tone="amber" />
        <MetricCard label="Retryable now" value={retryable.length} icon={RotateCcw} tone="blue" hint={`Fewer than ${DLQ_THRESHOLD} failures`} />
        <MetricCard label="Retry scheduled" value={scheduled} icon={Clock3} tone="green" hint="Next attempt has a date" />
      </div>
      <Panel flush>
        {query.isPending ? (
          <TableSkeleton rows={5} />
        ) : query.isError ? (
          <div className="p-6"><ErrorState message={(query.error as Error).message} onRetry={() => void query.refetch()} /></div>
        ) : rows.length === 0 ? (
          <EmptyState title="Nothing waiting to retry" description="Failed events appear here with their retry count and next scheduled attempt." />
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Type</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead>Call</TableHead>
                  <TableHead className="text-right">Failures</TableHead>
                  <TableHead>Next retry</TableHead>
                  <TableHead>Last error</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((e: ProviderEventSummary) => {
                  const permanent = e.failure_count >= DLQ_THRESHOLD;
                  return (
                    <TableRow key={e.id} className="cursor-pointer" onClick={() => onOpenEvent(e.id)}>
                      <TableCell>
                        {permanent ? <StatusPill status="dead_letter" label="Permanent" /> : <StatusPill status="retrying" label="Retryable" />}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{e.provider_event_id}</TableCell>
                      <TableCell className="font-mono text-xs text-slate-600">{shortId(e.provider_call_id)}</TableCell>
                      <TableCell className="text-right tabular-nums">{e.failure_count} / {DLQ_THRESHOLD}</TableCell>
                      <TableCell className="text-xs">{permanent ? "—" : e.next_retry_at ? timeUntil(e.next_retry_at) : "not scheduled"}</TableCell>
                      <TableCell><FailureReason message={e.last_error ?? "Processing failed"} /></TableCell>
                      <TableCell className="text-right">
                        {permanent ? (
                          <span className="inline-flex items-center gap-1 text-xs text-slate-400"><Skull className="size-3.5" /> in DLQ</span>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={schedule.isPending}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              schedule.mutate(e.id);
                            }}
                          >
                            <Timer className="mr-1.5 size-3.5" /> Schedule retry
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            <PaginationControls page={page} pageSize={PAGE_SIZE} total={query.data!.total} onPageChange={setPage} />
          </>
        )}
      </Panel>
    </div>
  );
}
