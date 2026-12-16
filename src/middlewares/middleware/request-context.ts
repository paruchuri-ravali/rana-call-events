import { randomUUID } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { Logger } from "../../helpers/logger.js";
import type { AppEnv } from "../../types.ts";

/**
 * Give every request an id, a child logger, and a completion log line.
 *
 * The request id is echoed in the `x-request-id` response header and in every
 * log line, so a customer can report one id and we can reconstruct the whole
 * request without searching by phone number.
 */

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

export function requestContext(baseLogger: Logger): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const incoming = c.req.header("x-request-id");
    const requestId =
      incoming && REQUEST_ID_PATTERN.test(incoming) ? incoming : randomUUID();

    c.set("requestId", requestId);
    c.set("logger", baseLogger.child({ requestId }));
    c.header("x-request-id", requestId);

    const startedAt = performance.now();
    await next();

    c.get("logger").info(
      {
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        durationMs: Math.round(performance.now() - startedAt),
      },
      "request_completed",
    );
  };
}
