import { describe, expect, it } from "vitest";
import {
  readBoundedBytes,
  readBoundedRequest,
  WEBHOOK_MAX_BODY_BYTES,
} from "./bounded-request.server";

const URL_ = "https://app.example/webhooks/orders/create";

function streamOf(chunks: Uint8Array[], onPull?: () => void): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.();
      if (index < chunks.length) controller.enqueue(chunks[index++]);
      else controller.close();
    },
  });
}

function streamedRequest(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
  onPull?: () => void,
): Request {
  return new Request(URL_, {
    method: "POST",
    headers,
    body: streamOf(chunks, onPull),
    duplex: "half",
  } as RequestInit);
}

async function expect413(promise: Promise<unknown>): Promise<void> {
  const thrown = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(thrown).toBeInstanceOf(Response);
  expect((thrown as Response).status).toBe(413);
}

describe("readBoundedRequest", () => {
  it("keeps the documented webhook limit at 10 MiB", () => {
    expect(WEBHOOK_MAX_BODY_BYTES).toBe(10 * 1024 * 1024);
  });

  it("returns an equivalent request when the body is within the limit", async () => {
    const body = JSON.stringify({ id: 1, title: "Widget" });
    const original = new Request(URL_, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-shopify-hmac-sha256": "abc",
      },
      body,
    });

    const bounded = await readBoundedRequest(original, 1024);

    expect(bounded.url).toBe(URL_);
    expect(bounded.method).toBe("POST");
    expect(bounded.headers.get("x-shopify-hmac-sha256")).toBe("abc");
    expect(bounded.headers.get("content-type")).toBe("application/json");
    expect(await bounded.text()).toBe(body);
  });

  it("accepts a body of exactly the limit", async () => {
    const body = new Uint8Array(64).fill(0x61);
    const bounded = await readBoundedRequest(streamedRequest([body]), 64);
    expect((await bounded.arrayBuffer()).byteLength).toBe(64);
  });

  it("reassembles multi-chunk bodies byte for byte", async () => {
    const chunks = [
      new TextEncoder().encode('{"a":'),
      new TextEncoder().encode('"é"'),
      new TextEncoder().encode("}"),
    ];
    const bounded = await readBoundedRequest(streamedRequest(chunks), 1024);
    expect(await bounded.json()).toEqual({ a: "é" });
  });

  it("refuses a declared Content-Length above the limit without reading the body", async () => {
    const request = streamedRequest([new Uint8Array(10)], {
      "content-length": String(WEBHOOK_MAX_BODY_BYTES + 1),
    });

    await expect413(readBoundedRequest(request, WEBHOOK_MAX_BODY_BYTES));
    expect(request.bodyUsed).toBe(false);
  });

  it("refuses a streamed body without Content-Length once it passes the limit", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(40).fill(0x62);
    const request = streamedRequest(Array<Uint8Array>(50).fill(chunk), {}, () => {
      pulls += 1;
    });

    await expect413(readBoundedRequest(request, 100));
    // Reading stops at the chunk that crosses the limit (3 x 40 > 100); the
    // stream itself may have buffered one more chunk ahead.
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("leaves an oversized body uncancelled so the dev server's adapter survives", async () => {
    const cancelled: string[] = [];
    const oversized = (label: string, headers: Record<string, string>) =>
      new Request(URL_, {
        method: "POST",
        headers,
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(64));
          },
          cancel() {
            cancelled.push(label);
          },
        }),
        duplex: "half",
      } as RequestInit);

    await expect413(
      readBoundedRequest(oversized("declared", { "content-length": "101" }), 100),
    );
    await expect413(readBoundedRequest(oversized("streamed", {}), 100));

    expect(cancelled).toEqual([]);
  });

  it("refuses a body larger than an understated Content-Length", async () => {
    const request = streamedRequest([new Uint8Array(200)], {
      "content-length": "10",
    });
    await expect413(readBoundedRequest(request, 100));
  });

  it("passes through requests without a body", async () => {
    const request = new Request(URL_, { method: "GET" });
    expect(await readBoundedRequest(request, 0)).toBe(request);
  });

  it("rejects an invalid limit", async () => {
    await expect(
      readBoundedRequest(new Request(URL_, { method: "GET" }), -1),
    ).rejects.toThrow(RangeError);
  });
});

describe("readBoundedBytes", () => {
  it("returns the body bytes when they fit", async () => {
    const request = streamedRequest([
      new TextEncoder().encode("ab"),
      new TextEncoder().encode("cd"),
    ]);
    const bytes = await readBoundedBytes(request, 4);
    expect(new TextDecoder().decode(bytes ?? undefined)).toBe("abcd");
  });

  it("returns null for a declared length over the limit and reads nothing", async () => {
    const request = streamedRequest([new Uint8Array(10)], { "content-length": "101" });
    expect(await readBoundedBytes(request, 100)).toBeNull();
    expect(request.bodyUsed).toBe(false);
  });

  it("returns null once a streamed body passes the limit and stops reading", async () => {
    let pulls = 0;
    const chunk = new Uint8Array(40);
    const request = streamedRequest(Array<Uint8Array>(50).fill(chunk), {}, () => {
      pulls += 1;
    });
    expect(await readBoundedBytes(request, 100)).toBeNull();
    expect(pulls).toBeLessThanOrEqual(4);
  });

  it("returns an empty array for a request without a body", async () => {
    const bytes = await readBoundedBytes(new Request(URL_, { method: "GET" }), 100);
    expect(bytes).toEqual(new Uint8Array(0));
  });

  it("rejects an invalid limit", async () => {
    await expect(readBoundedBytes(new Request(URL_), -1)).rejects.toThrow(RangeError);
  });
});

describe("a request without a body", () => {
  it("is empty whatever length its headers declare", async () => {
    const request = new Request(URL_, {
      method: "GET",
      headers: { "content-length": String(WEBHOOK_MAX_BODY_BYTES + 1) },
    });

    expect(await readBoundedBytes(request, WEBHOOK_MAX_BODY_BYTES)).toEqual(
      new Uint8Array(0),
    );
  });

  it("still refuses a body whose declared length is over the limit", async () => {
    const request = new Request(URL_, {
      method: "POST",
      headers: { "content-length": String(WEBHOOK_MAX_BODY_BYTES + 1) },
      body: "x",
    });

    expect(await readBoundedBytes(request, WEBHOOK_MAX_BODY_BYTES)).toBeNull();
  });
});
