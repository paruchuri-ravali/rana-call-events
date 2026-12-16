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

  // Built-in receiver so the demo's customer webhooks have somewhere to land.
  // Only mounted in demo mode; unauthenticated by design (it stores nothing).
  if (options.demoEnabled) {
    app.post("/demo/receiver/:name", async (c) => {
      await c.req.arrayBuffer().catch(() => undefined);
      return c.json({ received: true }, 200);
    });
  }

  return app;
}
