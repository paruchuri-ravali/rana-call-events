import { useState } from "react";
import { ChevronDown, Radio, Trash2, X } from "lucide-react";
import { clearApiLog, useApiLog, type ApiLogEntry } from "@/lib/api-log";
import { JsonViewer } from "@/components/kit";
import { cn } from "@/lib/utils";

const METHOD_STYLE: Record<string, string> = {
  GET: "bg-sky-100 text-sky-700",
  POST: "bg-emerald-100 text-emerald-700",
  PATCH: "bg-amber-100 text-amber-700",
  PUT: "bg-amber-100 text-amber-700",
  DELETE: "bg-red-100 text-red-700",
};

function statusStyle(status: number) {
  if (status === 0) return "bg-red-100 text-red-700";
  if (status < 300) return "bg-emerald-100 text-emerald-700";
  if (status < 500) return "bg-amber-100 text-amber-700";
  return "bg-red-100 text-red-700";
}

function Row({ e, open, onToggle }: { e: ApiLogEntry; open: boolean; onToggle: () => void }) {
  return (
    <li className="border-b border-slate-100">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-slate-50"
      >
        <span className={cn("rounded px-1.5 py-0.5 font-mono text-[10px] font-bold", METHOD_STYLE[e.method] ?? "bg-slate-100 text-slate-700")}>
          {e.method}
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-slate-800" title={e.path}>
          {e.path}
        </span>
        <span className={cn("rounded px-1.5 py-0.5 font-mono text-[10px] font-bold", statusStyle(e.status))}>
          {e.status || "ERR"}
        </span>
        <span className="w-12 text-right font-mono text-[10px] tabular-nums text-slate-400">{e.ms}ms</span>
        <ChevronDown className={cn("size-3.5 text-slate-400 transition-transform", !open && "-rotate-90")} />
      </button>
      {open ? (
        <div className="space-y-2 bg-slate-50 px-3 pb-3">
          <p className="text-[10px] text-slate-400">
            {new Date(e.at).toLocaleTimeString()} · Authorization: Bearer ••••••• (never shown)
          </p>
          {e.requestBody !== undefined ? (
            <div>
              <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Request body</p>
              <JsonViewer data={e.requestBody} maxHeight="9rem" />
            </div>
          ) : null}
          <div>
            <p className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">Response</p>
            <JsonViewer data={e.response} maxHeight="16rem" defaultOpen />
          </div>
        </div>
      ) : null}
    </li>
  );
}

/** Slim docked panel that shows the real API requests this page makes. */
export function ApiInspector() {
  const [open, setOpen] = useState(false);
  const [showReads, setShowReads] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const all = useApiLog();
  const actions = all.filter((e) => !e.background).length;
  const rows = showReads ? all : all.filter((e) => !e.background);

  return (
    <>
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-5 right-5 z-30 flex items-center gap-2 rounded-full bg-navy-900 px-4 py-2.5 text-sm font-medium text-white shadow-lg ring-1 ring-white/10 transition hover:bg-navy-800"
        >
          <Radio className="size-4 text-emerald-400" />
          API calls
          {actions > 0 ? (
            <span className="rounded-full bg-blue-500 px-1.5 text-[11px] font-semibold">{actions}</span>
          ) : null}
        </button>
      ) : (
        <aside className="animate-drawer fixed bottom-0 right-0 top-14 z-30 flex w-[380px] max-w-full flex-col border-l border-slate-200 bg-white shadow-2xl">
          <header className="flex items-center gap-2 border-b border-slate-100 px-4 py-3">
            <Radio className="size-4 text-emerald-500" />
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-slate-900">Live API calls</h2>
              <p className="text-[11px] text-slate-500">Real requests this dashboard sends to the backend</p>
            </div>
            <button type="button" title="Clear" onClick={() => { clearApiLog(); setExpanded(null); }} className="rounded p-1.5 text-slate-500 hover:bg-slate-100">
              <Trash2 className="size-4" />
            </button>
            <button type="button" title="Close" onClick={() => setOpen(false)} className="rounded p-1.5 text-slate-500 hover:bg-slate-100">
              <X className="size-4" />
            </button>
          </header>
          <label className="flex items-center gap-2 border-b border-slate-100 px-4 py-2 text-xs text-slate-600">
            <input type="checkbox" checked={showReads} onChange={(e) => setShowReads(e.target.checked)} />
            Include background refreshes (GET polling)
          </label>
          <ul className="flex-1 overflow-y-auto">
            {rows.length === 0 ? (
              <li className="p-6 text-center text-sm text-slate-400">
                {showReads ? "No requests yet." : "Click an action (e.g. Send sample event) to see its API call here."}
              </li>
            ) : (
              rows.map((e) => (
                <Row key={e.id} e={e} open={expanded === e.id} onToggle={() => setExpanded(expanded === e.id ? null : e.id)} />
              ))
            )}
          </ul>
          <footer className="border-t border-slate-100 px-4 py-2 text-[11px] text-slate-400">
            Same data as the browser DevTools Network tab. Showing {rows.length} of {all.length}.
          </footer>
        </aside>
      )}
    </>
  );
}
