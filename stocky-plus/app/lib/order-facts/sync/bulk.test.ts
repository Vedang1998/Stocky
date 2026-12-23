import { describe, expect, it } from "vitest";
import {
  ORDER_FACTS_BULK_A_ORDERS_LINES,
  ORDER_FACTS_BULK_C_AGREEMENTS_SALES_ILLEGAL,
} from "../admin-read";
import { ORDER_FACTS_D_BULK_A_ORDERS_LINES } from "./bulk-a-query";
import { submitOrderFactsBulkA } from "./bulk";
import { orderFactsBulkProblems } from "./bulk-gates";
import { ORDER_FACTS_BULK_SUBMITTER_MODULE } from "./constants";
import { fingerprintBulkQuery } from "../../catalog-facts/ingest/bulk-operation-recovery";

describe("PR6-D bulk A/B/C policy", () => {
  it("asks for the recent orders only, with a query that passes the schema and bulk rules", async () => {
    const sent: unknown[] = [];
    const submitted = await submitOrderFactsBulkA(
      {
        async graphql(_mutation, options) {
          sent.push(options?.variables?.query);
          return Response.json({
            data: {
              bulkOperationRunQuery: {
                bulkOperation: {
                  id: "gid://shopify/BulkOperation/1",
                  status: "CREATED",
                },
                userErrors: [],
              },
            },
          });
        },
      },
      new Date("2026-12-23T10:00:00Z"),
    );
    expect(submitted).toEqual({
      id: "gid://shopify/BulkOperation/1",
      status: "CREATED",
    });
    expect(sent).toEqual([
      ORDER_FACTS_D_BULK_A_ORDERS_LINES.replace(
        "orders {",
        `orders(query: "processed_at:>='2026-10-22T10:00:00.000Z'") {`,
      ),
    ]);
    expect(sent[0]).not.toBe(ORDER_FACTS_D_BULK_A_ORDERS_LINES);
    expect(orderFactsBulkProblems(String(sent[0]))).toEqual([]);
  });

  it("finds an unknown field and the illegal Bulk C nesting", () => {
    expect(
      orderFactsBulkProblems("{ orders { edges { node { id nope } } } }"),
    ).toEqual([
      expect.stringContaining('Cannot query field "nope"'),
      "unresolved field nope on Order",
    ]);
    expect(
      orderFactsBulkProblems(ORDER_FACTS_BULK_C_AGREEMENTS_SALES_ILLEGAL),
    ).not.toEqual([]);
  });

  it("records the catalog submitter as the only bulkOperationRunQuery transport", () => {
    expect(ORDER_FACTS_BULK_SUBMITTER_MODULE).toBe(
      "app/lib/catalog-facts/ingest/bulk-operation-submitter.ts",
    );
  });

  it("defaults Bulk A transport to the D-owned projection with confirmed and with-code discounts", () => {
    expect(ORDER_FACTS_D_BULK_A_ORDERS_LINES).toMatch(/\bconfirmed\b/);
    expect(ORDER_FACTS_D_BULK_A_ORDERS_LINES).toMatch(/withCodeDiscounts:\s*true/);
    expect(ORDER_FACTS_D_BULK_A_ORDERS_LINES).not.toMatch(/\bagreements\b/);
    expect(ORDER_FACTS_D_BULK_A_ORDERS_LINES).not.toMatch(/\bcancellation\b/);
  });

  it("fingerprints the D Bulk A document separately from frozen B", () => {
    const shopId = "shop-fingerprint";
    expect(
      fingerprintBulkQuery({
        query: ORDER_FACTS_D_BULK_A_ORDERS_LINES,
        shopId,
      }),
    ).not.toBe(
      fingerprintBulkQuery({
        query: ORDER_FACTS_BULK_A_ORDERS_LINES,
        shopId,
      }),
    );
  });
});
