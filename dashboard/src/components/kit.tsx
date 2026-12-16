import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, Copy, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { classifyReason } from "@/lib/failure";

/* ----------------------------- Page header ----------------------------- */

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {title}
        </h1>
        {description ? (
          <p className="mt-1 max-w-3xl text-sm text-slate-500">{description}</p>
        ) : null}
      </div>
      {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
    </div>
  );
}

/* ----------------------------- Metric card ----------------------------- */

type Tone = "blue" | "green" | "amber" | "red" | "slate" | "violet";

const TONES: Record<Tone, { icon: string; value: string }> = {
  blue: { icon: "bg-blue-50 text-blue-600", value: "text-slate-900" },
  green: { icon: "bg-emerald-50 text-emerald-600", value: "text-slate-900" },
  amber: { icon: "bg-amber-50 text-amber-600", value: "text-slate-900" },
  red: { icon: "bg-red-50 text-red-600", value: "text-slate-900" },
  slate: { icon: "bg-slate-100 text-slate-600", value: "text-slate-900" },
  violet: { icon: "bg-violet-50 text-violet-600", value: "text-slate-900" },
};

export function MetricCard({
  label,
  value,
  hint,
  icon: Icon,
  tone = "slate",
  progress,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  icon: LucideIcon;
  tone?: Tone;
  /** 0-100, renders a thin progress bar */
  progress?: number;
}) {
  const t = TONES[tone];
  return (
    <div className="group rounded-xl border border-slate-200/80 bg-white p-4 shadow-[0_1px_2px_rgba(16,24,40,0.04)] transition-shadow hover:shadow-md">
      <div className="flex items-center justify-between">
        <p className="text-[13px] font-medium text-slate-500">{label}</p>
        <span
          className={cn(
            "flex size-8 items-center justify-center rounded-lg",
            t.icon,
          )}
        >
          <Icon className="size-4" />
        </span>
      </div>
      <p
        className={cn(
          "mt-2 text-[28px] font-semibold leading-none tracking-tight tabular-nums",
          t.value,
        )}
      >
        {value}
      </p>
      {progress !== undefined ? (
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-slate-100">
          <div
            className="h-full rounded-full bg-emerald-500 transition-all duration-500"
            style={{ width: `${Math.max(0, Math.min(100, progress))}%` }}
          />
        </div>
      ) : null}
      {hint ? <p className="mt-2 text-xs text-slate-500">{hint}</p> : null}
    </div>
  );
}

/* ------------------------------ Section card ----------------------------- */

export function Panel({
  title,
  description,
  actions,
  children,
  className,
  flush,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  flush?: boolean;
}) {
  return (
    <section
      className={cn(
        "rounded-xl border border-slate-200/80 bg-white shadow-[0_1px_2px_rgba(16,24,40,0.04)]",
        className,
      )}
    >
      {title ? (
        <header className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div>
            <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
            {description ? (
              <p className="mt-0.5 text-xs text-slate-500">{description}</p>
            ) : null}
          </div>
          {actions}
        </header>
      ) : null}
      <div className={flush ? "" : "p-5"}>{children}</div>
    </section>
  );
}

/* ------------------------------- Status dot ------------------------------ */

const DOT: Record<string, { dot: string; text: string; bg: string; label: string }> = {
  processed: { dot: "bg-emerald-500", text: "text-emerald-700", bg: "bg-emerald-50 ring-emerald-600/15", label: "Processed" },
  delivered: { dot: "bg-emerald-500", text: "text-emerald-700", bg: "bg-emerald-50 ring-emerald-600/15", label: "Delivered" },
  processing: { dot: "bg-blue-500 animate-pulse", text: "text-blue-700", bg: "bg-blue-50 ring-blue-600/15", label: "Processing" },
  received: { dot: "bg-slate-400", text: "text-slate-600", bg: "bg-slate-100 ring-slate-500/15", label: "Received" },
  failed: { dot: "bg-red-500", text: "text-red-700", bg: "bg-red-50 ring-red-600/15", label: "Failed" },
  dead_letter: { dot: "bg-red-600", text: "text-red-800", bg: "bg-red-50 ring-red-700/20", label: "Dead letter" },
  retrying: { dot: "bg-amber-500", text: "text-amber-700", bg: "bg-amber-50 ring-amber-600/15", label: "Retrying" },
  completed: { dot: "bg-emerald-500", text: "text-emerald-700", bg: "bg-emerald-50 ring-emerald-600/15", label: "Completed" },
};

export function StatusPill({ status, label }: { status: string; label?: string }) {
  const d = DOT[status] ?? {
    dot: "bg-slate-400",
    text: "text-slate-600",
    bg: "bg-slate-100 ring-slate-500/15",
    label: status,
  };
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset",
        d.bg,
        d.text,
      )}
    >
      <span className={cn("size-1.5 rounded-full", d.dot)} />
      {label ?? d.label}
    </span>
  );
}

export function ProviderTag({ name }: { name: string | null | undefined }) {
  if (!name) return <span className="text-slate-400">—</span>;
  return (
    <span className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-1.5 py-0.5 text-xs font-medium capitalize text-slate-700">
      <span className="flex size-4 items-center justify-center rounded bg-slate-900 text-[9px] font-bold uppercase text-white">
        {name.slice(0, 1)}
      </span>
      {name}
    </span>
  );
}

/* --------------------------- Copy-to-clipboard -------------------------- */

export function CopyText({
  text,
  display,
  className,
}: {
  text: string;
  display?: string;
  className?: string;
}) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      title="Copy"
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1200);
      }}
      className={cn(
        "group/copy inline-flex max-w-full items-center gap-1.5 font-mono text-xs text-slate-700 hover:text-slate-900",
        className,
      )}
    >
      <span className="truncate">{display ?? text}</span>
      {done ? (
        <Check className="size-3 shrink-0 text-emerald-600" />
      ) : (
        <Copy className="size-3 shrink-0 opacity-0 transition-opacity group-hover/copy:opacity-60" />
      )}
    </button>
  );
}

/* ------------------------------ JSON viewer ------------------------------ */

function highlight(json: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(json))) {
    if (m.index > last) parts.push(json.slice(last, m.index));
    if (m[1] && m[2]) {
      parts.push(
        <span key={i++} className="text-sky-300">
          {m[1]}
        </span>,
        m[2],
      );
    } else if (m[1]) {
      parts.push(
        <span key={i++} className="text-emerald-300">
          {m[1]}
        </span>,
      );
    } else if (m[3]) {
      parts.push(
        <span key={i++} className="text-violet-300">
          {m[3]}
        </span>,
      );
    } else {
      parts.push(
        <span key={i++} className="text-amber-300">
          {m[4]}
        </span>,
      );
    }
    last = re.lastIndex;
  }
  if (last < json.length) parts.push(json.slice(last));
  return parts;
}

export function JsonViewer({
  data,
  defaultOpen = true,
  maxHeight = "20rem",
}: {
  data: unknown;
  defaultOpen?: boolean;
  maxHeight?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState(false);
  const text = JSON.stringify(data, null, 2);
  return (
    <div className="overflow-hidden rounded-lg border border-slate-800 bg-slate-950">
      <div className="flex items-center justify-between border-b border-slate-800 px-3 py-1.5">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
        >
          <ChevronDown
            className={cn("size-3.5 transition-transform", !open && "-rotate-90")}
          />
          {open ? "Collapse" : "Expand"} · {text.split("\n").length} lines
        </button>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
          className="flex items-center gap-1 text-xs text-slate-400 hover:text-slate-200"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {open ? (
        <pre
          className="overflow-auto p-4 font-mono text-xs leading-relaxed text-slate-200"
          style={{ maxHeight }}
        >
          {highlight(text)}
        </pre>
      ) : null}
    </div>
  );
}

/* --------------------------------- Drawer -------------------------------- */

export function Drawer({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal>
      <div
        className="animate-fade absolute inset-0 bg-slate-900/30 backdrop-blur-[1px]"
        onClick={onClose}
      />
      <aside className="animate-drawer relative flex h-full w-full max-w-[720px] flex-col bg-[#f8f9fb] shadow-2xl">
        <header className="flex items-start justify-between gap-4 border-b bg-white px-6 py-4">
          <div className="min-w-0">
            <div className="text-base font-semibold text-slate-900">{title}</div>
            {subtitle ? (
              <div className="mt-1 text-xs text-slate-500">{subtitle}</div>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-900"
            aria-label="Close"
          >
            <X className="size-5" />
          </button>
        </header>
        <div className="flex-1 space-y-5 overflow-y-auto p-6">{children}</div>
        {footer ? (
          <footer className="flex flex-wrap gap-2 border-t bg-white px-6 py-3">
            {footer}
          </footer>
        ) : null}
      </aside>
    </div>
  );
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
        {label}
      </dt>
      <dd className="mt-0.5 break-words text-sm text-slate-800">{children ?? "—"}</dd>
    </div>
  );
}

/** Category chip + raw message. Renders nothing useful when there is no error. */
export function FailureReason({
  message,
  compact = false,
}: {
  message: string | null | undefined;
  compact?: boolean;
}) {
  if (!message) return <span className="text-slate-300">—</span>;
  const cat = classifyReason(message);
  return (
    <div className="min-w-0" title={`${cat.hint}\n${message}`}>
      <span
        className={cn(
          "inline-block rounded px-1.5 py-0.5 text-[11px] font-semibold",
          cat.tone === "red" && "bg-red-50 text-red-700",
          cat.tone === "amber" && "bg-amber-50 text-amber-700",
          cat.tone === "slate" && "bg-slate-100 text-slate-600",
        )}
      >
        {cat.label}
      </span>
      {!compact ? (
        <p className="mt-0.5 max-w-[22rem] truncate text-xs text-slate-500">{message}</p>
      ) : null}
    </div>
  );
}
