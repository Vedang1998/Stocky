import { describe, expect, it } from "vitest";
import { CATALOG_FACT_PRODUCT_QUERY } from "./documents";
import { executeAdminReadQuery } from "./execute";
import { answeredField, readProduct } from "./resources";

const id = "gid://shopify/Product/1";
const GONE = { data: { product: null } };

/** Answers once, and that nothing more is asked for shows in the error. */
function answering(json: unknown, status?: number) {
  let asked = 0;
  return {
    graphql: async () => {
      if (asked++) throw new Error("asked again");
      return { status, json: async () => json };
    },
  };
}

describe("what counts as Shopify saying that something does not exist", () => {
  it.each([
    ["a null for the resource", GONE, 200],
    ["a null from a client that hides the status", GONE, undefined],
  ])("%s", async (_case, json, status) => {
    await expect(readProduct(answering(json, status), id)).resolves.toBeNull();
  });

  it.each([
    ["a server error", GONE, 500],
    ["an answer that is only partly there", GONE, 206],
    ["a refusal", { errors: [{ message: "Forbidden" }] }, 403],
    [
      "an error beside the null",
      { ...GONE, errors: [{ message: "Internal error" }] },
      200,
    ],
    ["no field", { data: {} }, 200],
    ["no data", { data: null }, 200],
    ["nothing", {}, 200],
    ["another product", { data: { product: { id: "other" } } }, 200],
    [
      "a throttled answer",
      {
        ...GONE,
        errors: [{ message: "Slow down", extensions: { code: "THROTTLED" } }],
      },
      200,
    ],
  ])("not %s", async (_case, json, status) => {
    await expect(readProduct(answering(json, status), id)).rejects.toThrow();
  });

  it("asks again after a throttled answer", async () => {
    const answers = [
      {
        ...GONE,
        errors: [{ message: "Slow down", extensions: { code: "THROTTLED" } }],
      },
      { data: { product: { id } } },
    ];
    const admin = {
      graphql: async () => {
        const json = answers.shift();
        return { status: 200, json: async () => json };
      },
    };
    const { data } = await executeAdminReadQuery<{ product?: { id: string } }>(
      admin,
      CATALOG_FACT_PRODUCT_QUERY,
      { id },
    );
    expect(answeredField(data, "product")).toEqual({ id });
  });
});
