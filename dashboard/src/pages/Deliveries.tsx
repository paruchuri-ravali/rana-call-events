import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Globe, RotateCcw, Send, Skull, Webhook, XCircle } from "lucide-react";
import { toast } from "sonner";
import { api, ApiError, type DeliverySummary } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { MetricCard, PageHeader, Panel, StatusPill } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, PaginationControls, TableSkeleton } from "@/components/states";
import { explainDelivery } from "@/lib/failure";
import { cn, formatDateTime, shortId, timeAgo, timeUntil } from "@/lib/utils";
import { refreshSoon } from "@/lib/refresh";

const PAGE_SIZE = 20;
const FILTERS = ["all", "delivered", "failed", "dead_letter"] as const;

export function DeliveriesPage({ onOpenEvent }: { onOpenEvent: (id: string) => void }) {
  const [status, setStatus] = useState<(typeof FILTERS)[number]>("all");
  const [page, setPage] = useState(0);
  const qc = useQueryClient();

  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats });
  const endpoints = useQuery({ queryKey: ["endpoints"], queryFn: api.endpoints });
  const urlById = new Map((endpoints.data?.endpoints ?? []).map((e) => [e.id, e.url]));

  const query = useQuery({
    queryKey: ["deliveries", status, page],
    queryFn: () =>
      api.deliveries({ status: status === "all" ? undefined : status, latest: true, limit: PAGE_SIZE, offset: page * PAGE_SIZE }),
    placeholderData: (p) => p,
  });
  useHandleUnauthorized(query.error);

  const done = (msg: string) => () => {
    toast.success(msg);
    refreshSoon(qc);
  };
  const retry = useMutation({
    mutationFn: (id: string) => api.retryDelivery(id),
    onSuccess: done("Delivery retried"),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Retry failed"),
  });
  const replay = useMutation({
    mutationFn: (id: string) => api.replayDelivery(id),
    onSuccess: done("Delivery replayed"),
    onError: (e) => toast.error(e instanceof ApiError ? e.message : "Replay failed"),
  });

  const dl = stats.data?.stats.deliveries;
  const total = dl ? dl.delivered + dl.failed + dl.deadLetter : 0;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Deliveries"
        description="Signed webhooks sent to your customer endpoints after each call is processed. Each row is a delivery in its current state; open the event to see every attempt and its HTTP response."
      />
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Delivered" value={dl?.delivered ?? "—"} icon={CheckCircle2} tone="green" progress={total ? ((dl?.delivered ?? 0) / total) * 100 : 0} hint={total ? `${(((dl?.delivered ?? 0) / total) * 100).toFixed(0)}% success` : undefined} />
        <MetricCard label="Failed (retrying)" value={dl?.failed ?? "—"} icon={XCircle} tone="amber" />
        <MetricCard label="Webhook dead letters" value={dl?.deadLetter ?? "—"} icon={Skull} tone={dl?.deadLetter ? "red" : "slate"} />
        <MetricCard label="Endpoint" value={endpoints.data?.endpoints[0] ? "Active" : "None"} icon={Globe} tone="blue" hint={endpoints.data?.endpoints[0]?.url} />
      </div>

      <Panel flush>
        <div className="flex items-center justify-between border-b border-slate-100 p-4">
          <p className="flex items-center gap-2 text-sm text-slate-500"><Webhook className="size-4" /> Every attempt is signed with HMAC-SHA256</p>
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5">
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => { setStatus(f); setPage(0); }}
                className={cn("rounded-md px-3 py-1.5 text-xs font-medium capitalize", status === f ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800")}
              >
                {f === "dead_letter" ? "Dead letter" : f}
              </button>
            ))}
          </div>
        </div>
        {query.isPending ? (
          <TableSkeleton rows={6} />
        ) : query.isError ? (
          <div className="p-6"><ErrorState message={(query.error as Error).message} onRetry={() => void query.refetch()} /></div>
        ) : query.data.deliveries.length === 0 ? (
          <EmptyState title="No deliveries" description="Deliveries appear after a processed call triggers the customer webhook." />
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>Destination</TableHead>
                  <TableHead>Event</TableHead>
                  <TableHead className="text-right">HTTP</TableHead>
                  <TableHead className="text-right">Attempt</TableHead>
                  <TableHead>Response / error</TableHead>
                  <TableHead>Attempted</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.deliveries.map((d: DeliverySummary) => (
                  <TableRow key={d.id} className={d.source_event_id ? "cursor-pointer" : ""} onClick={() => d.source_event_id && onOpenEvent(d.source_event_id)}>
                    <TableCell><StatusPill status={d.status} /></TableCell>
                    <TableCell className="max-w-[16rem] truncate font-mono text-xs text-slate-600" title={urlById.get(d.endpoint_id)}>
                      {urlById.get(d.endpoint_id) ?? shortId(d.endpoint_id)}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-slate-600">{shortId(d.source_event_id)}</TableCell>
                    <TableCell className="text-right font-mono text-xs">{d.response_status ?? "—"}</TableCell>
                    <TableCell className="text-right tabular-nums">#{d.attempt_number}</TableCell>
                    <TableCell className="max-w-sm text-xs">
                      {explainDelivery(d) ? (<><span className="block font-medium text-red-600">{explainDelivery(d)}</span>{d.error ? <span className="block truncate font-mono text-[11px] text-slate-400" title={d.error}>{d.error}</span> : null}</>) : d.signed ? <span className="text-slate-400">signed · {d.signature_short}</span> : "—"}
                      {d.next_retry_at && d.status === "failed" ? <span className="block text-amber-600">retry {timeUntil(d.next_retry_at)}</span> : null}
                    </TableCell>
                    <TableCell title={formatDateTime(d.attempted_at)} className="text-xs text-slate-500">{timeAgo(d.attempted_at)}</TableCell>
                    <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                      {d.status === "failed" ? (
                        <Button size="sm" variant="outline" disabled={retry.isPending} onClick={() => retry.mutate(d.id)}><Send className="mr-1.5 size-3.5" /> Retry</Button>
                      ) : d.status === "dead_letter" ? (
                        <Button size="sm" variant="outline" disabled={replay.isPending} onClick={() => replay.mutate(d.id)}><RotateCcw className="mr-1.5 size-3.5" /> Replay</Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <PaginationControls page={page} pageSize={PAGE_SIZE} total={query.data.total} onPageChange={setPage} />
          </>
        )}
      </Panel>
    </div>
  );
}
