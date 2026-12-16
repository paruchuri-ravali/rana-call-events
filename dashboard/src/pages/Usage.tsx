import { useQuery } from "@tanstack/react-query";
import { PageHeader } from "@/components/kit";
import { api } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { EmptyState, ErrorState, TableSkeleton } from "@/components/states";
import { formatDateTime, formatDuration } from "@/lib/utils";

export function UsagePage() {
  const query = useQuery({
    queryKey: ["usage"],
    queryFn: api.usage,
    refetchInterval: 5_000,
  });
  useHandleUnauthorized(query.error);

  if (query.isPending) return <TableSkeleton rows={4} />;
  if (query.isError) {
    return (
      <ErrorState
        message={(query.error as Error).message}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const { months, corrections } = query.data;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Usage"
        description="Per-workspace usage ledger. Late events correct usage through an append-only audit trail — nothing is silently overwritten."
      />
      <Card>
        <CardHeader>
          <CardTitle>Monthly usage</CardTitle>
          <p className="text-sm text-muted-foreground">
            Each call&apos;s duration is rounded up to whole minutes to get
            billable units.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          {months.length === 0 ? (
            <EmptyState
              title="No usage yet"
              description="Usage is recorded when a completed call is processed."
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Period</TableHead>
                  <TableHead>Calls</TableHead>
                  <TableHead>Talk time</TableHead>
                  <TableHead>Billable units</TableHead>
                  <TableHead>Corrections</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {months.map((m) => (
                  <TableRow key={m.period}>
                    <TableCell className="font-mono text-xs">
                      {m.period.slice(0, 7)}
                    </TableCell>
                    <TableCell>{m.calls}</TableCell>
                    <TableCell>{formatDuration(m.duration_seconds)}</TableCell>
                    <TableCell className="font-medium">
                      {m.billable_units}
                    </TableCell>
                    <TableCell>{m.corrections}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Late-event corrections (audit trail)</CardTitle>
          <p className="text-sm text-muted-foreground">
            When a late event changes a call&apos;s duration, the ledger is
            corrected and every change is recorded here.
          </p>
        </CardHeader>
        <CardContent className="p-0">
          {corrections.length === 0 ? (
            <EmptyState
              title="No corrections"
              description="No usage has needed correcting."
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Call</TableHead>
                  <TableHead>Before</TableHead>
                  <TableHead>After</TableHead>
                  <TableHead>Change</TableHead>
                  <TableHead>Reason</TableHead>
                  <TableHead>When</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {corrections.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="font-mono text-xs">
                      {r.provider_call_id}
                    </TableCell>
                    <TableCell>{formatDuration(r.old_duration_seconds)}</TableCell>
                    <TableCell>{formatDuration(r.new_duration_seconds)}</TableCell>
                    <TableCell>
                      {r.delta_seconds > 0 ? "+" : ""}
                      {r.delta_seconds}s
                    </TableCell>
                    <TableCell className="text-xs">{r.reason}</TableCell>
                    <TableCell className="text-xs">
                      {formatDateTime(r.created_at)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
