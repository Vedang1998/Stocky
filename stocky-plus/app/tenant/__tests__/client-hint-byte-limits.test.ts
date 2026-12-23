/**
 * F-PR2R2-07 / F-PR2R2-08 — UTF-8 body-byte accounting and key-specific shop hints.
 */

import { describe, expect, it } from "vitest";
import {
  CLIENT_HINT_MAX_BODY_BYTES,
  denyConflictingClientShop,
  extractClientShopHints,
} from "../client-shop.server";
import { RequestBodyTooLargeError } from "../errors";
import { SHOP_A_DOMAIN, SHOP_B_DOMAIN } from "./helpers";

const shopA = {
  id: "shop-a-id",
  myshopifyDomain: SHOP_A_DOMAIN,
};

describe("tenant request-byte and shop-hint tests (F-PR2R2-07/08)", () => {
  it("documents body limit as bytes", () => {
    expect(CLIENT_HINT_MAX_BODY_BYTES).toBe(1_048_576);
  });

  it("allows exact ASCII byte limit and denies one byte over", async () => {
    // {"pad":"<padding>"} => 9 overhead bytes for {"pad":""}
    const overhead = Buffer.byteLength('{"pad":""}', "utf8");
    const exactPad = "x".repeat(CLIENT_HINT_MAX_BODY_BYTES - overhead);
    const exactBody = `{"pad":"${exactPad}"}`;
    expect(Buffer.byteLength(exactBody, "utf8")).toBe(CLIENT_HINT_MAX_BODY_BYTES);

    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: exactBody,
        }),
        shopA,
      ),
    ).resolves.toBeUndefined();

    const overBody = `{"pad":"${exactPad}x"}`;
    expect(Buffer.byteLength(overBody, "utf8")).toBe(
      CLIENT_HINT_MAX_BODY_BYTES + 1,
    );
    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: overBody,
        }),
        shopA,
      ),
    ).rejects.toMatchObject({ code: "client_shop_hint_limit" });
  });

  it("multibyte UTF-8 under byte limit allowed; over denied", async () => {
    // Each '€' is 3 UTF-8 bytes, 1 JS code unit.
    const euro = "€";
    const euroBytes = Buffer.byteLength(euro, "utf8");
    expect(euroBytes).toBe(3);
    const overhead = Buffer.byteLength('{"pad":""}', "utf8");
    const maxChars = Math.floor((CLIENT_HINT_MAX_BODY_BYTES - overhead) / euroBytes);
    const under = `{"pad":"${euro.repeat(maxChars)}"}`;
    expect(Buffer.byteLength(under, "utf8")).toBeLessThanOrEqual(
      CLIENT_HINT_MAX_BODY_BYTES,
    );
    // JS string length is much smaller than UTF-8 bytes.
    expect(under.length).toBeLessThan(Buffer.byteLength(under, "utf8"));

    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: under,
        }),
        shopA,
      ),
    ).resolves.toBeUndefined();

    const over = `{"pad":"${euro.repeat(maxChars + 1)}"}`;
    expect(Buffer.byteLength(over, "utf8")).toBeGreaterThan(
      CLIENT_HINT_MAX_BODY_BYTES,
    );
    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: over,
        }),
        shopA,
      ),
    ).rejects.toMatchObject({ code: "client_shop_hint_limit" });
  });

  it("rejects malformed declared JSON; allows empty JSON object", async () => {
    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{not-json",
        }),
        shopA,
      ),
    ).rejects.toMatchObject({ code: "client_shop_hint_malformed_json" });

    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        }),
        shopA,
      ),
    ).resolves.toBeUndefined();
  });

  it("allows business shop string arrays; denies foreign myshopify domain arrays", async () => {
    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ shop: ["Downtown", "Uptown"] }),
        }),
        shopA,
      ),
    ).resolves.toBeUndefined();

    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ shop: [SHOP_B_DOMAIN] }),
        }),
        shopA,
      ),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
  });

  it("multipart cumulative body above limit is denied", async () => {
    const boundary = "----stockyboundary";
    const pad = "x".repeat(CLIENT_HINT_MAX_BODY_BYTES);
    const body =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="pad"\r\n\r\n` +
      `${pad}\r\n` +
      `--${boundary}--\r\n`;
    expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(
      CLIENT_HINT_MAX_BODY_BYTES,
    );

    await expect(
      denyConflictingClientShop(
        new Request("https://example.com/app", {
          method: "POST",
          headers: {
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          body,
        }),
        shopA,
      ),
    ).rejects.toMatchObject({ code: "client_shop_hint_limit" });
  });

  it("multipart file parts count toward byte limit but are not tenant hints", async () => {
    const boundary = "----stockyfile";
    const small =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="a.bin"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n` +
      `hello\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="note"\r\n\r\n` +
      `ok\r\n` +
      `--${boundary}--\r\n`;

    const hints = await extractClientShopHints(
      new Request("https://example.com/app", {
        method: "POST",
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
        },
        body: small,
      }),
    );
    expect(hints).toEqual([]);
  });

  describe("body read is bounded (SEC-16)", () => {
    const CHUNK_BYTES = 64 * 1024;
    // 32 MiB if every chunk were read: far past the limit, small enough for a test.
    const CHUNKS_AVAILABLE = 512;

    function streamedPost(
      contentType: string | null,
      headers: Record<string, string> = {},
    ): { request: Request; pulledBytes: () => number } {
      let pulled = 0;
      let sent = 0;
      const chunk = new Uint8Array(CHUNK_BYTES).fill(0x61);
      const request = new Request("https://example.com/app/adjustments", {
        method: "POST",
        headers: {
          ...(contentType === null ? {} : { "content-type": contentType }),
          ...headers,
        },
        body: new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === CHUNKS_AVAILABLE) return controller.close();
            sent += 1;
            pulled += CHUNK_BYTES;
            controller.enqueue(chunk);
          },
        }),
        duplex: "half",
      } as RequestInit);
      return { request, pulledBytes: () => pulled };
    }

    // The reader stops at the chunk that crosses the limit; the stream and the
    // clone may each have taken a few chunks ahead of it.
    const READ_AHEAD_BYTES = 8 * CHUNK_BYTES;

    it.each([
      ["a form body", "application/x-www-form-urlencoded"],
      ["a multipart body", "multipart/form-data; boundary=----stockyboundary"],
      ["a JSON body", "application/json"],
      // The route's formData() reads a body of any type to the end before it
      // rejects the type, so types with no hints to inspect are bounded too.
      ["a text body", "text/plain"],
      ["a binary body", "application/octet-stream"],
      ["a body with no content type", null],
    ])("stops reading %s without Content-Length at the limit", async (_label, contentType) => {
      const { request, pulledBytes } = streamedPost(contentType);

      await expect(
        denyConflictingClientShop(request, shopA),
      ).rejects.toMatchObject({ code: "client_shop_hint_limit" });

      expect(pulledBytes()).toBeLessThanOrEqual(
        CLIENT_HINT_MAX_BODY_BYTES + READ_AHEAD_BYTES,
      );
    });

    it("refuses a declared length over the limit before reading the body", async () => {
      const { request, pulledBytes } = streamedPost(
        "application/x-www-form-urlencoded",
        { "content-length": String(CLIENT_HINT_MAX_BODY_BYTES + 1) },
      );

      await expect(
        denyConflictingClientShop(request, shopA),
      ).rejects.toMatchObject({ code: "client_shop_hint_limit" });

      // Cloning the request may start the stream; nothing is read from it.
      expect(pulledBytes()).toBeLessThanOrEqual(READ_AHEAD_BYTES);
      expect(request.bodyUsed).toBe(false);
    });

    it("leaves a small body of an uninspected type for the route to read", async () => {
      const request = new Request("https://example.com/app/adjustments", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "shop=other-shop.myshopify.com",
      });

      await expect(
        denyConflictingClientShop(request, shopA),
      ).resolves.toBeUndefined();
      expect(await request.text()).toBe("shop=other-shop.myshopify.com");
    });

    it("leaves a body within the limit for the route to read", async () => {
      const fields = "note=hello&quantity=3";
      const request = new Request("https://example.com/app/adjustments", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(fields));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit);

      await expect(
        denyConflictingClientShop(request, shopA),
      ).resolves.toBeUndefined();

      const form = await request.formData();
      expect(form.get("note")).toBe("hello");
      expect(form.get("quantity")).toBe("3");
    });
  });
});

describe("a file-upload route's own multipart ceiling", () => {
  const ROUTE_LIMIT = 2_000_000;

  const upload = (fileBytes: number, fields: Record<string, string> = {}) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    form.set("file", new Blob([new Uint8Array(fileBytes)]), "file.csv");
    return new Request("https://example.com/app/upload", {
      method: "POST",
      body: form,
    });
  };

  it("refuses a form over 1 MiB on a route that names no ceiling", async () => {
    const refusal: unknown = await denyConflictingClientShop(
      upload(1_500_000),
      shopA,
    ).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(RequestBodyTooLargeError);
    expect(refusal).toMatchObject({ code: "client_shop_hint_limit" });
  });

  it("reads a form over 1 MiB under the route's ceiling and still inspects its fields", async () => {
    await expect(
      denyConflictingClientShop(upload(1_500_000), shopA, undefined, {
        maxMultipartBytes: ROUTE_LIMIT,
      }),
    ).resolves.toBeUndefined();

    await expect(
      denyConflictingClientShop(
        upload(1_500_000, { shop: SHOP_B_DOMAIN }),
        shopA,
        undefined,
        { maxMultipartBytes: ROUTE_LIMIT },
      ),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
  });

  it("refuses a form over the route's ceiling, also when the ceiling is under 1 MiB", async () => {
    await expect(
      denyConflictingClientShop(upload(ROUTE_LIMIT), shopA, undefined, {
        maxMultipartBytes: ROUTE_LIMIT,
      }),
    ).rejects.toBeInstanceOf(RequestBodyTooLargeError);

    await expect(
      denyConflictingClientShop(upload(600_000), shopA, undefined, {
        maxMultipartBytes: 500_000,
      }),
    ).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });

  it("keeps 1 MiB for JSON, URL-encoded and other bodies on that route", async () => {
    const bodies: Array<[string, string]> = [
      [
        "application/json",
        JSON.stringify({ pad: "x".repeat(CLIENT_HINT_MAX_BODY_BYTES) }),
      ],
      [
        "application/x-www-form-urlencoded",
        `pad=${"x".repeat(CLIENT_HINT_MAX_BODY_BYTES)}`,
      ],
      ["text/plain", "x".repeat(CLIENT_HINT_MAX_BODY_BYTES + 1)],
    ];
    for (const [contentType, body] of bodies) {
      await expect(
        denyConflictingClientShop(
          new Request("https://example.com/app/upload", {
            method: "POST",
            headers: { "content-type": contentType },
            body,
          }),
          shopA,
          undefined,
          { maxMultipartBytes: ROUTE_LIMIT },
        ),
        contentType,
      ).rejects.toBeInstanceOf(RequestBodyTooLargeError);
    }
  });
});

describe("every body the route's formData() would read is inspected (S251-4, R376-1)", () => {
  const BOUNDARY = "----stockyboundary";
  const multipartBody = (shop: string) =>
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="shop"\r\n\r\n${shop}\r\n--${BOUNDARY}--\r\n`;
  const post = (contentType: string, body: string) =>
    new Request("https://example.com/app/upload", {
      method: "POST",
      headers: { "content-type": contentType },
      body,
    });

  it("inspects a multipart form whose type is written in another case", async () => {
    const contentType = `Multipart/Form-Data; boundary=${BOUNDARY}`;
    // The route parses this body, so its fields must be inspected.
    const parsed = await post(
      contentType,
      multipartBody(SHOP_B_DOMAIN),
    ).formData();
    expect(parsed.get("shop")).toBe(SHOP_B_DOMAIN);

    await expect(
      denyConflictingClientShop(
        post(contentType, multipartBody(SHOP_B_DOMAIN)),
        shopA,
      ),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
    await expect(
      denyConflictingClientShop(
        post(contentType, multipartBody(shopA.myshopifyDomain)),
        shopA,
      ),
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      "a URL-encoded form",
      "Application/X-WWW-Form-Urlencoded",
      `shop=${SHOP_B_DOMAIN}`,
    ],
    [
      "a JSON body",
      "Application/JSON; charset=utf-8",
      JSON.stringify({ shop: SHOP_B_DOMAIN }),
    ],
    [
      "a +json body",
      "application/vnd.api+JSON",
      JSON.stringify({ shop: SHOP_B_DOMAIN }),
    ],
    [
      "a JSON body with a space before its parameters",
      "application/json ; charset=utf-8",
      JSON.stringify({ shop: SHOP_B_DOMAIN }),
    ],
  ])(
    "inspects %s whose type is not written in the plain form",
    async (_label, contentType, body) => {
      await expect(
        denyConflictingClientShop(post(contentType, body), shopA),
      ).rejects.toMatchObject({ code: "client_shop_conflict" });
    },
  );

  // `formData()` takes a header written as a list and reads its last usable entry.
  it.each([
    ["a form type after another type", "text/plain, application/x-www-form-urlencoded"],
    ["a form type before a wildcard", "application/x-www-form-urlencoded, */*"],
    ["a form type with a trailing comma", "application/x-www-form-urlencoded,"],
  ])("inspects a URL-encoded form sent with %s", async (_label, contentType) => {
    const body = `shop=${SHOP_B_DOMAIN}`;
    expect((await post(contentType, body).formData()).get("shop")).toBe(SHOP_B_DOMAIN);

    await expect(
      denyConflictingClientShop(post(contentType, body), shopA),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
    await expect(
      denyConflictingClientShop(
        post(contentType, `shop=${shopA.myshopifyDomain}`),
        shopA,
      ),
    ).resolves.toBeUndefined();
  });

  it("inspects a multipart form whose type comes second in a list", async () => {
    const contentType = `text/plain, multipart/form-data; boundary=${BOUNDARY}`;
    const parsed = await post(contentType, multipartBody(SHOP_B_DOMAIN)).formData();
    expect(parsed.get("shop")).toBe(SHOP_B_DOMAIN);

    await expect(
      denyConflictingClientShop(post(contentType, multipartBody(SHOP_B_DOMAIN)), shopA),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
  });

  it.each([
    ["a JSON type after another type", "text/plain, application/json"],
    ["a JSON type before a form type", "application/json, application/x-www-form-urlencoded"],
  ])("inspects a JSON body sent with %s", async (_label, contentType) => {
    await expect(
      denyConflictingClientShop(
        post(contentType, JSON.stringify({ shop: SHOP_B_DOMAIN })),
        shopA,
      ),
    ).rejects.toMatchObject({ code: "client_shop_conflict" });
  });

  it("gives the upload ceiling to a multipart form only, not to a type that mentions one", async () => {
    const big = "x".repeat(1_500_000);
    const limits = { maxMultipartBytes: 2_000_000 };

    await expect(
      denyConflictingClientShop(
        post("text/plain; note=multipart/form-data", big),
        shopA,
        undefined,
        limits,
      ),
    ).rejects.toBeInstanceOf(RequestBodyTooLargeError);

    const form = new FormData();
    form.set("file", new Blob([big]), "file.csv");
    const upload = new Request("https://example.com/app/upload", {
      method: "POST",
      body: form,
    });
    const boundary = upload.headers.get("content-type")!.split("boundary=")[1];
    const withType = (contentType: string) =>
      new Request(upload.clone(), { headers: { "content-type": contentType } });
    for (const contentType of [
      `MULTIPART/FORM-DATA; boundary=${boundary}`,
      `multipart/form-data ; boundary=${boundary}`,
    ]) {
      await expect(
        denyConflictingClientShop(withType(contentType), shopA, undefined, limits),
      ).resolves.toBeUndefined();
    }
    // A list is read by the route as a form, but keeps the ordinary ceiling.
    await expect(
      denyConflictingClientShop(
        withType(`text/plain, multipart/form-data; boundary=${boundary}`),
        shopA,
        undefined,
        limits,
      ),
    ).rejects.toBeInstanceOf(RequestBodyTooLargeError);
  });
});

describe("a request without a body (S307-3)", () => {
  it("is not refused for the length its headers declare: a page loader after an upload carries the upload's headers", async () => {
    const loader = new Request("https://example.com/app/upload", {
      method: "GET",
      headers: {
        "content-type": "multipart/form-data; boundary=----stockyboundary",
        "content-length": "25000000",
      },
    });
    expect(loader.body).toBeNull();
    expect(loader.headers.get("content-length")).toBe("25000000");

    await expect(
      denyConflictingClientShop(loader, shopA),
    ).resolves.toBeUndefined();
  });
});
