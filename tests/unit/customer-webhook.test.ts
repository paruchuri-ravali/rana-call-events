import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createCustomerWebhookService } from "../../src/services/customer-webhook.service.js";
import { verifySignature } from "../../src/handlers/signature.js";

const SECRET = "whsec_customer_test_0123456789abcdef";

let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;
  }
});

async function startReceiver(
  respond: (body: Buffer, signature: string | undefined) => number,
): Promise<{ url: string; received: () => { verified: boolean } }> {
  let verified = false;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const signature = req.headers["x-webhook-signature"] as
        string | undefined;
      verified = verifySignature({
        header: signature,
        rawBody: body,
        currentSecret: SECRET,
        toleranceSeconds: 300,
        now: new Date(),
      }).ok;
      res.writeHead(respond(body, signature));
      res.end();
    });
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("receiver has no port");
  }
  return {
    url: `http://127.0.0.1:${address.port}/webhook`,
    received: () => ({ verified }),
  };
}

const baseInput = {
  endpointId: "endpoint_1",
  workspaceId: "11111111-1111-4111-8111-111111111111",
  secret: SECRET,
  payload: { id: "evt_1", type: "call.completed" },
  eventType: "call.completed",
  eventId: "evt_1",
};

describe("customer webhook service", () => {
  it("delivers a signed webhook the receiver can verify", async () => {
    const service = createCustomerWebhookService();
    const { url, received } = await startReceiver(() => 200);

    const result = await service.deliver({ ...baseInput, url });

    expect(result.delivered).toBe(true);
    expect(result.statusCode).toBe(200);
    expect(result.error).toBeNull();
    expect(result.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(received().verified).toBe(true);
  });

  it("reports failure when the receiver returns a non-2xx status", async () => {
    const service = createCustomerWebhookService();
    const { url } = await startReceiver(() => 500);

    const result = await service.deliver({ ...baseInput, url });

    expect(result.delivered).toBe(false);
    expect(result.statusCode).toBe(500);
    expect(result.error).toBe("HTTP 500");
  });

  it("reports failure without a status code when the endpoint is unreachable", async () => {
    const service = createCustomerWebhookService();

    const result = await service.deliver({
      ...baseInput,
      url: "http://127.0.0.1:1/webhook",
    });

    expect(result.delivered).toBe(false);
    expect(result.statusCode).toBeNull();
    expect(result.error).not.toBeNull();
  });
});
