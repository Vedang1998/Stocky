import { describe, expect, it } from "vitest";

import { nominatedReceipt } from "./apply-nominated";

describe("nominatedReceipt", () => {
  const order = {
    durableJobId: "job-1",
    shopifyGid: "gid://shopify/Order/1",
    sourceJobType: "order-facts-reconcile",
  };

  it("keeps the key of a receipt that names no state of the order", () => {
    const receipt = nominatedReceipt(order);

    expect(receipt.applicationKey).toBe(
      "order-facts-reconcile:job-1:gid://shopify/Order/1",
    );
    expect(receipt.rootDurableJobId).toBe("job-1");
    // The digest of receipts stored before states were named must not move:
    // a stored receipt with another digest under the same key is a conflict.
    expect(receipt.payloadDigest).toBe(
      "91be605173850ac8477af2d77d8e4caa5cb6f88ccd02e6d8bbc640609da145ed",
    );
  });

  it("is the same receipt for the same listed state, and another for a changed order", () => {
    const first = nominatedReceipt({
      ...order,
      listedUpdatedAt: "2026-01-18T00:00:00Z",
    });
    const again = nominatedReceipt({
      ...order,
      listedUpdatedAt: "2026-01-18T00:00:00Z",
    });
    const changed = nominatedReceipt({
      ...order,
      listedUpdatedAt: "2026-01-19T00:00:00Z",
    });

    expect(again).toEqual(first);
    expect(first.applicationKey).toBe(
      "order-facts-reconcile:job-1:gid://shopify/Order/1:2026-01-18T00:00:00Z",
    );
    expect(changed.applicationKey).not.toBe(first.applicationKey);
    expect(changed.payloadDigest).not.toBe(first.payloadDigest);
    expect(changed.applicationKey.length).toBeLessThanOrEqual(256);
  });
});
