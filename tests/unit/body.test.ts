import { describe, expect, it } from "vitest";
import { BodyTooLargeError, readBoundedBody } from "../../src/helpers/body.js";

describe("readBoundedBody", () => {
  it("returns an empty buffer when there is no body", async () => {
    const request = new Request("http://localhost/test", { method: "POST" });
    const body = await readBoundedBody(request, 16);

    expect(body.byteLength).toBe(0);
  });

  it("returns the exact bytes of a body within the limit", async () => {
    const request = new Request("http://localhost/test", {
      method: "POST",
      body: '{"hello":"world"}',
    });

    const body = await readBoundedBody(request, 64);
    expect(Buffer.from(body).toString("utf8")).toBe('{"hello":"world"}');
  });

  it("rejects a declared content-length above the limit without reading", async () => {
    const request = new Request("http://localhost/test", {
      method: "POST",
      headers: { "content-length": "100" },
    });

    await expect(readBoundedBody(request, 10)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
  });

  it("rejects a streamed body above the limit even without content-length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("12345"));
        controller.enqueue(new TextEncoder().encode("67890"));
        controller.close();
      },
    });

    const request = new Request("http://localhost/test", {
      method: "POST",
      body: stream,
      // Required by the fetch implementation for a streaming request body.
      duplex: "half",
    } as RequestInit);

    await expect(readBoundedBody(request, 9)).rejects.toBeInstanceOf(
      BodyTooLargeError,
    );
  });
});
