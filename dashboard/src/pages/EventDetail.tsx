import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Skull } from "lucide-react";
import { DEMO_MODE } from "@/lib/demo-workspaces";
import { api, ApiError } from "@/lib/api";
import { useHandleUnauthorized } from "@/hooks/use-auth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  EventStatusBadge,
  DeliveryStatusBadge,
} from "@/components/status-badges";
import { EventTimeline } from "@/components/event-timeline";
import { ErrorState } from "@/components/states";
import { formatDateTime, formatDuration } from "@/lib/utils";

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div>
      <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <p className="mt-0.5 break-all text-sm">{value ?? "—"}</p>
    </div>
  );
}

export function EventDetailPage({
  eventId,
  onBack,
}: {
  eventId: string;
  onBack: () => void;
}) {
  const query = useQuery({
    queryKey: ["event", eventId],
    queryFn: () => api.eventDetail(eventId),
    // Poll while the event is still moving through the pipeline.
    refetchInterval: (q) => {
      const status = (q.state.data as any)?.event?.status as string | undefined;
      return status === "processed" || status === "failed" ? false : 2_000;
    },
  });
  useHandleUnauthorized(query.error);
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Demo helpers: drive the REAL /fail endpoint (the same one a worker calls
  // when processing throws). Pushing to the DLQ simply records 5 failures.
  const simulateFailures = async (times: number) => {
    setBusy(true);
    setActionError(null);
    try {
      for (let i = 0; i < times; i++) {
        await api.failEvent(eventId, "Simulated processing error (demo)");
      }
      await queryClient.invalidateQueries();
    } catch (e) {
      setActionError(e instanceof ApiError ? e.message : "Action failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <Button variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft className="mr-2 size-4" /> Back to events
        </Button>
        <h2 className="text-lg font-semibold">Event processing</h2>
        {DEMO_MODE ? (
          <div className="ml-auto flex flex-wrap gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void simulateFailures(1)}
            >
              <AlertTriangle className="mr-1 size-4" /> Simulate failure
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void simulateFailures(5)}
            >
              <Skull className="mr-1 size-4" /> Push to dead-letter queue
            </Button>
          </div>
        ) : null}
      </div>
      {actionError ? (
        <p className="text-sm text-destructive">{actionError}</p>
      ) : null}

      {query.isPending ? (
        <div className="grid gap-6 lg:grid-cols-2">
          <Skeleton className="h-96 w-full" />
          <Skeleton className="h-96 w-full" />
        </div>
      ) : query.isError ? (
        <ErrorState
          message={(query.error as Error).message}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader className="flex flex-row items-center justify-between">
                <CardTitle>Processing timeline</CardTitle>
                <EventStatusBadge status={query.data.event.status} />
              </CardHeader>
              <CardContent>
                <EventTimeline detail={query.data} />
              </CardContent>
            </Card>

            <div className="space-y-6">
              <Card>
                <CardHeader>
                  <CardTitle>Event</CardTitle>
                </CardHeader>
                <CardContent className="grid gap-4 sm:grid-cols-2">
                  <Field label="Internal ID" value={query.data.event.id} />
                  <Field
                    label="Provider event ID"
                    value={query.data.event.provider_event_id}
                  />
                  <Field
                    label="Provider call ID"
                    value={
                      query.data.event.provider_call_id ??
                      query.data.call?.provider_call_id
                    }
                  />
                  <Field label="Type" value={query.data.event.event_type} />
                  <Field
                    label="Provider sequence"
                    value={query.data.event.provider_sequence}
                  />
                  <Field
                    label="Attempts / failures"
                    value={`${query.data.event.attempt_count} / ${query.data.event.failure_count}`}
                  />
                  <Field
                    label="Next retry"
                    value={formatDateTime(query.data.event.next_retry_at)}
                  />
                  <Field
                    label="Occurred (provider)"
                    value={formatDateTime(query.data.event.occurred_at)}
                  />
                  {query.data.event.last_error ? (
                    <div className="sm:col-span-2">
                      <Field
                        label="Last error"
                        value={query.data.event.last_error}
                      />
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              <Card>
                <CardHeader>
                  <CardTitle>Call &amp; usage</CardTitle>
                </CardHeader>
                <CardContent className="grid gap-4 sm:grid-cols-2">
                  {query.data.call ? (
                    <>
                      <Field
                        label="Call status"
                        value={query.data.call.status}
                      />
                      <Field
                        label="Direction"
                        value={query.data.call.direction}
                      />
                      <Field
                        label="From → To"
                        value={`${query.data.call.from_number} → ${query.data.call.to_number}`}
                      />
                      <Field
                        label="Duration"
                        value={formatDuration(query.data.call.duration_seconds)}
                      />
                      <Field
                        label="Started"
                        value={formatDateTime(query.data.call.started_at)}
                      />
                      <Field
                        label="Ended"
                        value={formatDateTime(query.data.call.ended_at)}
                      />
                      <Field
                        label="Revision"
                        value={query.data.call.revision}
                      />
                    </>
                  ) : (
                    <p className="text-sm text-muted-foreground sm:col-span-2">
                      No call row yet — the worker creates it during processing.
                    </p>
                  )}
                  {query.data.usage ? (
                    <>
                      <Field
                        label="Usage period"
                        value={query.data.usage.period}
                      />
                      <Field
                        label="Accounted duration"
                        value={`${formatDuration(query.data.usage.duration_seconds)} (${query.data.usage.billable_units} unit(s))`}
                      />
                      <Field
                        label="Corrections"
                        value={query.data.usage.correction_count}
                      />
                      <Field
                        label="Usage updated"
                        value={formatDateTime(query.data.usage.updated_at)}
                      />
                    </>
                  ) : null}
                </CardContent>
              </Card>
            </div>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>Customer webhook deliveries</CardTitle>
            </CardHeader>
            <CardContent>
              {query.data.deliveries.length === 0 ? (
                <p className="text-sm text-muted-foreground">
                  No customer deliveries recorded for this event yet.
                </p>
              ) : (
                <div className="space-y-2">
                  {query.data.deliveries.map((d) => (
                    <div
                      key={d.id}
                      className="flex flex-wrap items-center gap-3 rounded-lg border px-3 py-2 text-sm"
                    >
                      <DeliveryStatusBadge status={d.status} />
                      <span className="text-muted-foreground">
                        attempt {d.attempt_number}
                      </span>
                      <span>HTTP {d.response_status ?? "—"}</span>
                      {d.error ? (
                        <Badge
                          variant="outline"
                          className="max-w-full truncate"
                        >
                          {d.error}
                        </Badge>
                      ) : null}
                      <span className="ml-auto text-xs text-muted-foreground">
                        {formatDateTime(d.attempted_at)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Stored payload</CardTitle>
            </CardHeader>
            <CardContent>
              <pre className="max-h-80 overflow-auto rounded-lg bg-slate-950 p-4 text-xs text-slate-100">
                {JSON.stringify(query.data.event.payload, null, 2)}
              </pre>
              <p className="mt-2 text-xs text-muted-foreground">
                Exactly as validated and stored at ingestion (client-supplied
                workspace fields are stripped by the backend).
              </p>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
