import { Check, Loader2, X } from "lucide-react";
import type { EventDetailResponse } from "@/lib/api";
import { formatDateTime } from "@/lib/utils";
import { cn } from "@/lib/utils";

type StepState = "done" | "current" | "failed" | "pending";

interface TimelineStep {
  label: string;
  detail?: string;
  time?: string | null;
  state: StepState;
  inferred?: boolean;
}

function eventTimeline(detail: EventDetailResponse): TimelineStep[] {
  const e = detail.event;
  const isProcessed = e.status === "processed";
  const isFailed = e.status === "failed";
  const isProcessing = e.status === "processing";

  const claimedAt =
    e.attempt_count > 0 && e.locked_until
      ? new Date(new Date(e.locked_until).getTime() - 30_000).toISOString()
      : null;

  const delivered = [...detail.deliveries]
    .filter((d) => d.status === "delivered")
    .sort((a, b) => a.attempted_at.localeCompare(b.attempted_at))
    .at(-1);
  const failedAttempts = detail.deliveries.filter(
    (d) => d.status === "failed" || d.status === "dead_letter",
  ).length;

  const usageStep: TimelineStep = detail.usage
    ? {
        label: "Usage updated",
        detail: `${detail.usage.duration_seconds}s accounted (${detail.usage.billable_units} unit(s), period ${detail.usage.period})`,
        time: detail.usage.updated_at,
        state: "done",
      }
    : {
        label: "Usage updated",
        detail: isProcessed
          ? "No usage record (call had no ended_at/duration)"
          : "Waiting for processing",
        state: isProcessed ? "pending" : "pending",
      };

  const deliveryStep: TimelineStep = delivered
    ? {
        label: "Customer webhook delivered",
        detail: `HTTP ${delivered.response_status ?? "—"} · attempt ${delivered.attempt_number}`,
        time: delivered.attempted_at,
        state: "done",
      }
    : failedAttempts > 0
      ? {
          label: "Customer webhook delivered",
          detail: `${failedAttempts} failed attempt(s) — see Deliveries`,
          state: "failed",
        }
      : {
          label: "Customer webhook delivered",
          detail: isProcessed
            ? "No delivery recorded for this event"
            : "Waiting for processing",
          state: "pending",
        };

  return [
    {
      label: "Webhook received",
      detail: `Provider event ${e.provider_event_id}`,
      time: e.created_at,
      state: "done",
    },
    {
      label: "Signature verified",
      detail: "HMAC verified at ingestion",
      time: e.signature_timestamp,
      state: "done",
    },
    {
      label: "Duplicate check",
      detail: "passed at ingestion (unique provider event)",
      state: "done",
      inferred: true,
    },
    {
      label: "Event stored",
      detail: `status = ${e.status}`,
      time: e.created_at,
      state: "done",
    },
    {
      label: "Worker claimed event",
      detail:
        e.attempt_count > 0
          ? `attempt #${e.attempt_count} (lease)`
          : "Not claimed yet",
      time: claimedAt,
      state:
        e.attempt_count > 0 ? "done" : isProcessing ? "current" : "pending",
      inferred: e.attempt_count > 0,
    },
    isFailed
      ? {
          label: "Call processing failed",
          detail: e.last_error ?? `failure #${e.failure_count}`,
          time: null,
          state: "failed" as StepState,
        }
      : {
          label: "Call processed",
          detail: detail.call
            ? `call ${detail.call.provider_call_id} · revision ${detail.call.revision} · outcome via status`
            : "Waiting for worker",
          time: e.processed_at,
          state: isProcessed
            ? ("done" as StepState)
            : isProcessing
              ? ("current" as StepState)
              : ("pending" as StepState),
        },
    usageStep,
    deliveryStep,
  ];
}

function StepIcon({ state }: { state: StepState }) {
  if (state === "done")
    return (
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-white">
        <Check className="size-4" />
      </span>
    );
  if (state === "failed")
    return (
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-destructive text-white">
        <X className="size-4" />
      </span>
    );
  if (state === "current")
    return (
      <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-sky-600 text-white">
        <Loader2 className="size-4 animate-spin" />
      </span>
    );
  return (
    <span className="flex size-8 shrink-0 items-center justify-center rounded-full border bg-muted text-muted-foreground">
      <span className="size-2 rounded-full bg-current" />
    </span>
  );
}

export function EventTimeline({ detail }: { detail: EventDetailResponse }) {
  const steps = eventTimeline(detail);
  return (
    <ol className="relative space-y-0">
      {steps.map((step, i) => (
        <li key={step.label} className="relative flex gap-3 pb-5 last:pb-0">
          {i < steps.length - 1 ? (
            <span
              className={cn(
                "absolute left-4 top-8 h-[calc(100%-2rem)] w-px",
                step.state === "done" ? "bg-emerald-300" : "bg-border",
              )}
            />
          ) : null}
          <StepIcon state={step.state} />
          <div className="min-w-0 pt-1">
            <p
              className={cn(
                "text-sm font-medium leading-tight",
                step.state === "pending" && "text-muted-foreground",
              )}
            >
              {step.label}
              {step.inferred ? (
                <span className="ml-2 text-xs font-normal text-muted-foreground">
                  (inferred)
                </span>
              ) : null}
            </p>
            {step.detail ? (
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {step.detail}
              </p>
            ) : null}
            {step.time ? (
              <p className="text-xs text-muted-foreground">
                {formatDateTime(step.time)}
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
