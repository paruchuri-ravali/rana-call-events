import { Hono } from "hono";
import type { Config } from "../../config.js";
import { toLogError } from "../../helpers/errors.js";
import { withTimeout } from "../../helpers/timeout.js";
import type { AppEnv } from "../../types.ts";

export interface HealthDependencies {
  config: Config;
  /** Injected so unit tests can simulate a healthy or broken database. */
  checkDatabase: () => Promise<void>;
}

export function healthRoutes(deps: HealthDependencies): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  /**
   * Liveness: "is the process running?" Never touches the database, so an
   * orchestrator does not kill a healthy pod during a database blip.
   */
  app.get("/health", (c) =>
    c.json({
      status: "ok",
      service: deps.config.SERVICE_NAME,
      version: deps.config.SERVICE_VERSION,
      uptime_seconds: Math.round(process.uptime()),
    }),
  );

  /**
   * Readiness: "can this process serve traffic?" A failing database means no,
   * because every write path needs it.
   */
  app.get("/ready", async (c) => {
    const startedAt = performance.now();

    try {
      await withTimeout(
        deps.checkDatabase(),
        deps.config.READINESS_TIMEOUT_MS,
        "database readiness check timed out",
      );

      return c.json({
        status: "ready",
        checks: { database: "up" },
        duration_ms: Math.round(performance.now() - startedAt),
      });
    } catch (error) {
      // Log the cause, but never return it: driver errors can include
      // connection details. The response only says which check failed.
      c.get("logger").warn(
        { err: toLogError(error) },
        "readiness_check_failed",
      );

      return c.json(
        {
          status: "not_ready",
          checks: { database: "down" },
          duration_ms: Math.round(performance.now() - startedAt),
        },
        503,
      );
    }
  });

  return app;
}
