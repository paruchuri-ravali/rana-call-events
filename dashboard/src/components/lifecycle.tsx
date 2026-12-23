import { AlertTriangle, Check, CheckCircle2, Loader2, Skull, Timer, X } from "lucide-react";
import type { EventDelivery, EventDetailResponse } from "@/lib/api";
import { classifyReason, explainDelivery } from "@/lib/failure";
import { cn, elapsed, formatDateTime } from "@/lib/utils";

type StageState = "done" | "current" | "failed" | "pending";

interface Stage {
  key: string;
  label: string;
  sub: string;
  time: string | null;
  state: StageState;
  derived?: boolean;
}

/** Lease length used by the backend when an event is claimed (see README). */
const LEASE_MS = 30_000;

export function buildStages(d: EventDetailResponse): Stage[] {
  const e = d.event;
  const claimed = e.attempt_count > 0;
  const claimedAt =
    claimed && e.locked_until
      ? new Date(new Date(e.locked_until).getTime() - LEASE_MS).toISOString()
      : null;
  const processed = e.status === "processed";
  const failed = e.status === "failed";
  const processing = e.status === "processing";

  return [
    {
      key: "received",
      label: "Received",
      sub: "Signature verified, stored once",
      time: e.created_at,
      state: "done",
    },
    {
      key: "claimed",
      label: "Claimed",
      sub: claimed ? `Attempt #${e.attempt_count} · lease` : "Waiting for a worker",
      time: claimedAt,
      derived: claimedAt !== null,
      state: claimed ? "done" : "current",
    },
    {
      key: "processing",
      label: "Processing",
      sub: failed
        ? "Processing failed"
        : processing
          ? "Worker is saving the call"
          : processed
            ? "Call + usage saved atomically"
            : "Not started",
      time: null,
      state: failed
        ? "failed"
        : processing
          ? "current"
          : processed
            ? "done"
            : "pending",
    },
    {
      key: "processed",
      label: "Processed",
      sub: processed ? "Complete" : failed ? "Not completed" : "Pending",
      time: e.processed_at,
      state: processed ? "done" : "pending",
    },
  ];
}

export function LifecycleStepper({ detail }: { detail: EventDetailResponse }) {
  const stages = buildStages(detail);
  return (
    <ol className="grid grid-cols-4 gap-2">
      {stages.map((s, i) => (
        <li key={s.key} className="relative">
          {i > 0 ? (
            <span
              className={cn(
                "absolute -left-1/2 top-[15px] h-0.5 w-full",
                stages[i - 1]!.state === "done" && s.state !== "pending"
                  ? "bg-emerald-400"
                  : stages[i - 1]!.state === "done" && s.state === "pending"
                    ? "bg-gradient-to-r from-emerald-400 to-slate-200"
                    : "bg-slate-200",
              )}
              aria-hidden
            />
          ) : null}
          <div className="relative flex flex-col items-center text-center">
            <span
              className={cn(
                "z-10 flex size-8 items-center justify-center rounded-full border-2 bg-white text-xs font-semibold transition-colors",
                s.state === "done" && "border-emerald-500 bg-emerald-500 text-white",
                s.state === "current" && "border-blue-500 text-blue-600",
                s.state === "failed" && "border-red-500 bg-red-500 text-white",
                s.state === "pending" && "border-slate-200 text-slate-400",
              )}
            >
              {s.state === "done" ? (
                <Check className="size-4" />
              ) : s.state === "failed" ? (
                <X className="size-4" />
              ) : s.state === "current" ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                i + 1
              )}
            </span>
            <p
              className={cn(
                "mt-2 text-sm font-medium",
                s.state === "pending" ? "text-slate-400" : "text-slate-900",
              )}
            >
              {s.label}
            </p>
            <p className="mt-0.5 text-[11px] leading-tight text-slate-500">
              {s.sub}
            </p>
            {s.time ? (
              <p className="mt-1 text-[11px] tabular-nums text-slate-400">
                {s.derived ? "≈ " : ""}
                {new Date(s.time).toLocaleTimeString()}
              </p>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function LifecycleFacts({ detail }: { detail: EventDetailResponse }) {
  const e = detail.event;
  const leaseLeft = e.locked_until
    ? Math.round((new Date(e.locked_until).getTime() - Date.now()) / 1000)
    : null;
  const lease =
    e.status === "processing" && leaseLeft !== null
      ? leaseLeft > 0
        ? `Held · expires in ${leaseLeft}s`
        : "Expired — eligible for reclaim"
      : e.status === "processed"
        ? "Released"
        : "Not held";
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
      {[
        ["Attempts", String(e.attempt_count)],
        ["Failures", String(e.failure_count)],
        ["Lease", lease],
        ["End-to-end", elapsed(e.created_at, e.processed_at)],
      ].map(([k, v]) => (
        <div key={k}>
          <dt className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
            {k}
          </dt>
          <dd className="mt-0.5 text-sm font-medium text-slate-800">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface HistoryItem {
  at: string;
  title: string;
  detail?: string;
  tone: "ok" | "bad" | "info";
  derived?: boolean;
}

/** Real timestamps only — every row is backed by a stored field. */
export function buildHistory(d: EventDetailResponse): HistoryItem[] {
  const e = d.event;
  const items: HistoryItem[] = [
    {
      at: e.created_at,
      title: "Webhook received and stored",
      detail: `Provider event ${e.provider_event_id}`,
      tone: "ok",
    },
  ];
  if (e.attempt_count > 0 && e.locked_until) {
    items.push({
      at: new Date(new Date(e.locked_until).getTime() - LEASE_MS).toISOString(),
      title: `Claimed by a worker (attempt ${e.attempt_count})`,
      detail: "Time derived from the 30s lease expiry",
      tone: "info",
      derived: true,
    });
  }
  if (e.status === "failed" || e.failure_count > 0) {
    items.push({
      at: e.next_retry_at ?? e.created_at,
      title: `${e.failure_count} processing failure${e.failure_count === 1 ? "" : "s"} recorded`,
      detail: e.last_error ?? undefined,
      tone: "bad",
      derived: !e.next_retry_at,
    });
  }
  if (e.processed_at) {
    items.push({
      at: e.processed_at,
      title: e.failure_count > 0 ? "Recovered and processed" : "Processed",
      detail: d.call
        ? `Call ${d.call.provider_call_id} · revision ${d.call.revision}`
        : undefined,
      tone: "ok",
    });
  }
  if (d.usage) {
    items.push({
      at: d.usage.updated_at,
      title: "Usage recorded",
      detail: `${d.usage.billable_units} billable unit(s) · period ${d.usage.period}`,
      tone: "ok",
    });
  }
  for (const del of d.deliveries) {
    items.push({
      at: del.attempted_at,
      title:
        del.status === "delivered"
          ? `Customer webhook delivered (HTTP ${del.response_status ?? "—"})`
          : `Customer webhook ${del.status === "dead_letter" ? "dead-lettered" : "failed"} (attempt ${del.attempt_number})`,
      detail: del.error ?? undefined,
      tone: del.status === "delivered" ? "ok" : "bad",
    });
  }
  return items.sort((a, b) => a.at.localeCompare(b.at));
}

export function HistoryList({ items }: { items: HistoryItem[] }) {
  return (
    <ol className="relative space-y-4 border-l border-slate-200 pl-5">
      {items.map((it, i) => (
        <li key={i} className="relative">
          <span
            className={cn(
              "absolute -left-[26px] top-1 flex size-3 items-center justify-center rounded-full ring-4 ring-white",
              it.tone === "ok" && "bg-emerald-500",
              it.tone === "bad" && "bg-red-500",
              it.tone === "info" && "bg-blue-500",
            )}
          />
          <p className="text-sm font-medium text-slate-800">{it.title}</p>
          {it.detail ? (
            <p
              className={cn(
                "mt-0.5 text-xs",
                it.tone === "bad" ? "text-red-600" : "text-slate-500",
              )}
            >
              {it.detail}
            </p>
          ) : null}
          <p className="mt-0.5 text-[11px] tabular-nums text-slate-400">
            {it.derived ? "≈ " : ""}
            {formatDateTime(it.at)}
          </p>
        </li>
      ))}
    </ol>
  );
}

export function ErrorCallout({ message, failures }: { message: string; failures: number }) {
  const cat = classifyReason(message);
  return (
    <div className="flex gap-3 rounded-lg border border-red-200 bg-red-50 p-4">
      <AlertTriangle className="mt-0.5 size-5 shrink-0 text-red-600" />
      <div>
        <p className="text-sm font-medium text-red-800">
          Why it failed: {cat.label} · {failures} failure{failures === 1 ? "" : "s"}
        </p>
        <p className="mt-0.5 text-xs text-red-700">{cat.hint}</p>
        <p className="mt-2 break-words rounded bg-white/70 px-2 py-1 font-mono text-xs text-red-800">{message}</p>
      </div>
    </div>
  );
}

/**
 * Processing and webhook delivery are separate pipelines. An event can be
 * processed successfully while its customer webhook is failing or dead-lettered.
 * This says so in one place instead of leaving it to the history list.
 */
export function DeliveryCallout({ deliveries }: { deliveries: EventDelivery[] }) {
  if (!deliveries.length) return null;
  // Newest attempt per endpoint is that delivery's current state.
  const latest = new Map<string, EventDelivery>();
  for (const d of deliveries) {
    const cur = latest.get(d.endpoint_id);
    if (!cur || d.attempt_number > cur.attempt_number) latest.set(d.endpoint_id, d);
  }
  return (
    <>
      {[...latest.values()].map((d) => {
        const failedBefore = deliveries.filter(
          (x) => x.endpoint_id === d.endpoint_id && x.status !== "delivered",
        ).length;
        const reason = explainDelivery(d);
        if (d.status === "dead_letter") {
          return (
            <div key={d.id} className="flex gap-3 rounded-lg border border-red-200 bg-red-50 p-4">
              <Skull className="mt-0.5 size-5 shrink-0 text-red-600" />
              <div>
                <p className="text-sm font-medium text-red-800">
                  Event processed successfully. Its customer webhook was dead-lettered after {d.attempt_number} attempts.
                </p>
                {reason ? <p className="mt-0.5 text-xs text-red-700">Last reason: {reason}</p> : null}
                <p className="mt-1 text-xs text-red-700">
                  The call and its usage are saved and are not affected. Fix the customer endpoint, then use Replay on the Deliveries page. This is not the Dead Letter Queue, which lists events that failed processing.
                </p>
              </div>
            </div>
          );
        }
        if (d.status === "failed") {
          return (
            <div key={d.id} className="flex gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4">
              <Timer className="mt-0.5 size-5 shrink-0 text-amber-600" />
              <div>
                <p className="text-sm font-medium text-amber-800">
                  Event processed successfully. Its customer webhook failed on attempt {d.attempt_number} and will be retried.
                </p>
                {reason ? <p className="mt-0.5 text-xs text-amber-700">Reason: {reason}</p> : null}
              </div>
            </div>
          );
        }
        if (d.status === "delivered" && failedBefore > 0) {
          return (
            <div key={d.id} className="flex gap-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4">
              <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600" />
              <p className="text-sm font-medium text-emerald-800">
                Customer webhook delivered on attempt {d.attempt_number} after {failedBefore} failed attempt{failedBefore === 1 ? "" : "s"}.
              </p>
            </div>
          );
        }
        return null;
      })}
    </>
  );
}
