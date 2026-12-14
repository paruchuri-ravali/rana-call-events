import { Hono } from "hono";
import type { Logger } from "pino";
import type { Config } from "../config.js";
import { AppError, Errors, toLogError } from "../lib/errors.js";
import type { WebhookService } from "../webhooks/service.js";
import { requestContext } from "./middleware/request-context.js";
import { healthRoutes } from "./routes/health.js";
import { providerWebhookRoutes } from "./routes/provider-webhooks.js";
import type { AppEnv } from "./types.js";

export interface WebhookHttpDependencies {
  service: WebhookService;
  maxBodyBytes: number;
}

export interface AppDependencies {
  config: Config;
  logger: Logger;
  checkDatabase: () => Promise<void>;
  /**
   * Optional so Phase 0 unit tests can build an app without a webhook service.
   * `server.ts` always supplies it.
   */
  webhooks?: WebhookHttpDependencies;
}

/**
 * Build the HTTP application.
 *
 * Dependencies are injected (config, logger, database check) instead of
 * imported as singletons: tests can construct an app without a real database
 * or a real log destination, and later phases can pass repositories in.
 */
export function createApp(deps: AppDependencies): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.use("*", requestContext(deps.logger));

  /**
   * Uniform error envelope. Internal errors are logged in full but the client
   * only receives a generic message plus the request id.
   */
  app.onError((error, c) => {
    const requestId = c.get("requestId") ?? "unknown";
    const logger = c.get("logger") ?? deps.logger;
    const appError = error instanceof AppError ? error : Errors.internal(error);

    if (appError.status >= 500) {
      logger.error(
        { err: toLogError(error), code: appError.code, status: appError.status },
        "request_failed",
      );
    } else {
      logger.warn(
        {
          code: appError.code,
          status: appError.status,
          method: c.req.method,
          path: c.req.path,
        },
        "request_rejected",
      );
    }

    return c.json(
      {
        error: {
          code: appError.code,
          message: appError.expose ? appError.message : "An unexpected error occurred",
          retryable: appError.retryable,
          request_id: requestId,
        },
      },
      appError.status,
    );
  });

  app.notFound((c) =>
    c.json(
      {
        error: {
          code: "not_found",
          message: "Route not found",
          retryable: false,
          request_id: c.get("requestId") ?? "unknown",
        },
      },
      404,
    ),
  );

  app.route("/", healthRoutes(deps));

  if (deps.webhooks) {
    app.route("/", providerWebhookRoutes(deps.webhooks));
  }

  return app;
}
