/**
 * Regression tests for the December 2026 Shopify app package security
 * release, run against the real library through ProPo's own configuration:
 * GHSA-v44q-8jp9-8wg6 (error boundary output encoding), the request
 * validation hardening shipped with it, and the Polaris version ProPo pins
 * across the major upgrade.
 */
import { createHmac } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UNSAFE_ErrorResponseImpl as ErrorResponseImpl } from "react-router";
import { afterAll, describe, expect, it, vi } from "vitest";
import { boundary } from "@shopify/shopify-app-react-router/server";

const { apiSecret } = vi.hoisted(() => {
  process.env.SHOPIFY_API_KEY ||= "test-api-key";
  process.env.SHOPIFY_API_SECRET ||= "test-api-secret";
  process.env.SHOPIFY_APP_URL ||= "https://app.example";
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("no outbound calls in this test");
    }),
  );
  return { apiSecret: process.env.SHOPIFY_API_SECRET };
});

vi.mock("../tenant/bootstrap.server", () => ({
  shopifySessionStorage: {
    loadSession: vi.fn(),
    storeSession: vi.fn(),
    findSessionsByShop: vi.fn(async () => []),
    deleteSession: vi.fn(async () => true),
    deleteSessions: vi.fn(async () => true),
  },
}));
vi.mock("../tenant/after-auth.server", () => ({
  runAfterAuthTenantBootstrap: vi.fn(),
}));
vi.mock("../jobs/queue.server", () => ({
  enqueueAfterAuthCatalogSync: vi.fn(),
}));

import { addDocumentResponseHeaders, authenticate } from "../shopify.server";
import { isShopifyAuthFlowResponse } from "../lib/route-error";

const SHOP = "hardening-shop.myshopify.com";

afterAll(() => {
  vi.unstubAllGlobals();
});

function signedDelivery(body: string): Request {
  return new Request("https://app.example/webhooks/products/update", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-shopify-topic": "products/update",
      "x-shopify-shop-domain": SHOP,
      "x-shopify-api-version": "2026-07",
      "x-shopify-webhook-id": "6f1f1a4e-3a52-4c1b-9d8e-6f0f2c7a9b10",
      "x-shopify-hmac-sha256": createHmac("sha256", apiSecret)
        .update(body, "utf8")
        .digest("base64"),
    },
    body,
  });
}

function renderBoundary(error: unknown): string {
  return renderToStaticMarkup(createElement(() => boundary.error(error)));
}

describe("webhook body validation", () => {
  it("accepts a correctly signed JSON object", async () => {
    const result = await authenticate.webhook(
      signedDelivery(JSON.stringify({ id: 7001 })),
    );

    expect(result.shop).toBe(SHOP);
    expect(result.payload).toEqual({ id: 7001 });
  });

  it.each([
    ["a JSON array", "[]"],
    ["XML", "<product><id>7001</id></product>"],
  ])("refuses a correctly signed body that is %s", async (_case, body) => {
    const error = await authenticate
      .webhook(signedDelivery(body))
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Response);
    expect((error as Response).status).toBe(401);
  });
});

describe("document response headers", () => {
  it("preloads Polaris 1.x and lets only the shop's admin frame the app", () => {
    const headers = new Headers();
    addDocumentResponseHeaders(
      new Request(`https://app.example/app?shop=${SHOP}&host=abc`),
      headers,
    );

    expect(headers.get("Link")).toContain(
      "<https://cdn.shopify.com/shopifycloud/polaris.js>; rel=\"preload\"",
    );
    expect(headers.get("Link")).not.toContain("polaris-2");
    expect(headers.get("Content-Security-Policy")).toBe(
      `frame-ancestors https://${SHOP} https://admin.shopify.com https://*.spin.dev https://admin.myshopify.io https://admin.shop.dev;`,
    );
  });

  it("restricts framing to the Shopify admin when the request has no shop", () => {
    const headers = new Headers();
    addDocumentResponseHeaders(new Request("https://app.example/app"), headers);

    expect(headers.get("Content-Security-Policy")).toMatch(
      /^frame-ancestors https:\/\/admin\.shopify\.com /,
    );
  });
});

describe("error boundary output encoding (GHSA-v44q-8jp9-8wg6)", () => {
  it("still runs the library's own App Bridge page", () => {
    const page = '<script data-api-key="test-api-key"></script>';
    const error = new ErrorResponseImpl(401, "Shopify-App-Bridge", page);

    expect(isShopifyAuthFlowResponse(error)).toBe(true);
    expect(renderBoundary(error)).toBe(`<div>${page}</div>`);
  });

  it("shows markup in any other thrown response as text", () => {
    const error = new ErrorResponseImpl(
      400,
      "Bad Request",
      '<img src="x" onerror="alert(1)">',
    );

    // ProPo's error boundary hands every body that starts with "<" to the
    // library, so the library must not render it as HTML.
    expect(isShopifyAuthFlowResponse(error)).toBe(true);
    expect(renderBoundary(error)).toBe(
      "<div>&lt;img src=&quot;x&quot; onerror=&quot;alert(1)&quot;&gt;</div>",
    );
  });
});
