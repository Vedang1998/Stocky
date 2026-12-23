import { describe, expect, it } from "vitest";
import { Prisma } from "@prisma/client";
import { FormReader } from "../lib/purchasing/form-input";
import {
  approvalDenial,
  needsApproval,
  NO_APPROVALS,
  parseApprovalPolicyForm,
  type ApprovalPolicy,
} from "./purchasing/approvals.server";
import type { PurchaseOrderRecord } from "./purchasing/purchase-order-records.server";

/** A draft for 10 units at 2.50: total 25.00. */
function order(extra: Partial<PurchaseOrderRecord> = {}): PurchaseOrderRecord {
  return {
    status: "DRAFT",
    archivedAt: null,
    currency: "USD",
    exchangeRate: null,
    version: 2,
    approvedVersion: null,
    approvalRequired: false,
    createdByUserId: "42",
    landedCostMethod: "COST",
    freightCost: null,
    customsCost: null,
    charges: [],
    lineItems: [
      {
        id: "line-1",
        position: 0,
        orderedQty: 10,
        cancelledQty: 0,
        unitCost: new Prisma.Decimal("2.50"),
        discountPercent: null,
        taxRatePercent: null,
        weight: null,
        volume: null,
      },
    ],
    ...extra,
  } as unknown as PurchaseOrderRecord;
}

const every: ApprovalPolicy = { required: true, minimum: null, currency: null };
const from = (minimum: string): ApprovalPolicy => ({
  required: true,
  minimum: new Prisma.Decimal(minimum),
  currency: "USD",
});

describe("needsApproval", () => {
  it("asks nothing while approvals are off", () => {
    expect(needsApproval(order(), NO_APPROVALS)).toBe(false);
  });

  it("asks only for an order that still has to be sent or ordered", () => {
    expect(needsApproval(order(), every)).toBe(true);
    expect(needsApproval(order({ status: "SENT" }), every)).toBe(true);
    expect(needsApproval(order({ status: "ORDERED" }), every)).toBe(false);
    expect(needsApproval(order({ status: "RECEIVED", approvalRequired: true }), every)).toBe(false);
    expect(needsApproval(order({ archivedAt: new Date() }), every)).toBe(false);
  });

  it("asks for a placed order whose spend was raised, whatever its total", () => {
    for (const status of ["SENT", "ORDERED", "PARTIAL"] as const) {
      const raised = order({ status, approvalRequired: true });
      expect(needsApproval(raised, every)).toBe(true);
      expect(needsApproval(raised, from("1000"))).toBe(true);
      expect(needsApproval(raised, NO_APPROVALS)).toBe(false);
    }
  });

  it("compares the total with the minimum, at the minimum included", () => {
    expect(needsApproval(order(), from("25.00"))).toBe(true);
    expect(needsApproval(order(), from("25.01"))).toBe(false);
  });

  it("converts another currency by the exchange rate, and asks when there is none", () => {
    expect(needsApproval(order({ currency: "EUR", exchangeRate: new Prisma.Decimal("2") }), from("50"))).toBe(true);
    expect(needsApproval(order({ currency: "EUR", exchangeRate: new Prisma.Decimal("1.9") }), from("50"))).toBe(false);
    expect(needsApproval(order({ currency: "EUR" }), from("50"))).toBe(true);
  });
});

describe("approvalDenial", () => {
  const manager = { type: "STAFF", id: "77" } as const;

  const byCreator = new Set<string | null>(["42"]);

  it("lets a staff member who neither created nor changed the order approve it", () => {
    expect(approvalDenial(order(), every, manager, byCreator)).toBeNull();
  });

  it("refuses someone who changed it, and the creator until another change was theirs to check", () => {
    const creator = { type: "STAFF", id: "42" } as const;
    expect(approvalDenial(order(), every, manager, new Set(["42", "77"]))).toMatch(/You changed/);
    expect(approvalDenial(order(), every, creator, new Set(["77"]))).toBeNull();
  });

  it("refuses everyone on a draft whose creator was not recorded", () => {
    const unknown = order({ createdByUserId: null });
    expect(approvalDenial(unknown, every, manager, new Set([null]))).toMatch(/Duplicate it/);
  });

  it("refuses the creator, an unknown staff member, a system actor and an approved order", () => {
    expect(approvalDenial(order(), every, { type: "STAFF", id: "42" }, byCreator)).toMatch(/You created/);
    expect(approvalDenial(order(), every, { type: "STAFF", id: null }, byCreator)).toMatch(/signed-in staff/);
    expect(approvalDenial(order(), every, { type: "SYSTEM", id: "job" }, byCreator)).toMatch(/signed-in staff/);
    expect(approvalDenial(order({ approvedVersion: 2 }), every, manager, byCreator)).toMatch(/already approved/);
    expect(approvalDenial(order({ approvedVersion: 1 }), every, manager, byCreator)).toBeNull();
    expect(approvalDenial(order(), NO_APPROVALS, manager, byCreator)).toMatch(/does not need approval/);
  });
});

describe("parseApprovalPolicyForm", () => {
  const read = (fields: Record<string, string>) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    const reader = new FormReader(form);
    return { policy: parseApprovalPolicyForm(reader, "CAD"), errors: reader.errors };
  };

  it("reads the switch and a minimum in the shop's currency", () => {
    expect(read({ approvalRequired: "on", approvalMinimum: "500" }).policy).toEqual({
      required: true,
      minimum: new Prisma.Decimal("500"),
      currency: "CAD",
    });
    expect(read({}).policy).toEqual({ required: false, minimum: null, currency: null });
  });

  it("refuses a minimum of zero, below zero or with three decimals", () => {
    for (const approvalMinimum of ["0", "-5", "1.005", "abc"]) {
      const { policy, errors } = read({ approvalRequired: "on", approvalMinimum });
      expect(policy).toBeNull();
      expect(Object.keys(errors)).toEqual(["approvalMinimum"]);
    }
  });
});
