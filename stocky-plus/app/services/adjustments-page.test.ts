/**
 * The Adjustments page and its CSV report: what the route action passes to
 * the adjustment service, what it tells the merchant afterwards, and what the
 * page and the export show. The service itself is covered against PostgreSQL
 * in scripts/tenant-enforcement/tests/adjustment-ledger.test.ts.
 */
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import type {
  AdjustmentHistoryEntry,
  AdjustmentResult,
} from "./adjustments/adjustment.server";

const LOCATION = "gid://shopify/Location/11";
const SUBMISSION = "3f2b6c1e-8a57-4d0e-9a55-0c6f6f1d2b7a";
const STAFF = { shopifyUserId: "42", displayName: null, channel: "ADMIN" };
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const { service, context, listSyncedLocations, isInventoryWriteEnabled, page } =
  vi.hoisted(() => ({
    service: {
      submitAdjustment: vi.fn(),
      resumeAdjustment: vi.fn(),
      reverseAdjustment: vi.fn(),
      listAdjustments: vi.fn(),
      listAdjustmentsForExport: vi.fn(),
    },
    context: {
      actor: null as unknown,
      db: {
        tenant: "shop-a",
        authority: { myshopifyDomain: "shop-a.myshopify.com" },
        shopSettings: { findUnique: vi.fn() },
      },
      admin: { graphql: () => undefined },
    },
    listSyncedLocations: vi.fn(),
    isInventoryWriteEnabled: vi.fn(),
    page: { loaderData: {} as unknown, actionData: undefined as unknown },
  }));

vi.mock("./adjustments/adjustment.server", async () => {
  const actual = await vi.importActual<
    typeof import("./adjustments/adjustment.server")
  >("./adjustments/adjustment.server");
  return { ...actual, ...service };
});

vi.mock("./inventory-writes/actor.server", async () => {
  const actual = await vi.importActual<
    typeof import("./inventory-writes/actor.server")
  >("./inventory-writes/actor.server");
  return {
    ...actual,
    requireAdminTenantWithActor: vi.fn(async () => ({
      admin: context.admin,
      db: context.db,
      actor: context.actor,
    })),
  };
});

vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({
    admin: context.admin,
    db: context.db,
    tenant: context.db.authority,
  })),
}));

/** The shop's own reasons; none unless a test adds some. */
const usage = vi.hoisted(() => ({
  countActiveLocations: vi.fn(),
  countActiveVariants: vi.fn(),
}));
vi.mock("../billing/usage.server", () => usage);

const ownReasons = vi.hoisted(() => ({ listOwnAdjustmentReasons: vi.fn() }));
vi.mock("./adjustments/adjustment-reasons.server", () => ownReasons);

/** The shop's stored time zone; null, as before its first sync, unless a test sets one. */
const shopClock = vi.hoisted(() => ({ readShopTimeZone: vi.fn() }));
vi.mock("./inventory-writes/shop-clock.server", () => shopClock);

vi.mock("./inventory-writes/locations.server", () => ({ listSyncedLocations }));

vi.mock("../lib/feature-flags.server", () => ({ isInventoryWriteEnabled }));

vi.mock("react-router", async () => {
  const actual =
    await vi.importActual<typeof import("react-router")>("react-router");
  return {
    ...actual,
    useLoaderData: () => page.loaderData,
    useActionData: () => page.actionData,
    useNavigation: () => ({ state: "idle" }),
    useFetcher: () => ({ state: "idle", data: undefined, load: vi.fn() }),
    Form: (props: { children?: ReactNode; method?: string }) =>
      createElement("form", { method: props.method }, props.children),
  };
});

import * as route from "../routes/app.adjustments";
import { loader as exportLoader } from "../routes/app.adjustments_.export";
import { STAFF_REQUIRED_MESSAGE } from "./inventory-writes/actor.server";
import { PLAN_REFUSAL_HEADER } from "../billing/entitlements.server";
import { forgetPlanLimitCountsForTests } from "../billing/plan-limits.server";

function post(fields: Record<string, string>): ActionFunctionArgs {
  return {
    request: new Request("https://app.example/app/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields),
    }),
    params: {},
    context: {},
  } as ActionFunctionArgs;
}

function get(path: string): LoaderFunctionArgs {
  return {
    request: new Request(`https://app.example${path}`),
    params: {},
    context: {},
  } as LoaderFunctionArgs;
}

const FORM = {
  intent: "submit",
  submissionId: SUBMISSION,
  locationId: LOCATION,
  reason: "damaged",
  mode: "ADJUST",
  note: "Dropped a case",
  lines: "RED-75, -3\nWHT-75, 4",
};

const refused = (
  extra: Partial<Extract<AdjustmentResult, { ok: false }>> = {},
): AdjustmentResult => ({
  ok: false,
  error: "Some lines could not be matched. Nothing was changed.",
  details: [],
  problems: [],
  recorded: false,
  unfinishedOperationId: null,
  ...extra,
});

const entry = (
  extra: Partial<AdjustmentHistoryEntry> = {},
): AdjustmentHistoryEntry => ({
  operationId: "op-1",
  kind: "ADJUSTMENT",
  status: "APPLIED",
  reason: "damaged",
  reasonLabel: null,
  note: "Dropped a case",
  staffId: "42",
  locationId: LOCATION,
  createdAt: new Date("2026-11-11T21:40:05.123Z"),
  completedAt: new Date("2026-11-11T21:40:06.000Z"),
  reversesOperationId: null,
  reversedByOperationId: null,
  canReverse: true,
  canResume: false,
  lines: [
    {
      title: "Red wine",
      sku: "RED-75",
      delta: -3,
      status: "APPLIED",
      quantityAfterChange: 7,
      errorMessage: null,
    },
  ],
  ...extra,
});

const LOADER_DATA = {
  submissionId: SUBMISSION,
  planActive: true,
  writesEnabled: true,
  locations: [{ id: LOCATION, name: "Shop floor", isActive: true }],
  ownReasons: [] as Array<{ id: string; name: string; shopifyReason: string }>,
  history: [] as AdjustmentHistoryEntry[],
  olderCursor: null as string | null,
  filter: { from: "", to: "" },
  timeZone: null as string | null,
};

function render(
  loaderData: Partial<typeof LOADER_DATA> = {},
  actionData: unknown = undefined,
): string {
  page.loaderData = { ...LOADER_DATA, ...loaderData };
  page.actionData = actionData;
  return renderToStaticMarkup(createElement(route.default));
}

/** Runs the action, then renders the page the way it comes back to the merchant. */
async function submitAndRender(fields: Record<string, string>) {
  const actionData = await route.action(post(fields));
  return { actionData, html: render({}, actionData) };
}

/** Runs the action and hands back what it answered or threw. */
const attempt = async (fields: Record<string, string>): Promise<unknown> => {
  try {
    return await route.action(post(fields));
  } catch (thrown) {
    return thrown;
  }
};

beforeEach(() => {
  vi.clearAllMocks();
  context.actor = STAFF;
  shopClock.readShopTimeZone.mockResolvedValue(null);
  context.db.shopSettings.findUnique.mockResolvedValue({
    subscriptionActive: true,
  });
  listSyncedLocations.mockResolvedValue(
    LOADER_DATA.locations.map((l) => ({ ...l, countryCode: null })),
  );
  isInventoryWriteEnabled.mockReturnValue(false);
  service.listAdjustments.mockResolvedValue([]);
  ownReasons.listOwnAdjustmentReasons.mockResolvedValue([]);
});

describe("Adjustments page action", () => {
  it("refuses every stock-changing intent when no staff member is signed in", async () => {
    context.actor = null;

    for (const intent of ["submit", "resume", "reverse"]) {
      expect(
        await route.action(post({ ...FORM, intent, operationId: "op-1" })),
      ).toEqual({ error: STAFF_REQUIRED_MESSAGE });
    }
    expect(service.submitAdjustment).not.toHaveBeenCalled();
    expect(service.resumeAdjustment).not.toHaveBeenCalled();
    expect(service.reverseAdjustment).not.toHaveBeenCalled();
  });

  it("refuses an intent it does not know", async () => {
    expect(await route.action(post({ intent: "delete" }))).toEqual({
      error: "That action is not available.",
    });
    expect(await route.action(post({}))).toEqual({
      error: "That action is not available.",
    });
  });

  it("hands the form to the service with the signed-in staff member", async () => {
    service.submitAdjustment.mockResolvedValue({
      ok: true,
      operationId: "op-1",
      changedLineCount: 2,
      alreadySubmitted: false,
    });

    const { actionData, html } = await submitAndRender(FORM);

    expect(service.submitAdjustment).toHaveBeenCalledWith(
      context.db,
      context.admin,
      STAFF,
      {
        submissionId: SUBMISSION,
        locationId: LOCATION,
        reason: "damaged",
        mode: "ADJUST",
        note: "Dropped a case",
        linesText: "RED-75, -3\nWHT-75, 4",
      },
    );
    expect(actionData).toEqual({
      ok: true,
      notice: "Adjustment applied to 2 items in Shopify.",
    });
    expect(html).toContain('tone="success"');
    expect(html).toContain("Adjustment applied to 2 items in Shopify.");
  });

  it.each([
    [
      { operationId: "op-1", changedLineCount: 1, alreadySubmitted: false },
      "Adjustment applied to 1 item in Shopify.",
    ],
    [
      { operationId: null, changedLineCount: 0, alreadySubmitted: false },
      "Every quantity already matched Shopify. Nothing was changed.",
    ],
    [
      { operationId: "op-1", changedLineCount: 2, alreadySubmitted: true },
      "This adjustment was already recorded. Nothing more was sent to Shopify.",
    ],
  ])("confirms %j", async (result, notice) => {
    service.submitAdjustment.mockResolvedValue({ ok: true, ...result });

    expect(await route.action(post(FORM))).toEqual({ ok: true, notice });
  });

  it("shows which lines were wrong and keeps what was typed when nothing was recorded", async () => {
    service.submitAdjustment.mockResolvedValue(
      refused({
        details: ["Line 2: no variant has the SKU or barcode WHT-75."],
      }),
    );

    const { actionData, html } = await submitAndRender(FORM);

    expect(actionData).toMatchObject({
      error: "Some lines could not be matched. Nothing was changed.",
      values: {
        locationId: LOCATION,
        mode: "ADJUST",
        reason: "damaged",
        note: "Dropped a case",
        lines: "RED-75, -3\nWHT-75, 4",
      },
    });
    expect(html).toContain('heading="Adjustment issue"');
    expect(html).toContain("Line 2: no variant has the SKU or barcode WHT-75.");
    expect(html).toContain('value="RED-75, -3\nWHT-75, 4"');
    expect(html).toContain('value="Dropped a case"');
  });

  it("puts the selects back on what was chosen, and starts a fresh form on the first options", async () => {
    service.submitAdjustment.mockResolvedValue(refused());

    const { html } = await submitAndRender({
      ...FORM,
      reason: "shrinkage",
      mode: "SET",
    });

    expect(html).toMatch(/<s-option value="shrinkage" selected[^>]*>/);
    expect(html).toMatch(/<s-option value="SET" selected[^>]*>/);
    expect(html.match(/<s-option[^>]* selected/g)).toHaveLength(3);
    // A Polaris select starts on its first option when none is marked.
    expect(render()).not.toMatch(/<s-option[^>]* selected/);
  });

  it("does not hand the lines back once the adjustment is in the ledger", async () => {
    service.submitAdjustment.mockResolvedValue(
      refused({
        error: "Shopify did not accept 1 of 2 changes. The others are applied.",
        recorded: true,
        problems: [
          {
            shopifyVariantId: "gid://shopify/ProductVariant/2",
            title: "White wine",
            message: "The item is not stocked at the location.",
          },
        ],
      }),
    );

    const { actionData, html } = await submitAndRender(FORM);

    expect(actionData).toMatchObject({ values: undefined });
    expect(html).toContain(
      "White wine: The item is not stocked at the location.",
    );
    expect(html).not.toContain("RED-75, -3");
    expect(html).not.toContain('value="Dropped a case"');
  });

  it("treats a missing or oversized hidden field as absent rather than passing it on", async () => {
    service.submitAdjustment.mockResolvedValue(refused());

    await route.action(
      post({ intent: "submit", submissionId: "x".repeat(192), lines: "A,1" }),
    );

    expect(service.submitAdjustment.mock.calls[0][3]).toEqual({
      submissionId: null,
      locationId: null,
      reason: "",
      mode: "",
      note: "",
      linesText: "A,1",
    });
  });

  it("finishes an unfinished adjustment by its ID", async () => {
    service.resumeAdjustment.mockResolvedValue({
      ok: true,
      operationId: "op-1",
      changedLineCount: 2,
      alreadySubmitted: true,
    });

    expect(
      await route.action(post({ intent: "resume", operationId: "op-1" })),
    ).toEqual({ ok: true, notice: "Shopify has now confirmed every change." });
    expect(service.resumeAdjustment).toHaveBeenCalledWith(
      context.db,
      context.admin,
      "op-1",
    );
  });

  it("reverses an adjustment with the note and the signed-in staff member", async () => {
    service.reverseAdjustment.mockResolvedValue({
      ok: true,
      operationId: "op-2",
      changedLineCount: 1,
      alreadySubmitted: false,
    });

    expect(
      await route.action(
        post({ intent: "reverse", operationId: "op-1", note: "Wrong shelf" }),
      ),
    ).toEqual({
      ok: true,
      notice: "Adjustment reversed. Its changes are undone in Shopify.",
    });
    expect(service.reverseAdjustment).toHaveBeenCalledWith(
      context.db,
      context.admin,
      STAFF,
      { operationId: "op-1", note: "Wrong shelf" },
    );
  });

  it("says so when the adjustment was already reversed", async () => {
    service.reverseAdjustment.mockResolvedValue({
      ok: true,
      operationId: "op-2",
      changedLineCount: 1,
      alreadySubmitted: true,
    });

    expect(
      await route.action(post({ intent: "reverse", operationId: "op-1" })),
    ).toEqual({
      ok: true,
      notice:
        "This adjustment was already reversed. Nothing more was sent to Shopify.",
    });
  });

  it.each(["resume", "reverse"])(
    "refuses %s without an adjustment ID",
    async (intent) => {
      expect(await route.action(post({ intent }))).toEqual({
        error: "Adjustment not found",
      });
      expect(service.resumeAdjustment).not.toHaveBeenCalled();
      expect(service.reverseAdjustment).not.toHaveBeenCalled();
    },
  );

  it("shows why a reversal or a finish was refused", async () => {
    service.reverseAdjustment.mockResolvedValue(
      refused({ error: "Only applied inventory changes can be reversed." }),
    );

    const actionData = await route.action(
      post({ intent: "reverse", operationId: "op-1" }),
    );

    expect(actionData).toEqual({
      error: "Only applied inventory changes can be reversed.",
      details: [],
      problems: [],
    });
  });
});

describe("Adjustments page loader", () => {
  it("issues a fresh submission ID for every page load", async () => {
    const first = await route.loader(get("/app/adjustments"));
    const second = await route.loader(get("/app/adjustments"));

    expect(first.submissionId).toMatch(UUID);
    expect(second.submissionId).toMatch(UUID);
    expect(second.submissionId).not.toBe(first.submissionId);
  });

  it("hands the page the shop's own reasons", async () => {
    const reasons = [
      { id: "r1", name: "Staff purchase", shopifyReason: "other" },
    ];
    ownReasons.listOwnAdjustmentReasons.mockResolvedValue(reasons);

    const data = await route.loader(get("/app/adjustments"));

    expect(ownReasons.listOwnAdjustmentReasons).toHaveBeenCalledWith(
      context.db,
    );
    expect(data.ownReasons).toEqual(reasons);
  });

  it("hands over every stored location, not only the first 50", async () => {
    const stored = Array.from({ length: 51 }, (_, n) => ({
      id: `gid://shopify/Location/${n + 1}`,
      name: `Place ${n + 1}`,
      isActive: true,
      countryCode: null,
    }));
    listSyncedLocations.mockResolvedValue(stored);

    const { locations } = await route.loader(get("/app/adjustments"));

    expect(locations).toHaveLength(51);
    expect(locations.at(-1)).toEqual({
      id: "gid://shopify/Location/51",
      name: "Place 51",
      isActive: true,
    });
  });

  it("reports whether adjustments are switched on", async () => {
    expect((await route.loader(get("/app/adjustments"))).writesEnabled).toBe(
      false,
    );
    isInventoryWriteEnabled.mockReturnValue(true);
    expect((await route.loader(get("/app/adjustments"))).writesEnabled).toBe(
      true,
    );
    expect(isInventoryWriteEnabled).toHaveBeenCalledWith("adjustmentWrites");
  });

  it("reads the period and the page position from the URL", async () => {
    const data = await route.loader(
      get(
        "/app/adjustments?from=2026-11-01&to=2026-11-30&after=2026-11-11T21:40:05.123Z~op-9",
      ),
    );

    expect(service.listAdjustments).toHaveBeenCalledWith(context.db, {
      from: new Date("2026-11-01T00:00:00.000Z"),
      to: new Date("2026-11-30T23:59:59.999Z"),
      after: {
        createdAt: new Date("2026-11-11T21:40:05.123Z"),
        operationId: "op-9",
      },
      take: 26,
    });
    expect(data.filter).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("offers an older page only when there is one", async () => {
    const entries = Array.from({ length: 26 }, (_, i) =>
      entry({
        operationId: `op-${i}`,
        createdAt: new Date(Date.UTC(2026, 10, 11, 12, 0, 59 - i)),
      }),
    );
    service.listAdjustments.mockResolvedValue(entries);

    const full = await route.loader(get("/app/adjustments"));

    expect(full.history).toHaveLength(25);
    expect(full.olderCursor).toBe("2026-11-11T12:00:35.000Z~op-24");

    service.listAdjustments.mockResolvedValue(entries.slice(0, 25));
    expect(
      (await route.loader(get("/app/adjustments"))).olderCursor,
    ).toBeNull();
  });
});

describe("Adjustments page", () => {
  it("warns up front when adjustments are switched off, without naming environment variables", () => {
    const off = render({ writesEnabled: false });
    expect(off).toContain('heading="Adjustments are switched off"');
    expect(off).not.toMatch(/FEATURE_/);
    // The form still shows, but its button cannot be pressed.
    expect(off).toMatch(
      /<s-button[^>]*type="submit"[^>]*disabled[^>]*>Apply adjustment/,
    );
    expect(render({ writesEnabled: true })).not.toMatch(
      /<s-button[^>]*disabled[^>]*>Apply adjustment/,
    );

    expect(render({ writesEnabled: true })).not.toContain(
      "Adjustments are switched off",
    );
  });

  it("renders the form with the submission ID, every reason and both modes", () => {
    const html = render();

    expect(html).toContain(`name="submissionId" value="${SUBMISSION}"`);
    for (const label of [
      "Correction",
      "Recount",
      "Damaged",
      "Theft or loss",
      "Received stock",
      "Returned to stock",
      "Promotion or donation",
      "Other",
      "Add or remove units",
      "Set the available quantity",
      "Shop floor",
    ]) {
      expect(html).toContain(label);
    }
  });

  it("lists the shop's own reasons after the built-in ones and links to where they are managed", () => {
    const html = render({
      ownReasons: [
        { id: "r1", name: "Sent to photo studio", shopifyReason: "other" },
        { id: "r2", name: "Staff purchase", shopifyReason: "promotion" },
      ],
    });

    expect(html).toContain('value="own:r1"');
    expect(html).toContain("Sent to photo studio");
    expect(html).toContain('value="own:r2"');
    expect(html.indexOf("Other")).toBeLessThan(
      html.indexOf("Sent to photo studio"),
    );
    expect(html).toContain('href="/app/adjustments/reasons"');
  });

  it("puts the Reason select back on one of the shop's own reasons after a refused adjustment", () => {
    const html = render(
      {
        ownReasons: [
          { id: "r1", name: "Staff purchase", shopifyReason: "other" },
        ],
      },
      {
        error: "Some lines could not be matched.",
        values: { ...FORM, reason: "own:r1" },
      },
    );

    expect(html).toMatch(/<s-option value="own:r1" selected="[^"]*">/);
  });

  it("shows an adjustment under the name the merchant gave its reason, with the Shopify reason beside it", () => {
    const html = render({
      history: [
        entry({ reasonLabel: "Sent to photo studio", reason: "other" }),
      ],
    });

    expect(html).toContain("Sent to photo studio");
    expect(html).toContain("In Shopify: Other");
    // A built-in reason needs no second name.
    expect(render({ history: [entry()] })).not.toContain("In Shopify:");
  });

  it("offers only active locations in the form but still names a deactivated one in the history", () => {
    const html = render({
      locations: [
        { id: LOCATION, name: "Shop floor", isActive: true },
        { id: "gid://shopify/Location/12", name: "Old depot", isActive: false },
      ],
      history: [entry({ locationId: "gid://shopify/Location/12" })],
    });

    expect(html).toContain("Shop floor");
    expect(html.match(/Old depot/g)).toHaveLength(1);
    expect(html).not.toMatch(/<s-option[^>]*>Old depot/);
  });

  it("explains what to do when the shop has no locations instead of showing a form", () => {
    const html = render({ locations: [] });

    expect(html).toContain("No Shopify locations were found");
    expect(html).not.toContain('name="submissionId"');
  });

  it("says so when there is no history yet, or none in the chosen period", () => {
    expect(render()).toContain("No adjustments have been recorded yet.");
    expect(render({ filter: { from: "2026-11-01", to: "" } })).toContain(
      "No adjustments were recorded between these dates.",
    );
  });

  it("shows an applied adjustment with its reason, staff member, lines and the reverse control", () => {
    const html = render({ history: [entry()] });

    expect(html).toContain("Damaged");
    expect(html).toContain("Applied");
    expect(html).toContain("2026-11-11 21:40 UTC");
    expect(html).toContain("Shop floor");
    expect(html).toContain("Staff ID 42");
    expect(html).toContain("Dropped a case");
    expect(html).toContain("Red wine");
    expect(html).toContain("RED-75");
    expect(html).toContain("-3");
    expect(html).toContain("Reverse this adjustment");
    expect(html).not.toContain("Finish applying");
  });

  it("offers to finish an unfinished adjustment and not to reverse it", () => {
    const html = render({
      history: [
        entry({
          status: "RETRY_PENDING",
          canReverse: false,
          canResume: true,
          lines: [{ ...entry().lines[0], status: "IN_FLIGHT", delta: 4 }],
        }),
      ],
    });

    expect(html).toContain("Not finished");
    expect(html).toContain("Waiting for Shopify to confirm");
    expect(html).toContain("+4");
    expect(html).toContain("Finish applying");
    expect(html).toContain('name="operationId" value="op-1"');
    expect(html).not.toContain("Reverse this adjustment");
  });

  it("says so when Shopify did not report the quantity after an applied change", () => {
    const applied = render({
      history: [
        entry({
          lines: [{ ...entry().lines[0], quantityAfterChange: null }],
        }),
      ],
    });
    expect(applied).toContain("Not reported by Shopify");

    const reported = render({ history: [entry()] });
    expect(reported).not.toContain("Not reported by Shopify");
    expect(reported).toContain("<s-table-cell>7</s-table-cell>");

    // A change that was not applied has no quantity after it.
    for (const status of ["FAILED", "IN_FLIGHT", "PENDING"] as const) {
      const html = render({
        history: [
          entry({
            status: "PARTIALLY_APPLIED",
            lines: [{ ...entry().lines[0], status, quantityAfterChange: null }],
          }),
        ],
      });
      expect(html, status).not.toContain("Not reported by Shopify");
    }
  });

  it("shows Shopify's reason on a refused line and marks a reversed adjustment", () => {
    const html = render({
      history: [
        entry({
          status: "PARTIALLY_APPLIED",
          canReverse: false,
          reversedByOperationId: "op-2",
          lines: [
            {
              ...entry().lines[0],
              status: "FAILED",
              quantityAfterChange: null,
              errorMessage: "The item is not stocked at the location.",
            },
          ],
        }),
        entry({ operationId: "op-2", kind: "REVERSAL", canReverse: false }),
      ],
    });

    expect(html).toContain("Partly applied");
    expect(html).toContain(
      "Refused by Shopify: The item is not stocked at the location.",
    );
    expect(html).toContain("Reversed");
    expect(html).toContain("Reversal");
  });

  it("escapes notes and titles that came from the merchant or Shopify", () => {
    const html = render({
      history: [
        entry({
          note: "<script>alert(1)</script>",
          lines: [{ ...entry().lines[0], title: "<img src=x onerror=1>" }],
        }),
      ],
    });

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
  });

  it("carries the chosen period into the report link and the older-page link", () => {
    const html = render({
      history: [entry()],
      filter: { from: "2026-11-01", to: "2026-11-30" },
      olderCursor: "2026-11-11T21:40:05.123Z~op-1",
    });

    expect(html).toContain(
      'href="/app/adjustments/export?from=2026-11-01&amp;to=2026-11-30"',
    );
    expect(html).toContain(
      'href="/app/adjustments?after=2026-11-11T21%3A40%3A05.123Z%7Eop-1&amp;from=2026-11-01&amp;to=2026-11-30"',
    );
    expect(render()).toContain('href="/app/adjustments/export"');
  });
});

describe("adjustment report export", () => {
  it("writes one row per line as a private CSV download", async () => {
    service.listAdjustmentsForExport.mockResolvedValue({
      truncated: false,
      entries: [
        entry({
          operationId: "op-2",
          kind: "REVERSAL",
          reason: "correction",
          note: null,
          staffId: "77",
          reversesOperationId: "op-1",
          lines: [{ ...entry().lines[0], delta: 3, quantityAfterChange: 10 }],
        }),
        entry({
          lines: [
            entry().lines[0],
            {
              title: "White wine",
              sku: null,
              delta: 4,
              status: "FAILED",
              quantityAfterChange: null,
              errorMessage: "The item is not stocked at the location.",
            },
          ],
        }),
      ],
    });

    const response = (await exportLoader(
      get("/app/adjustments/export?from=2026-11-01&to=2026-11-30"),
    )) as Response;

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="adjustments-2026-11-01-to-2026-11-30.csv"',
    );
    expect(service.listAdjustmentsForExport).toHaveBeenCalledWith(context.db, {
      from: new Date("2026-11-01T00:00:00.000Z"),
      to: new Date("2026-11-30T23:59:59.999Z"),
    });
    expect((await response.text()).split("\r\n")).toEqual([
      "Recorded at (UTC),Type,Status,Reason,Shopify reason,Location,Staff ID,Item,SKU,Change,Available after,Line result,Shopify message,Note,Adjustment ID,Reverses adjustment ID",
      "2026-11-11T21:40:05.123Z,Reversal,Applied,Correction,Correction,Shop floor,77,Red wine,RED-75,3,10,Applied,,,op-2,op-1",
      "2026-11-11T21:40:05.123Z,Adjustment,Applied,Damaged,Damaged,Shop floor,42,Red wine,RED-75,-3,7,Applied,,Dropped a case,op-1,",
      "2026-11-11T21:40:05.123Z,Adjustment,Applied,Damaged,Damaged,Shop floor,42,White wine,,4,,Refused by Shopify,The item is not stocked at the location.,Dropped a case,op-1,",
      "",
    ]);
  });

  it("writes the merchant's own reason name and the Shopify reason in separate columns", async () => {
    service.listAdjustmentsForExport.mockResolvedValue({
      truncated: false,
      entries: [
        entry({ reasonLabel: "Sent to photo studio", reason: "other" }),
      ],
    });

    const response = (await exportLoader(
      get("/app/adjustments/export"),
    )) as Response;

    expect((await response.text()).split("\r\n")[1]).toBe(
      "2026-11-11T21:40:05.123Z,Adjustment,Applied,Sent to photo studio,Other,Shop floor,42,Red wine,RED-75,-3,7,Applied,,Dropped a case,op-1,",
    );
  });

  it("neutralizes a reason name a spreadsheet would run as a formula", async () => {
    service.listAdjustmentsForExport.mockResolvedValue({
      truncated: false,
      entries: [entry({ reasonLabel: "=HYPERLINK(1)", reason: "other" })],
    });

    const response = (await exportLoader(
      get("/app/adjustments/export"),
    )) as Response;

    expect(await response.text()).toContain(",'=HYPERLINK(1),Other,");
  });

  it("neutralizes text a spreadsheet would run as a formula", async () => {
    service.listAdjustmentsForExport.mockResolvedValue({
      truncated: false,
      entries: [
        entry({
          note: '=HYPERLINK("http://evil.example")',
          lines: [
            {
              ...entry().lines[0],
              title: "@SUM(A1)",
              sku: "+cmd|' /C calc'!A0",
            },
          ],
        }),
      ],
    });

    const csv = await (
      (await exportLoader(get("/app/adjustments/export"))) as Response
    ).text();

    expect(csv).toContain(",'@SUM(A1),");
    expect(csv).toContain("'+cmd|' /C calc'!A0");
    expect(csv).toContain('"\'=HYPERLINK(""http://evil.example"")"');
    // The signed change itself stays a number.
    expect(csv).toContain(",-3,7,");
  });

  it("names the file by today's date when no period is chosen and keeps unknown locations by ID", async () => {
    service.listAdjustmentsForExport.mockResolvedValue({
      truncated: false,
      entries: [entry({ locationId: "gid://shopify/Location/99" })],
    });

    const response = (await exportLoader(
      get("/app/adjustments/export"),
    )) as Response;

    expect(response.headers.get("Content-Disposition")).toMatch(
      /^attachment; filename="adjustments-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(await response.text()).toContain("gid://shopify/Location/99");
  });

  it("refuses to hand over part of a period as if it were all of it", async () => {
    service.listAdjustmentsForExport.mockResolvedValue({
      truncated: true,
      entries: [entry()],
    });

    const response = (await exportLoader(
      get("/app/adjustments/export"),
    )) as Response;

    expect(response.status).toBe(422);
    expect(response.headers.get("Content-Type")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).toContain(
      "more than 2,000 adjustments. Choose a shorter period",
    );
  });
});

describe("Adjustments without an active plan", () => {
  const PLAN_BANNER =
    'heading="An active ProPo plan is needed to make changes"';

  /** The buttons that change stock, and the one that only filters the history. */
  function submitButtons(html: string) {
    const buttons = html.match(/<s-button[^>]*type="submit"[^>]*>/g) ?? [];
    return {
      changes: buttons.filter((button) => button.includes('variant="primary"')),
      periodFilter: buttons.filter((button) =>
        button.includes('variant="secondary"'),
      ),
    };
  }

  for (const snapshot of [{ subscriptionActive: false }, null]) {
    it(`refuses a new adjustment and a reversal with 403 when the plan snapshot is ${JSON.stringify(snapshot)}`, async () => {
      context.db.shopSettings.findUnique.mockResolvedValue(snapshot);

      // "Resume" and no step at all are not the finishing step.
      for (const intent of ["submit", "reverse", "Resume", ""]) {
        const refusal = await attempt({ ...FORM, intent, operationId: "op-1" });
        expect(refusal, intent).toBeInstanceOf(Response);
        expect((refusal as Response).status, intent).toBe(403);
      }

      expect(service.submitAdjustment).not.toHaveBeenCalled();
      expect(service.resumeAdjustment).not.toHaveBeenCalled();
      expect(service.reverseAdjustment).not.toHaveBeenCalled();
    });

    it(`still finishes applying an adjustment that stopped partway when the plan snapshot is ${JSON.stringify(snapshot)}`, async () => {
      context.db.shopSettings.findUnique.mockResolvedValue(snapshot);
      service.resumeAdjustment.mockResolvedValue({ ok: true });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});

      expect(
        await attempt({ ...FORM, intent: "resume", operationId: "op-1" }),
      ).toEqual({
        ok: true,
        notice: "Shopify has now confirmed every change.",
      });

      expect(service.resumeAdjustment).toHaveBeenCalledTimes(1);
      expect(service.submitAdjustment).not.toHaveBeenCalled();
      expect(service.reverseAdjustment).not.toHaveBeenCalled();
      info.mockRestore();
    });
  }

  it("still shows the history, says why nothing new can be changed, and leaves only Finish applying open", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);
    isInventoryWriteEnabled.mockReturnValue(true);
    service.listAdjustments.mockResolvedValue([
      entry({ status: "RETRY_PENDING", canResume: true, canReverse: false }),
    ]);

    const data = await route.loader(get("/app/adjustments"));
    expect(data).toMatchObject({ planActive: false, writesEnabled: true });
    expect(service.listAdjustments).toHaveBeenCalledTimes(1);

    page.loaderData = data;
    page.actionData = undefined;
    const html = renderToStaticMarkup(createElement(route.default));

    expect(html).toContain(PLAN_BANNER);
    expect(html).toContain(
      "An adjustment that stopped partway can still be finished.",
    );
    expect(html).toContain('href="/app/billing"');
    expect(html).toContain("Red wine");
    const buttons = html.match(/<s-button[^>]*type="submit"[^>]*>[^<]*/g) ?? [];
    const finish = buttons.filter((button) =>
      button.endsWith(">Finish applying"),
    );
    expect(finish).toHaveLength(1);
    expect(finish[0]).not.toContain("disabled");
    const { changes, periodFilter } = submitButtons(html);
    expect(changes).toHaveLength(2);
    expect(
      changes.filter((button) => button.includes('disabled="true"')),
    ).toHaveLength(1);
    expect(periodFilter).toHaveLength(1);
    expect(periodFilter[0]).not.toContain("disabled");
  });

  it("does not say an adjustment can be finished when none stopped partway", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);
    service.listAdjustments.mockResolvedValue([entry()]);

    page.loaderData = await route.loader(get("/app/adjustments"));
    page.actionData = undefined;
    const html = renderToStaticMarkup(createElement(route.default));

    expect(html).toContain(PLAN_BANNER);
    expect(html).not.toContain("can still be finished");
  });

  it("says the plan's end date has passed once the stored end has passed, from the loader to the page (R211-2)", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionEndsAt: new Date(Date.now() - 1_000),
    });
    service.listAdjustments.mockResolvedValue([]);

    const data = await route.loader(get("/app/adjustments"));
    expect(data).toMatchObject({ planActive: false, planEnded: true });

    page.loaderData = data;
    page.actionData = undefined;
    const html = renderToStaticMarkup(createElement(route.default));

    expect(html).toContain(
      'heading="Your ProPo plan&#x27;s end date has passed"',
    );
    expect(html).not.toContain(PLAN_BANNER);
  });

  it("offers a product search above the Items box and keeps the typed lines", () => {
    const html = render({
      locations: [{ id: LOCATION, name: "Main", isActive: true }],
    });
    const search = html.indexOf("Search by product name, SKU or barcode");
    const items = html.indexOf('name="lines"');

    expect(search).toBeGreaterThan(-1);
    expect(items).toBeGreaterThan(search);
    expect(html).toContain("One item per line: its SKU or barcode");
  });

  it("shows no plan banner and leaves the forms open while the plan is active", async () => {
    service.listAdjustments.mockResolvedValue([
      entry({ status: "RETRY_PENDING", canResume: true, canReverse: false }),
    ]);

    const data = await route.loader(get("/app/adjustments"));
    expect(data).toMatchObject({ planActive: true });

    // Adjustments themselves are switched on here, so only the plan decides.
    page.loaderData = { ...data, writesEnabled: true };
    page.actionData = undefined;
    const html = renderToStaticMarkup(createElement(route.default));

    expect(html).not.toContain(PLAN_BANNER);
    const { changes } = submitButtons(html);
    expect(changes).toHaveLength(2);
    for (const button of changes) {
      expect(button).not.toContain("disabled");
    }
  });

  it("does not hide a database failure behind the plan banner", async () => {
    context.db.shopSettings.findUnique.mockRejectedValue(
      new Error("connection lost"),
    );

    await expect(route.loader(get("/app/adjustments"))).rejects.toThrow(
      "connection lost",
    );
  });

  it("still downloads the adjustment report", async () => {
    context.db.shopSettings.findUnique.mockResolvedValue(null);
    service.listAdjustmentsForExport.mockResolvedValue({
      entries: [entry()],
      truncated: false,
    });

    const response = (await exportLoader(
      get("/app/adjustments/export"),
    )) as Response;

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("RED-75");
    expect(context.db.shopSettings.findUnique).not.toHaveBeenCalled();
  });
});

describe("Adjustments for a shop over its plan's limits (owner decisions 4 and 5)", () => {
  // Essentials includes one location; this shop has two.
  beforeEach(() => {
    forgetPlanLimitCountsForTests();
    context.db.shopSettings.findUnique.mockResolvedValue({
      subscriptionActive: true,
      subscriptionPlan: "essentials",
      subscriptionEndsAt: null,
    });
    usage.countActiveLocations.mockResolvedValue(2);
    usage.countActiveVariants.mockResolvedValue(10);
  });

  it("refuses a new adjustment and a reversal, and says the shop is over its limits (R232-5)", async () => {
    for (const intent of ["submit", "reverse"]) {
      const refusal = await attempt({ ...FORM, intent, operationId: "op-1" });
      expect(refusal, intent).toBeInstanceOf(Response);
      expect((refusal as Response).status, intent).toBe(403);
      expect(
        (refusal as Response).headers.get(PLAN_REFUSAL_HEADER),
        intent,
      ).toBe("over_limit");
    }

    expect(service.submitAdjustment).not.toHaveBeenCalled();
    expect(service.reverseAdjustment).not.toHaveBeenCalled();
  });

  it("still finishes applying an adjustment that stopped partway, without counting the limits (R232-5)", async () => {
    service.resumeAdjustment.mockResolvedValue({ ok: true });

    expect(
      await attempt({ ...FORM, intent: "resume", operationId: "op-1" }),
    ).toEqual({ ok: true, notice: "Shopify has now confirmed every change." });

    expect(service.resumeAdjustment).toHaveBeenCalledTimes(1);
    expect(usage.countActiveLocations).not.toHaveBeenCalled();
    expect(usage.countActiveVariants).not.toHaveBeenCalled();
  });

  it("shows the over-limit banner, says what can still be finished, and leaves only Finish applying open (R232-6)", async () => {
    isInventoryWriteEnabled.mockReturnValue(true);
    service.listAdjustments.mockResolvedValue([
      entry({ status: "RETRY_PENDING", canResume: true, canReverse: false }),
    ]);

    const data = await route.loader(get("/app/adjustments"));
    expect(data).toMatchObject({ planActive: false, planEnded: false });

    page.loaderData = data;
    page.actionData = undefined;
    const html = renderToStaticMarkup(createElement(route.default));

    expect(html).toContain(
      'heading="This store is over its ProPo plan&#x27;s limits"',
    );
    expect(html).not.toContain(
      'heading="An active ProPo plan is needed to make changes"',
    );
    expect(html).toContain(
      "Adjustments can still be viewed and exported. An adjustment that stopped partway can still be finished.",
    );
    const buttons = html.match(/<s-button[^>]*type="submit"[^>]*>[^<]*/g) ?? [];
    const changes = buttons.filter((button) =>
      button.includes('variant="primary"'),
    );
    expect(changes).toHaveLength(2);
    for (const button of changes) {
      expect(button.includes('disabled="true"'), button).toBe(
        !button.endsWith(">Finish applying"),
      );
    }
  });
});

describe("Adjustment times on the shop's clock", () => {
  const TORONTO = "America/Toronto";

  beforeEach(() => {
    shopClock.readShopTimeZone.mockResolvedValue(TORONTO);
  });

  it("reads the zone of the shop the request is signed in to", async () => {
    const data = await route.loader(get("/app/adjustments"));

    expect(shopClock.readShopTimeZone).toHaveBeenCalledTimes(1);
    expect(shopClock.readShopTimeZone).toHaveBeenCalledWith(
      context.db.authority,
    );
    expect(data.timeZone).toBe(TORONTO);
  });

  it("takes the chosen period as whole days on the shop's clock", async () => {
    const data = await route.loader(
      get("/app/adjustments?from=2026-11-01&to=2026-11-30"),
    );

    // The clocks go back on 1 November, so the first day starts on summer time.
    expect(service.listAdjustments).toHaveBeenCalledWith(context.db, {
      from: new Date("2026-11-01T04:00:00.000Z"),
      to: new Date("2026-12-01T04:59:59.999Z"),
      after: null,
      take: 26,
    });
    expect(data.filter).toEqual({ from: "2026-11-01", to: "2026-11-30" });
  });

  it("shows when an adjustment was recorded on the shop's clock, and no longer marks the dates as UTC", () => {
    const html = render({ history: [entry()], timeZone: TORONTO });

    expect(html).toContain("Nov 11, 2026, 4:40 PM EST");
    expect(html).toMatch(/<s-date-field label="From" name="from"/);
    expect(html).toMatch(/<s-date-field label="To" name="to"/);
    expect(html).not.toContain("UTC");
  });

  it("marks the dates as UTC while the shop's zone is not known", () => {
    const html = render({ history: [entry()] });

    expect(html).toMatch(/<s-date-field label="From \(UTC\)" name="from"/);
    expect(html).toMatch(/<s-date-field label="To \(UTC\)" name="to"/);
  });

  it("writes the report for the same shop days, with times on the shop's clock under a heading that names it", async () => {
    service.listAdjustmentsForExport.mockResolvedValue({
      truncated: false,
      entries: [entry({ createdAt: new Date("2026-11-12T02:30:00.000Z") })],
    });

    const response = (await exportLoader(
      get("/app/adjustments/export?from=2026-11-01&to=2026-11-30"),
    )) as Response;
    const [head, row] = (await response.text()).split("\r\n");

    expect(shopClock.readShopTimeZone).toHaveBeenCalledWith(
      context.db.authority,
    );
    expect(service.listAdjustmentsForExport).toHaveBeenCalledWith(context.db, {
      from: new Date("2026-11-01T04:00:00.000Z"),
      to: new Date("2026-12-01T04:59:59.999Z"),
    });
    expect(response.headers.get("Content-Disposition")).toBe(
      'attachment; filename="adjustments-2026-11-01-to-2026-11-30.csv"',
    );
    expect(head).toMatch(/^Recorded at \(America\/Toronto\),Type,/);
    expect(row).toBe(
      "2026-11-11 21:30,Adjustment,Applied,Damaged,Damaged,Shop floor,42,Red wine,RED-75,-3,7,Applied,,Dropped a case,op-1,",
    );
  });

  describe("with no period chosen", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-11-12T02:30:00.000Z"));
      service.listAdjustmentsForExport.mockResolvedValue({
        truncated: false,
        entries: [entry()],
      });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const fileName = async () =>
      (
        (await exportLoader(get("/app/adjustments/export"))) as Response
      ).headers.get("Content-Disposition");

    it("names the report's file by today on the shop's clock", async () => {
      expect(await fileName()).toBe(
        'attachment; filename="adjustments-2026-11-11.csv"',
      );
    });

    it("names it by today in UTC while the shop's zone is not known", async () => {
      shopClock.readShopTimeZone.mockResolvedValue(null);

      expect(await fileName()).toBe(
        'attachment; filename="adjustments-2026-11-12.csv"',
      );
    });
  });
});
