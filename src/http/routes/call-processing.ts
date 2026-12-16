import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";

import type { AppEnv } from "../../types.js";
import { CallProcessingHandler } from "../../handlers/call-processing-handler.js";

/**
 * Call processing routes: claim, reclaim, process.
 *
 * Thin route layer: endpoint definitions and middleware registration only.
 * All routes require a valid API key; the workspace is resolved from the
 * key by the auth middleware, never from the request body.
 */
export function callProcessingRoutes(
  sql: any,
  repository: any,
  apiKeyAuth?: MiddlewareHandler<AppEnv>,
  customerWebhooks?: any,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const handler = new CallProcessingHandler(sql, repository, customerWebhooks);

  if (apiKeyAuth) {
    app.use("/v1/events/*", apiKeyAuth);
  }

  app.post("/v1/events/claim", handler.claim);
  app.post("/v1/events/:eventId/reclaim", handler.reclaim);
  app.post("/v1/events/:eventId/process", handler.process);

  return app;
}
