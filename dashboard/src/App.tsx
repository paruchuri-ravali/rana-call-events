import { useEffect, useState } from "react";
import {
  useIsFetching,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Activity,
  Building2,
  ChevronsUpDown,
  Gauge,
  KeyRound,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  PhoneCall,
  Plug,
  Plus,
  RefreshCw,
  Skull,
  Sparkles,
  Timer,
  Webhook,
  Zap,
} from "lucide-react";
import { Toaster, toast } from "sonner";
import { api, ApiError, fetchSystemHealth } from "@/lib/api";
import { useAuth } from "@/hooks/use-auth";
import { DEMO_WORKSPACES, demoWorkspaceFor } from "@/lib/demo-workspaces";
import { OverviewPage } from "@/pages/Overview";
import { EventsPage } from "@/pages/Events";
import { CallsPage } from "@/pages/Calls";
import { UsagePage } from "@/pages/Usage";
import { DemoPage } from "@/pages/Demo";
import { ProvidersPage } from "@/pages/Providers";
import { WorkspacePage } from "@/pages/Workspace";
import { DeliveriesPage } from "@/pages/Deliveries";
import { RetriesPage } from "@/pages/Retries";
import { DlqPage } from "@/pages/Dlq";
import { ApiInspector } from "@/components/api-inspector";
import { EventDrawer } from "@/components/event-drawer";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { refreshSoon } from "@/lib/refresh";
import { useLiveUpdates } from "@/lib/live-updates";

type ViewName =
  | "overview"
  | "demo"
  | "events"
  | "calls"
  | "deliveries"
  | "retries"
  | "dlq"
  | "usage"
  | "providers"
  | "workspace";

const NAV_GROUPS: {
  title: string;
  items: { key: ViewName; label: string; icon: typeof Activity }[];
}[] = [
  {
    title: "Workspace",
    items: [
      { key: "overview", label: "Overview", icon: LayoutDashboard },
      { key: "demo", label: "Live Demo", icon: Sparkles },
      { key: "events", label: "Events", icon: ListChecks },
      { key: "calls", label: "Calls", icon: PhoneCall },
    ],
  },
  {
    title: "Operations",
    items: [
      { key: "deliveries", label: "Deliveries", icon: Webhook },
      { key: "retries", label: "Retries", icon: Timer },
      { key: "dlq", label: "Dead Letter Queue", icon: Skull },
      { key: "usage", label: "Usage", icon: Gauge },
    ],
  },
  {
    title: "Configuration",
    items: [
      { key: "providers", label: "Providers & Webhooks", icon: Plug },
      { key: "workspace", label: "Workspace", icon: Building2 },
    ],
  },
];

const LABELS: Record<ViewName, string> = Object.fromEntries(
  NAV_GROUPS.flatMap((g) => g.items.map((i) => [i.key, i.label])),
) as Record<ViewName, string>;

function Logo({ dark = true }: { dark?: boolean }) {
  return (
    <div className="flex items-center gap-2.5">
      <span className="flex size-8 items-center justify-center rounded-lg bg-gradient-to-br from-blue-500 to-blue-700 shadow-lg shadow-blue-900/40">
        <Zap className="size-4 text-white" fill="currentColor" />
      </span>
      <div className="leading-tight">
        <p className={cn("text-sm font-semibold tracking-tight", dark ? "text-white" : "text-slate-900")}>
          RANA AI
        </p>
        <p className="text-[11px] text-slate-400">Call Events</p>
      </div>
    </div>
  );
}

/* ------------------------------ Lock screen ----------------------------- */

function LockScreen() {
  const { connect } = useAuth();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const qc = useQueryClient();

  const tryConnect = async (raw: string) => {
    const key = raw.trim();
    if (!key) {
      setError("Enter your workspace API key");
      return;
    }
    setChecking(true);
    setError(null);
    try {
      const base =
        (import.meta.env.VITE_API_BASE_URL as string | undefined)?.replace(/\/$/, "") || "/api";
      const res = await fetch(`${base}/v1/dashboard/stats`, {
        headers: { authorization: `Bearer ${key}` },
      });
      if (res.status === 401) return setError("Invalid API key — check the key and try again.");
      if (!res.ok) return setError(`Backend returned ${res.status}. Is the API running on :3000?`);
      connect(key);
      refreshSoon(qc);
    } catch {
      setError("Could not reach the backend. Start it with `npm run dev` (API on :3000).");
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="grid min-h-screen lg:grid-cols-[1.1fr_1fr]">
      <div className="relative hidden flex-col justify-between overflow-hidden bg-navy-950 p-12 text-white lg:flex">
        <div className="absolute -left-24 top-1/3 size-96 rounded-full bg-blue-600/20 blur-3xl" />
        <Logo />
        <div className="relative max-w-md">
          <h1 className="text-4xl font-semibold leading-tight tracking-tight">
            Reliable call-event processing, end to end.
          </h1>
          <p className="mt-4 text-slate-400">
            Signed provider webhooks, exactly-once processing, per-tenant usage,
            and retried, observable customer deliveries.
          </p>
          <ul className="mt-8 space-y-3 text-sm text-slate-300">
            {["Idempotent ingestion & duplicate protection", "Lease-fenced workers, retries & dead-letter queue", "Database-enforced tenant isolation"].map((t) => (
              <li key={t} className="flex items-center gap-2">
                <span className="size-1.5 rounded-full bg-blue-400" /> {t}
              </li>
            ))}
          </ul>
        </div>
        <p className="relative text-xs text-slate-500">RANA AI · Call Events Service</p>
      </div>
      <div className="flex items-center justify-center bg-[#f5f6f8] p-6">
        <div className="animate-page w-full max-w-sm">
          <div className="mb-8 lg:hidden"><Logo dark={false} /></div>
          <h2 className="text-2xl font-semibold tracking-tight text-slate-900">Sign in to your workspace</h2>
          <p className="mt-1 text-sm text-slate-500">
            Your API key is kept in this browser tab only and sent as a Bearer token.
          </p>
          <form
            className="mt-6 space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void tryConnect(value);
            }}
          >
            <Input
              type="password"
              autoComplete="off"
              placeholder="rk_live_… or rk_dev_…"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="h-11 bg-white"
            />
            {error ? <p className="text-sm text-red-600">{error}</p> : null}
            <Button type="submit" className="h-11 w-full bg-blue-600 hover:bg-blue-700" disabled={checking}>
              <KeyRound className="mr-2 size-4" />
              {checking ? "Checking…" : "Connect"}
            </Button>
          </form>
          {DEMO_WORKSPACES.length > 0 ? (
            <div className="mt-8 border-t pt-6">
              <p className="mb-3 text-xs font-medium uppercase tracking-wider text-slate-400">
                Demo workspaces
              </p>
              <div className="grid gap-2">
                {DEMO_WORKSPACES.map((w) => (
                  <button
                    key={w.label}
                    type="button"
                    onClick={() => void tryConnect(w.key)}
                    className="flex items-center gap-3 rounded-lg border bg-white px-3 py-2.5 text-left text-sm font-medium text-slate-800 shadow-sm transition hover:border-blue-300 hover:shadow"
                  >
                    <span className="flex size-7 items-center justify-center rounded-md bg-slate-900 text-xs font-bold text-white">
                      {w.label[0]}
                    </span>
                    {w.label}
                    <span className="ml-auto text-xs text-slate-400">one click</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* --------------------------------- Shell -------------------------------- */

function DashboardShell() {
  const { disconnect, connect, apiKey } = useAuth();
  const qc = useQueryClient();
  const [view, setView] = useState<ViewName>("overview");
  const [eventId, setEventId] = useState<string | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [switchOpen, setSwitchOpen] = useState(false);
  const [, tick] = useState(0);

  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  const stats = useQuery({ queryKey: ["stats"], queryFn: api.stats });
  const health = useQuery({ queryKey: ["health"], queryFn: fetchSystemHealth });
  const workspace = useQuery({ queryKey: ["workspace"], queryFn: api.workspace });
  const fetching = useIsFetching() > 0;
  const live = useLiveUpdates(apiKey, qc);

  const wsName =
    workspace.data?.workspace.name ?? demoWorkspaceFor(apiKey)?.label ?? "Workspace";
  const healthy = health.data?.apiUp && health.data?.databaseUp;
  const updatedAgo = stats.dataUpdatedAt
    ? Math.max(0, Math.round((Date.now() - stats.dataUpdatedAt) / 1000))
    : null;

  const sendTest = useMutation({
    mutationFn: () => api.sendTestEvent({ duration_seconds: 42 }),
    onSuccess: (data) => {
      toast.success("Sample event ingested", {
        description: "Signed server-side and sent through the real webhook pipeline.",
      });
      refreshSoon(qc);
      setEventId(data.event_id);
    },
    onError: (e) =>
      toast.error(
        e instanceof ApiError && e.status === 404
          ? "Demo endpoint is disabled (set DEMO_TEST_EVENT_ENABLED=true)"
          : e instanceof ApiError
            ? e.message
            : "Sending the sample event failed",
      ),
  });

  const go = (v: ViewName) => {
    setView(v);
    setNavOpen(false);
  };

  return (
    <div className="min-h-screen lg:flex">
      <Toaster position="top-right" richColors closeButton />

      {/* Sidebar */}
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-40 flex w-64 shrink-0 flex-col bg-navy-900 text-slate-300 transition-transform lg:sticky lg:top-0 lg:h-screen lg:translate-x-0",
          navOpen ? "translate-x-0" : "-translate-x-full",
        )}
      >
        <div className="px-5 py-5"><Logo /></div>
        <nav className="flex-1 space-y-6 overflow-y-auto px-3 pb-4">
          {NAV_GROUPS.map((group) => (
            <div key={group.title}>
              <p className="mb-1.5 px-3 text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
                {group.title}
              </p>
              <ul className="space-y-0.5">
                {group.items.map((item) => {
                  const active = view === item.key;
                  return (
                    <li key={item.key}>
                      <button
                        type="button"
                        onClick={() => go(item.key)}
                        className={cn(
                          "group relative flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors",
                          active
                            ? "bg-white/10 font-medium text-white"
                            : "text-slate-400 hover:bg-white/5 hover:text-slate-100",
                        )}
                      >
                        {active ? (
                          <span className="absolute -left-3 top-1.5 h-6 w-1 rounded-r bg-blue-500" />
                        ) : null}
                        <item.icon
                          className={cn(
                            "size-[18px] shrink-0",
                            active ? "text-blue-400" : "text-slate-500 group-hover:text-slate-300",
                          )}
                        />
                        {item.label}
                        {item.key === "dlq" && (stats.data?.stats.dlq ?? 0) > 0 ? (
                          <span className="ml-auto rounded-full bg-red-500/90 px-1.5 text-[11px] font-semibold text-white">
                            {stats.data!.stats.dlq}
                          </span>
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </nav>

        {/* Workspace switcher + profile */}
        <div className="relative border-t border-white/10 p-3">
          {switchOpen && DEMO_WORKSPACES.length > 0 ? (
            <div className="animate-fade absolute inset-x-3 bottom-[76px] rounded-lg border border-white/10 bg-navy-800 p-1.5 shadow-xl">
              <p className="px-2 py-1 text-[11px] uppercase tracking-wider text-slate-500">
                Switch workspace
              </p>
              {DEMO_WORKSPACES.map((w) => (
                <button
                  key={w.label}
                  type="button"
                  onClick={() => {
                    connect(w.key);
                    setSwitchOpen(false);
                    setView("overview");
                    setEventId(null);
                    refreshSoon(qc);
                    toast.success(`Switched to ${w.label}`);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-slate-300 hover:bg-white/10",
                    apiKey === w.key && "bg-white/10 text-white",
                  )}
                >
                  <span className="flex size-6 items-center justify-center rounded bg-blue-600 text-xs font-bold text-white">
                    {w.label[0]}
                  </span>
                  {w.label}
                  {apiKey === w.key ? <span className="ml-auto text-xs text-blue-400">current</span> : null}
                </button>
              ))}
            </div>
          ) : null}
          <button
            type="button"
            onClick={() => DEMO_WORKSPACES.length > 0 && setSwitchOpen((o) => !o)}
            className="flex w-full items-center gap-3 rounded-lg bg-white/5 px-3 py-2.5 text-left hover:bg-white/10"
          >
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-blue-600 text-sm font-bold text-white">
              {wsName[0]}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-white">{wsName}</span>
              <span className="block truncate text-[11px] text-slate-400">
                {workspace.data?.workspace.slug ?? "workspace"} · key ••••
                {(apiKey ?? "").slice(-4)}
              </span>
            </span>
            {DEMO_WORKSPACES.length > 0 ? <ChevronsUpDown className="size-4 text-slate-500" /> : null}
          </button>
          <button
            type="button"
            onClick={() => {
              disconnect();
              qc.clear();
            }}
            className="mt-1 flex w-full items-center gap-2 rounded-md px-3 py-2 text-sm text-slate-400 hover:bg-white/5 hover:text-white"
          >
            <LogOut className="size-4" /> Disconnect
          </button>
        </div>
      </aside>
      {navOpen ? (
        <div className="fixed inset-0 z-30 bg-slate-900/40 lg:hidden" onClick={() => setNavOpen(false)} />
      ) : null}

      {/* Main */}
      <div className="min-w-0 flex-1">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-slate-200/80 bg-white/85 px-4 backdrop-blur sm:px-8">
          <button
            type="button"
            className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 lg:hidden"
            onClick={() => setNavOpen(true)}
            aria-label="Open navigation"
          >
            <Menu className="size-5" />
          </button>
          <nav className="flex items-center gap-1.5 text-sm text-slate-500">
            <span>{wsName}</span>
            <span className="text-slate-300">/</span>
            <span className="font-medium text-slate-900">{LABELS[view]}</span>
          </nav>

          <div className="ml-auto flex items-center gap-3">
            <span
              className={cn(
                "hidden items-center gap-2 rounded-full border px-2.5 py-1 text-xs font-medium sm:flex",
                healthy
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                  : "border-red-200 bg-red-50 text-red-700",
              )}
            >
              <span className={cn("size-2 rounded-full", healthy ? "live-dot bg-emerald-500" : "bg-red-500")} />
              {healthy ? "All systems operational" : "API unreachable"}
            </span>
            <span
              className={cn(
                "hidden items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs md:flex",
                live ? "border-emerald-200 bg-emerald-50 text-emerald-700" : "border-slate-200 bg-slate-50 text-slate-500",
              )}
              title={live ? "Receiving live updates from the API" : "Live updates are disconnected. Use the refresh button."}
            >
              <span className={cn("size-1.5 rounded-full", live ? "live-dot bg-emerald-500" : "bg-slate-400")} />
              {live ? "Live" : "Offline"}
            </span>
            <span className="hidden text-xs tabular-nums text-slate-500 md:block">
              {updatedAgo === null ? "Loading…" : `Updated ${updatedAgo}s ago`}
            </span>
            <button
              type="button"
              onClick={() => void qc.invalidateQueries()}
              className="rounded-md border bg-white p-1.5 text-slate-600 shadow-sm hover:bg-slate-50"
              title="Refresh now"
            >
              <RefreshCw className={cn("size-4", fetching && "animate-spin")} />
            </button>
            <Button
              size="sm"
              className="bg-blue-600 hover:bg-blue-700"
              onClick={() => sendTest.mutate()}
              disabled={sendTest.isPending}
            >
              <Plus className="mr-1 size-4" />
              {sendTest.isPending ? "Sending…" : "Send sample event"}
            </Button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1600px] px-4 py-8 sm:px-8">
          <div key={view} className="animate-page space-y-6">
            {view === "overview" && (
              <OverviewPage
                workspaceName={wsName}
                onOpenEvent={setEventId}
                onNavigate={(v) => go(v as ViewName)}
              />
            )}
            {view === "demo" && <DemoPage onOpenEvent={setEventId} />}
            {view === "events" && <EventsPage onOpenEvent={setEventId} />}
            {view === "calls" && <CallsPage />}
            {view === "deliveries" && <DeliveriesPage onOpenEvent={setEventId} />}
            {view === "retries" && <RetriesPage onOpenEvent={setEventId} />}
            {view === "dlq" && <DlqPage onOpenEvent={setEventId} />}
            {view === "usage" && <UsagePage />}
            {view === "providers" && <ProvidersPage />}
            {view === "workspace" && <WorkspacePage />}
          </div>
        </main>
      </div>

      <ApiInspector />
      <EventDrawer
        eventId={eventId}
        workspaceName={wsName}
        onClose={() => setEventId(null)}
      />
    </div>
  );
}

export default function App() {
  const { apiKey } = useAuth();
  return apiKey ? <DashboardShell /> : <LockScreen />;
}
