import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";

import type { AppEnv } from "../../types.js";
import { CustomerWebhookEndpointHandler } from "../../handlers/customer-webhook-endpoint-handler.js";

/**
 * Customer webhook routes: endpoint management + delivery retry/replay.
 *
 * Thin route layer; all routes require an API key scoped to one workspace.
 * Responses never contain signing secrets.
 */
export function customerWebhookRoutes(
  customerWebhooks: any,
  apiKeyAuth?: MiddlewareHandler<AppEnv>,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const handler = new CustomerWebhookEndpointHandler(customerWebhooks);

  if (apiKeyAuth) {
    app.use("/v1/customer-webhooks/*", apiKeyAuth);
  }

  app.post("/v1/customer-webhooks/endpoints", handler.create);
  app.get("/v1/customer-webhooks/endpoints", handler.list);
  app.patch("/v1/customer-webhooks/endpoints/:endpointId", handler.update);
  app.post(
    "/v1/customer-webhooks/endpoints/:endpointId/disable",
    handler.disable,
  );
  app.get("/v1/customer-webhooks/deliveries", handler.listDeliveries);
  app.post(
    "/v1/customer-webhooks/deliveries/:deliveryId/retry",
    handler.retryDelivery,
  );
  app.post(
    "/v1/customer-webhooks/deliveries/:deliveryId/replay",
    handler.replayDelivery,
  );

  return app;
}
