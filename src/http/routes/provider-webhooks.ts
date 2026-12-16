import { Hono } from "hono";
import { BodyTooLargeError, readBoundedBody } from "../../helpers/body.js";
import { Errors } from "../../helpers/errors.js";
import type { WebhookService } from "../../handlers/webhook-handler.js";
import type { AppEnv } from "../../types.ts";

/**
 * Incoming provider webhook edge.
 *
 * This handler owns HTTP concerns only: path shape, media type, body size and
 * response mapping. Authentication, payload validation and persistence live in
 * `src/webhooks/service.ts`.
 */

const PROVIDER_PATTERN = /^[a-z][a-z0-9_]{1,31}$/;
const EXTERNAL_ACCOUNT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export interface ProviderWebhookDependencies {
  service: WebhookService;
  maxBodyBytes: number;
}

export function providerWebhookRoutes(
  deps: ProviderWebhookDependencies,
): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/v1/webhooks/providers/:provider/:externalAccountId", async (c) => {
    const provider = c.req.param("provider");
    const externalAccountId = c.req.param("externalAccountId");

    // Invalid identifiers are indistinguishable from an unknown account.
    if (
      !PROVIDER_PATTERN.test(provider) ||
      !EXTERNAL_ACCOUNT_PATTERN.test(externalAccountId)
    ) {
      throw Errors.notFound("Provider account not found");
    }

    const contentType = c.req.header("content-type");
    if (!isJsonContentType(contentType)) {
      throw Errors.unsupportedMediaType();
    }

    const contentEncoding = c.req.header("content-encoding");
    if (
      contentEncoding &&
      contentEncoding.trim().toLowerCase() !== "identity"
    ) {
      throw Errors.unsupportedMediaType("Content-Encoding is not supported");
    }

    let rawBody: Uint8Array;
    try {
      rawBody = await readBoundedBody(c.req.raw, deps.maxBodyBytes);
    } catch (error) {
      if (error instanceof BodyTooLargeError) throw Errors.payloadTooLarge();
      throw error;
    }

    const result = await deps.service.ingest({
      provider,
      externalAccountId,
      rawBody,
      signatureHeader: c.req.header("x-provider-signature"),
      logger: c.get("logger"),
    });

    if (result.outcome === "duplicate") {
      return c.json(
        {
          status: "duplicate",
          event_id: result.eventId,
          duplicate: true,
        },
        200,
      );
    }

    return c.json(
      {
        status: "accepted",
        event_id: result.eventId,
        duplicate: result.retried,
        ...(result.retried ? { retried: true } : {}),
      },
      202,
    );
  });

  return app;
}

function isJsonContentType(value: string | undefined): boolean {
  if (!value) return false;

  const [mediaType] = value.split(";", 1);
  return mediaType?.trim().toLowerCase() === "application/json";
}
