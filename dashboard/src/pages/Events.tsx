import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, CheckCircle2, Clock3, Search, XCircle } from "lucide-react";
import { api, type ProviderEventSummary } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { CopyText, FailureReason, MetricCard, PageHeader, Panel, ProviderTag, StatusPill } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, PaginationControls, TableSkeleton } from "@/components/states";
import { cn, elapsed, formatDateTime, shortId, timeAgo } from "@/lib/utils";

const PAGE_SIZE = 20;
const FILTERS = ["all", "received", "processing", "processed", "failed"] as const;

export function EventsPage({ onOpenEvent }: { onOpenEvent: (id: string) => void }) {
  const [status, setStatus] = useState<(typeof FILTERS)[number]>("all");
  const [page, setPage] = useState(0);
  const [searchText, setSearchText] = useState("");
  const [search, setSearch] = useState("");
  const [eventType, setEventType] = useState("");

  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats, refetchInterval: 5_000 });
  const query = useQuery({
    queryKey: ["events", status, page, search, eventType],
    queryFn: () =>
      api.events({
        status: status === "all" ? undefined : status,
        q: search || undefined,
        eventType: eventType || undefined,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      }),
    refetchInterval: 5_000,
    placeholderData: (prev) => prev,
  });
  useHandleUnauthorized(query.error);
  const ev = stats.data?.stats.events;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Events"
        description="Every provider webhook received for this workspace. Click an event to inspect its payload, lifecycle and processing history."
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Total received" value={ev?.total ?? "—"} icon={Activity} tone="blue" />
        <MetricCard label="Processed" value={ev?.processed ?? "—"} icon={CheckCircle2} tone="green" />
        <MetricCard label="In flight" value={ev ? ev.received + ev.processing : "—"} icon={Clock3} tone="amber" hint="Queued or running" />
        <MetricCard label="Failed" value={ev?.failed ?? "—"} icon={XCircle} tone="red" />
      </div>

      <Panel flush>
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 p-4">
          <form
            className="flex min-w-72 flex-1 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setSearch(searchText.trim());
              setPage(0);
            }}
          >
            <div className="relative flex-1">
              <Search className="absolute left-3 top-2.5 size-4 text-slate-400" />
              <Input
                className="h-9 bg-slate-50 pl-9"
                placeholder="Search by event ID or call ID…"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
            </div>
            <Button type="submit" variant="outline" size="sm">Search</Button>
            {search || eventType ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setSearchText("");
                  setEventType("");
                  setPage(0);
                }}
              >
                Clear
              </Button>
            ) : null}
          </form>
          <select
            className="h-9 rounded-md border bg-white px-3 text-sm text-slate-700"
            value={eventType}
            onChange={(e) => {
              setEventType(e.target.value);
              setPage(0);
            }}
          >
            <option value="">All event types</option>
            <option value="call.completed">call.completed</option>
          </select>
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5">
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => {
                  setStatus(f);
                  setPage(0);
                }}
                className={cn(
                  "rounded-md px-3 py-1.5 text-xs font-medium capitalize transition-colors",
                  status === f ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-800",
                )}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        {query.isPending ? (
          <TableSkeleton rows={8} />
        ) : query.isError ? (
          <div className="p-6">
            <ErrorState message={(query.error as Error).message} onRetry={() => void query.refetch()} />
          </div>
        ) : query.data.events.length === 0 ? (
          <EmptyState
            title="No events match"
            description={search || status !== "all" || eventType ? "Try clearing the search or filters." : "Events appear here as soon as a provider sends a webhook."}
          />
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Status</TableHead>
                  <TableHead>Event ID</TableHead>
                  <TableHead>Provider</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Call</TableHead>
                  <TableHead className="text-right">Attempts</TableHead>
                  <TableHead>Received</TableHead>
                  <TableHead>Failure reason</TableHead>
                  <TableHead className="text-right">Latency</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.events.map((e: ProviderEventSummary) => (
                  <TableRow key={e.id} className="cursor-pointer" onClick={() => onOpenEvent(e.id)}>
                    <TableCell><StatusPill status={e.status} /></TableCell>
                    <TableCell className="max-w-[18rem]"><CopyText text={e.provider_event_id} /></TableCell>
                    <TableCell><ProviderTag name={e.provider} /></TableCell>
                    <TableCell><code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-700">{e.event_type}</code></TableCell>
                    <TableCell className="font-mono text-xs text-slate-600">{shortId(e.provider_call_id)}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {e.attempt_count}
                      {e.failure_count > 0 ? <span className="ml-1 text-xs text-red-500">({e.failure_count} failed)</span> : null}
                    </TableCell>
                    <TableCell title={formatDateTime(e.created_at)}>
                      <span className="text-sm text-slate-700">{timeAgo(e.created_at)}</span>
                      <span className="block text-[11px] text-slate-400">{formatDateTime(e.created_at)}</span>
                    </TableCell>
                    <TableCell><FailureReason message={e.status === "failed" ? e.last_error ?? "Processing failed" : null} /></TableCell>
                    <TableCell className="text-right text-sm tabular-nums text-slate-600">{elapsed(e.created_at, e.processed_at)}</TableCell>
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
