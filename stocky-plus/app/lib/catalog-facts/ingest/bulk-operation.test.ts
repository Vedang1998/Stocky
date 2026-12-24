import { GraphqlQueryError } from "@shopify/shopify-api";
import { describe, expect, it, vi } from "vitest";
import type { CatalogAdminReadClient } from "../admin-read";
import {
  fingerprintBulkQuery,
  recoverOrphanBulkOperation,
} from "./bulk-operation-recovery";
import { submitCatalogFactBulkOperation } from "./bulk-operation-submitter";

function mockAdmin(result: unknown): {
  admin: CatalogAdminReadClient;
  graphql: ReturnType<typeof vi.fn>;
} {
  const graphql = vi.fn(async () => ({
    json: async () => result,
  }));
  return { admin: { graphql }, graphql };
}

describe("F3 BulkOperation submit and orphan recovery", () => {
  it("submits only bulkOperationRunQuery with groupObjects false", async () => {
    const { admin, graphql } = mockAdmin({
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
    await expect(
      submitCatalogFactBulkOperation(admin, "{ products { nodes { id } } }"),
    ).resolves.toEqual({
      id: "gid://shopify/BulkOperation/1",
      status: "CREATED",
    });
    expect(graphql.mock.calls[0]?.[1]).toEqual({
      variables: {
        query: "{ products { nodes { id } } }",
        groupObjects: false,
      },
    });
  });

  it("fails closed on mutation userErrors", async () => {
    const { admin } = mockAdmin({
      data: {
        bulkOperationRunQuery: {
          bulkOperation: null,
          userErrors: [{ message: "invalid bulk" }],
        },
      },
    });
    await expect(
      submitCatalogFactBulkOperation(admin, "{ products { nodes { id } } }"),
    ).rejects.toThrow("invalid bulk");
  });

  describe("when Shopify does not let the app run exports", () => {
    const message =
      "Access denied for bulkOperationRunQuery field. Required access: Only accessible by supported access tokens.";
    const coded = { message: "Not allowed", extensions: { code: "ACCESS_DENIED" } };
    const thrown = (errors: unknown[]): CatalogAdminReadClient => ({
      graphql: async () => {
        throw new GraphqlQueryError({
          message: "GraphQL operation failed",
          response: {},
          body: { errors: { graphQLErrors: errors } },
        });
      },
    });

    it.each([
      ["thrown by the app's client", thrown([coded])],
      ["thrown without a code", thrown([{ message }])],
      ["at the top of the answer", mockAdmin({ errors: [coded] }).admin],
      [
        "as a user error",
        mockAdmin({
          data: {
            bulkOperationRunQuery: {
              bulkOperation: null,
              userErrors: [{ message }],
            },
          },
        }).admin,
      ],
    ])("says so, whether the refusal comes %s", async (_where, admin) => {
      await expect(
        submitCatalogFactBulkOperation(admin, "{ shop { id } }"),
      ).rejects.toMatchObject({
        name: "ExportUnavailableError",
        code: "export_access_denied",
      });
    });

    it("takes no other error for a refusal", async () => {
      const throttled = { message: "Throttled", extensions: { code: "THROTTLED" } };
      await expect(
        submitCatalogFactBulkOperation(thrown([throttled]), "{ shop { id } }"),
      ).rejects.toBeInstanceOf(GraphqlQueryError);
      await expect(
        submitCatalogFactBulkOperation(
          mockAdmin({ errors: [throttled] }).admin,
          "{ shop { id } }",
        ),
      ).rejects.toMatchObject({ code: "bulk_operation_submit_failed" });
    });
  });

  it("fails closed on a non-BulkOperation returned GID", async () => {
    const { admin } = mockAdmin({
      data: {
        bulkOperationRunQuery: {
          bulkOperation: {
            id: "gid://shopify/Product/1",
            status: "CREATED",
          },
          userErrors: [],
        },
      },
    });
    await expect(
      submitCatalogFactBulkOperation(admin, "{ products { nodes { id } } }"),
    ).rejects.toThrow("Expected BulkOperation GID");
  });

  it("FX-BULK-014 adopts exactly one fingerprint/time-window match", async () => {
    const query = "{ products { nodes { id } } }";
    const intentAt = new Date("2026-09-05T12:00:00Z");
    const { admin } = mockAdmin({
      data: {
        bulkOperations: {
          nodes: [
            {
              id: "gid://shopify/BulkOperation/1",
              status: "RUNNING",
              query,
              createdAt: "2026-09-05T12:00:30Z",
            },
          ],
        },
      },
    });
    await expect(
      recoverOrphanBulkOperation(admin, {
        shopId: "shop-a",
        bulkSubmitIntentAt: intentAt,
        bulkQueryFingerprint: fingerprintBulkQuery({
          query,
          shopId: "shop-a",
        }),
      }),
    ).resolves.toEqual({
      status: "ADOPTED",
      bulkOperationGid: "gid://shopify/BulkOperation/1",
    });
  });

  it("waits without double-submit when no operation matches", async () => {
    const { admin } = mockAdmin({
      data: { bulkOperations: { nodes: [] } },
    });
    await expect(
      recoverOrphanBulkOperation(admin, {
        shopId: "shop-a",
        bulkSubmitIntentAt: new Date(),
        bulkQueryFingerprint: "a".repeat(64),
      }),
    ).resolves.toEqual({ status: "WAIT", reason: "no_unique_match" });
  });

  it("fails closed instead of guessing among two matches", async () => {
    const query = "{ products { nodes { id } } }";
    const createdAt = "2026-09-05T12:00:30Z";
    const { admin } = mockAdmin({
      data: {
        bulkOperations: {
          nodes: [1, 2].map((id) => ({
            id: `gid://shopify/BulkOperation/${id}`,
            status: "COMPLETED",
            query,
            createdAt,
          })),
        },
      },
    });
    await expect(
      recoverOrphanBulkOperation(admin, {
        shopId: "shop-a",
        bulkSubmitIntentAt: new Date("2026-09-05T12:00:00Z"),
        bulkQueryFingerprint: fingerprintBulkQuery({
          query,
          shopId: "shop-a",
        }),
      }),
    ).resolves.toEqual({
      status: "FAILED_CLOSED",
      reason: "ambiguous_match",
    });
  });

  it("does not adopt a matching query outside the intent window", async () => {
    const query = "{ products { nodes { id } } }";
    const { admin } = mockAdmin({
      data: {
        bulkOperations: {
          nodes: [
            {
              id: "gid://shopify/BulkOperation/1",
              status: "COMPLETED",
              query,
              createdAt: "2026-09-05T12:10:00Z",
            },
          ],
        },
      },
    });
    await expect(
      recoverOrphanBulkOperation(admin, {
        shopId: "shop-a",
        bulkSubmitIntentAt: new Date("2026-09-05T12:00:00Z"),
        bulkQueryFingerprint: fingerprintBulkQuery({
          query,
          shopId: "shop-a",
        }),
      }),
    ).resolves.toMatchObject({ status: "WAIT" });
  });

  it("fingerprint binds exact query, groupObjects false, and shop", () => {
    const query = "{ products { nodes { id } } }";
    expect(fingerprintBulkQuery({ query, shopId: "shop-a" })).not.toBe(
      fingerprintBulkQuery({ query, shopId: "shop-b" }),
    );
    expect(fingerprintBulkQuery({ query, shopId: "shop-a" })).not.toBe(
      fingerprintBulkQuery({ query: `${query} `, shopId: "shop-a" }),
    );
  });
});
