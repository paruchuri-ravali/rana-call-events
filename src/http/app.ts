import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Logger } from "../helpers/logger.js";
import type { Config } from "../config.js";
import { AppError, Errors, toLogError } from "../helpers/errors.js";
import type { WebhookService } from "../handlers/webhook-handler.js";
import { requestContext } from "../middlewares/middleware/request-context.js";
import { createApiKeyAuth } from "../middlewares/middleware/api-key-auth.js";
import { healthRoutes } from "./routes/health.js";
import { providerWebhookRoutes } from "./routes/provider-webhooks.js";
import { callProcessingRoutes } from "./routes/call-processing.js";
import { retryRoutes } from "./routes/retry.js";
import { customerWebhookRoutes } from "./routes/customer-webhooks.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { createDemoTestEventService } from "../services/demo-test-event.service.js";
import { decodeEncryptionKey } from "../helpers/crypto.js";
import type { AppEnv } from "../types.ts";
import { streamSSE } from "hono/streaming";
import { publishChange, subscribeChanges } from "../services/change-bus.js";

export interface WebhookHttpDependencies {
  service: WebhookService;
  maxBodyBytes: number;
}

export interface AppDependencies {
  config: Config;
  logger: Logger;
  checkDatabase: () => Promise<void>;
  sql: any;
  repository: any;
  /** When supplied, successful processing dispatches customer webhooks. */
  customerWebhooks?: any;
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

  app.use(
    "*",
    cors({
      origin: deps.config.DASHBOARD_ORIGIN,
      allowMethods: ["GET", "POST", "PATCH", "OPTIONS"],
      allowHeaders: [
        "Authorization",
        "Content-Type",
        "X-Api-Key",
        "X-Provider-Signature",
        "X-Request-Id",
      ],
    }),
  );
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
        {
          err: toLogError(error),
          code: appError.code,
          status: appError.status,
        },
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
          message: appError.expose
            ? appError.message
            : "An unexpected error occurred",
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

  // Any successful authenticated write (dashboard, Postman, scripts) tells the
  // workspace's open dashboards to reload. Registered before the routes so it
  // wraps them and can read the workspace id the auth middleware sets.
  app.use("/v1/*", async (c, next) => {
    await next();
    if (c.req.method === "GET" || c.req.method === "OPTIONS") return;
    const workspaceId = c.get("workspaceId");
    if (workspaceId && c.res.status < 400) publishChange(workspaceId, "api_write");
  });

  const apiKeyAuth = deps.sql
    ? createApiKeyAuth({ sql: deps.sql, pepper: deps.config.API_KEY_PEPPER })
    : undefined;

  if (deps.sql) {
    // Server-sent events: a long-lived response that sends a tiny "change"
    // message whenever something in this workspace changes. Authenticated like
    // every other route, but not scoped, so it holds no database connection.
    const streamAuth = createApiKeyAuth({
      sql: deps.sql,
      pepper: deps.config.API_KEY_PEPPER,
      scope: false,
    });
    app.use("/v1/stream", streamAuth);
    app.get("/v1/stream", (c) => {
      const workspaceId = c.get("workspaceId");
      if (!workspaceId) return c.body(null, 401);
      c.header("Cache-Control", "no-cache, no-transform");
      c.header("X-Accel-Buffering", "no");
      return streamSSE(c, async (stream) => {
        await stream.writeSSE({ event: "ready", data: "{}" });
        const unsubscribe = subscribeChanges(workspaceId, (signal) => {
          void stream.writeSSE({ event: "change", data: JSON.stringify(signal) }).catch(() => {});
        });
        stream.onAbort(unsubscribe);
        while (!stream.aborted) {
          await stream.sleep(20_000);
          if (stream.aborted) break;
          await stream.writeSSE({ event: "ping", data: "{}" });
        }
        unsubscribe();
      });
    });
  }

  app.route(
    "/",
    callProcessingRoutes(
      deps.sql,
      deps.repository,
      apiKeyAuth,
      deps.customerWebhooks,
    ),
  );
  app.route("/", retryRoutes(deps.repository, apiKeyAuth));
  app.route("/", customerWebhookRoutes(deps.customerWebhooks, apiKeyAuth));

  const demoService = deps.webhooks?.service
    ? createDemoTestEventService({
        repository: deps.repository,
        webhookService: deps.webhooks.service,
        encryptionKey: decodeEncryptionKey(deps.config.SECRET_ENCRYPTION_KEY),
      })
    : undefined;

  app.route(
    "/",
    dashboardRoutes(
      deps.repository,
      {
        dlqThreshold: deps.config.RETRY_MAX_ATTEMPTS,
        demoEnabled: deps.config.DEMO_TEST_EVENT_ENABLED,
        demoService,
      },
      apiKeyAuth,
    ),
  );

  return app;
}
