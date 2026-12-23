import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";

import type { AppEnv } from "../../types.js";
import { DashboardHandler } from "../../handlers/dashboard-handler.js";

/**
 * Dashboard read APIs + demo test event.
 *
 * Thin route layer; all routes require an API key scoped to one workspace.
 */
export function dashboardRoutes(
  repository: any,
  options: {
    dlqThreshold: number;
    demoEnabled: boolean;
    demoService?: any;
  },
  apiKeyAuth?: MiddlewareHandler<AppEnv>,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const handler = new DashboardHandler(repository, options);

  if (apiKeyAuth) {
    app.use("/v1/dashboard/*", apiKeyAuth);
    app.use("/v1/events", apiKeyAuth);
    app.use("/v1/events/*", apiKeyAuth);
    app.use("/v1/demo/*", apiKeyAuth);
    app.use("/v1/calls", apiKeyAuth);
    app.use("/v1/usage", apiKeyAuth);
    app.use("/v1/workspace", apiKeyAuth);
    app.use("/v1/provider-accounts", apiKeyAuth);
  }

  app.get("/v1/dashboard/stats", handler.stats);
  app.get("/v1/events", handler.listEvents);
  app.get("/v1/events/:eventId", handler.eventDetail);
  app.get("/v1/calls", handler.listCalls);
  app.get("/v1/usage", handler.usage);
  app.get("/v1/workspace", handler.workspace);
  app.get("/v1/provider-accounts", handler.providerAccounts);
  app.post("/v1/demo/test-event", handler.sendTestEvent);
  app.post("/v1/demo/scenario", handler.sendScenario);
  app.post("/v1/demo/duplicate", handler.sendDuplicate);
  app.post("/v1/demo/examples", handler.sendExamples);

  // Built-in receiver so the demo's customer webhooks have somewhere to land.
  // Only mounted in demo mode; unauthenticated by design (it stores nothing).
  if (options.demoEnabled) {
    // Calls whose id carries a marker fail on purpose so the dashboard can show
    // retried and dead-lettered deliveries: "_flaky" fails the first 2 attempts,
    // "_dead" fails the first 5 (the default retry limit), so a later replay
    // succeeds. Every other call is accepted. Each failing attempt uses a
    // different status so the reasons are not all the same. Counters live in
    // memory only.
    const FAILURES: Record<string, number[]> = {
      _flaky: [429, 503],
      _dead: [429, 500, 502, 503, 504],
    };
    const attempts = new Map<string, number>();
    app.post("/demo/receiver/:name", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        data?: { provider_call_id?: unknown };
      } | null;
      const callId = String(body?.data?.provider_call_id ?? "");
      const marker = Object.keys(FAILURES).find((m) => callId.includes(m));
      if (marker) {
        const statuses = FAILURES[marker]!;
        const attempt = (attempts.get(callId) ?? 0) + 1;
        attempts.set(callId, attempt);
        if (attempt <= statuses.length) {
          return c.json({ error: "simulated outage", attempt }, statuses[attempt - 1] as 429 | 500 | 502 | 503 | 504);
        }
      }
      return c.json({ received: true }, 200);
    });
  }

  return app;
}
