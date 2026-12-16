import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";

import type { AppEnv } from "../../types.js";
import { RetryHandler } from "../../handlers/retry-handler.js";

/**
 * Retry/DLQ/replay routes: fail, retry, dlq, replay.
 *
 * Thin route layer: endpoint definitions and middleware registration only.
 * All routes require a valid API key scoped to a single workspace.
 */
export function retryRoutes(
  repository: any,
  apiKeyAuth?: MiddlewareHandler<AppEnv>,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const handler = new RetryHandler(repository);

  if (apiKeyAuth) {
    app.use("/v1/events/*", apiKeyAuth);
    app.use("/v1/dlq", apiKeyAuth);
    app.use("/v1/dlq/*", apiKeyAuth);
  }

  app.post("/v1/events/:eventId/fail", handler.fail);
  app.post("/v1/events/:eventId/retry", handler.retry);
  app.get("/v1/dlq", handler.dlq);
  app.post("/v1/dlq/:eventId/replay", handler.replay);

  return app;
}
