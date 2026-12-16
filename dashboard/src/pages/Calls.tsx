import { Fragment, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Clock3, Gauge, PhoneCall } from "lucide-react";
import { api, type CallSummary } from "@/lib/api";
import { MetricCard, PageHeader } from "@/components/kit";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  EmptyState,
  ErrorState,
  PaginationControls,
  TableSkeleton,
} from "@/components/states";
import { formatDateTime, formatDuration } from "@/lib/utils";

const PAGE_SIZE = 15;

export function CallsPage() {
  const [page, setPage] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ["calls", page],
    queryFn: () => api.calls({ limit: PAGE_SIZE, offset: page * PAGE_SIZE }),
    refetchInterval: 5_000,
  });
  useHandleUnauthorized(query.error);
  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats, refetchInterval: 5_000 });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Calls"
        description="Calls created from processed events. Each provider call is stored exactly once; newer events update the same row (revision) instead of creating duplicates."
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <MetricCard label="Calls stored" value={query.data?.total ?? "—"} icon={PhoneCall} tone="blue" />
        <MetricCard label="Total talk time" value={stats.data ? `${Math.floor(stats.data.stats.totalDurationSeconds / 60)}m ${stats.data.stats.totalDurationSeconds % 60}s` : "—"} icon={Clock3} tone="slate" />
        <MetricCard label="Billable units" value={stats.data?.stats.totalBillableUnits ?? "—"} icon={Gauge} tone="green" hint="Whole minutes, rounded up" />
      </div>
    <Card>
      <CardHeader>
        <CardTitle>Calls</CardTitle>
        <p className="text-sm text-muted-foreground">
          Each provider call is stored exactly once; later events update the
          same row (revision) instead of creating duplicates.
        </p>
      </CardHeader>
      <CardContent className="p-0">
        {query.isPending ? (
          <TableSkeleton rows={6} />
        ) : query.isError ? (
          <div className="p-6">
            <ErrorState
              message={(query.error as Error).message}
              onRetry={() => void query.refetch()}
            />
          </div>
        ) : query.data.calls.length === 0 ? (
          <EmptyState
            title="No calls yet"
            description="Calls appear once a provider event is processed. Use Send Test Event."
          />
        ) : (
          <>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Call</TableHead>
                  <TableHead>Direction</TableHead>
                  <TableHead>From → To</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Duration</TableHead>
                  <TableHead>Billable units</TableHead>
                  <TableHead>Revision</TableHead>
                  <TableHead>Updated</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {query.data.calls.map((c: CallSummary) => (
                  <Fragment key={c.id}>
                  <TableRow
                    className="cursor-pointer"
                    onClick={() => setOpen(open === c.id ? null : c.id)}
                  >
                    <TableCell className="font-mono text-xs">
                      {c.provider_call_id}
                    </TableCell>
                    <TableCell className="capitalize">{c.direction}</TableCell>
                    <TableCell className="font-mono text-xs">
                      {c.from_number} → {c.to_number}
                    </TableCell>
                    <TableCell>
                      <Badge variant="outline" className="capitalize">
                        {c.status}
                      </Badge>
                    </TableCell>
                    <TableCell>{formatDuration(c.duration_seconds)}</TableCell>
                    <TableCell>{c.billable_units ?? "—"}</TableCell>
                    <TableCell>{c.revision}</TableCell>
                    <TableCell className="text-xs">
                      {formatDateTime(c.updated_at)}
                    </TableCell>
                  </TableRow>
                  {open === c.id ? (
                    <TableRow className="bg-slate-50 hover:bg-slate-50">
                      <TableCell colSpan={8}>
                        <dl className="grid gap-3 py-2 text-xs sm:grid-cols-3 lg:grid-cols-4">
                          {[
                            ["Internal ID", c.id],
                            ["Provider call ID", c.provider_call_id],
                            ["Started", formatDateTime(c.started_at)],
                            ["Ended", formatDateTime(c.ended_at)],
                            ["Provider duration", formatDuration(c.duration_seconds)],
                            ["Billed duration", formatDuration(c.usage_duration_seconds)],
                            ["Usage corrections", String(c.correction_count ?? 0)],
                            ["Revision", `${c.revision} (increments on each newer event)`],
                          ].map(([k, v]) => (
                            <div key={k}>
                              <dt className="text-muted-foreground">{k}</dt>
                              <dd className="break-all font-mono">{v}</dd>
                            </div>
                          ))}
                        </dl>
                      </TableCell>
                    </TableRow>
                  ) : null}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
            <PaginationControls
              page={page}
              pageSize={PAGE_SIZE}
              total={query.data.total}
              onPageChange={setPage}
            />
          </>
        )}
      </CardContent>
    </Card>
    </div>
  );
}
