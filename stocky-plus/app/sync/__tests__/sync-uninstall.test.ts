/**
 * F-PR4-03 — uninstall cancels DISPATCH_LEASED / RUNNING and always disables.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PrismaClient } from "@prisma/client";
import { Session } from "@shopify/shopify-api";
import { runAfterAuthTenantBootstrap } from "../../tenant/after-auth.server";
import { ingestAuthenticatedWebhook } from "../intake.server";
import {
  enqueueAfterAuthCatalogSync,
  enqueueOrderFactsSync,
} from "../../jobs/queue.server";
import { processUninstall } from "../uninstall.server";
import { reactivateShopAfterVerifiedReinstall } from "../reinstall.server";
import {
  getControlPlanePrisma,
  resetControlPlanePrismaForTests,
} from "../control-plane-db.server";
import {
  CANCELLABLE_DURABLE_JOB_STATES,
  assertCancellableTransitionCoverage,
  isLegalTransition,
} from "../state-machine.server";
import { resetTenantJobEnvelopeSecretCache } from "../../tenant/job-envelope.server";
import { forceCancellableStateForTests } from "./test-state-helpers";

const SHOP = "pr4-uninstall.myshopify.com";

describe("test:sync-uninstall", () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    process.env.STOCKY_ALLOW_CONTROL_PLANE_URL_FALLBACK = "1";
    process.env.TENANT_JOB_ENVELOPE_SECRET =
      process.env.TENANT_JOB_ENVELOPE_SECRET ??
      "test-only-tenant-job-envelope-secret-32b!!";
    resetTenantJobEnvelopeSecretCache();
    await resetControlPlanePrismaForTests();
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    await resetControlPlanePrismaForTests();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "DataIssue", "ReconciliationRun", "SyncHealth", "SyncCursor", "SyncRun",
        "JobReplay", "DeadLetter", "JobAttempt", "JobDispatch", "WebhookDelivery",
        "DurableJob", "DispatchReadyShop", "SyncApplicationReceipt", "Session"
      CASCADE
    `);
    await prisma.shop.deleteMany({ where: { myshopifyDomain: SHOP } });
    await prisma.shop.create({ data: { myshopifyDomain: SHOP } });
    await resetControlPlanePrismaForTests();
  });

  it("every cancellable state has a legal → CANCELLED edge", () => {
    assertCancellableTransitionCoverage();
    for (const state of CANCELLABLE_DURABLE_JOB_STATES) {
      expect(isLegalTransition(state, "CANCELLED")).toBe(true);
    }
  });

  for (const state of [
    "PENDING",
    "DISPATCH_LEASED",
    "ENQUEUED",
    "RUNNING",
    "RETRY_WAIT",
  ] as const) {
    it(`uninstall cancels ${state} and disables processing (F-PR4-03)`, async () => {
      const ingested = await ingestAuthenticatedWebhook({
        verifiedShop: SHOP,
        topic: "orders/create",
        webhookId: `wh-un-${state}`,
        apiVersion: "2026-07",
        payload: {
          id: 1,
          line_items: [{ variant_id: 1, quantity: 1, price: "1.00" }],
        },
      });
      await forceCancellableStateForTests(prisma, {
        durableJobId: ingested.job!.id,
        shopId: ingested.job!.shopId,
        target: state,
      });

      const result = await processUninstall({
        verifiedShop: SHOP,
        webhookId: `uninstall-${state}`,
        apiVersion: "2026-07",
        payload: { myshopify_domain: SHOP },
      });

      expect(result.cancelledJobs).toBeGreaterThanOrEqual(1);
      const shop = await prisma.shop.findUniqueOrThrow({
        where: { myshopifyDomain: SHOP },
      });
      expect(shop.processingEnabled).toBe(false);
      expect(shop.processingDisabledReason).toBe("UNINSTALLED");

      const job = await prisma.durableJob.findUniqueOrThrow({
        where: { id: ingested.job!.id },
      });
      expect(job.state).toBe("CANCELLED");
    });
  }

  it("duplicate uninstall is idempotent and keeps processing disabled", async () => {
    await processUninstall({
      verifiedShop: SHOP,
      webhookId: "uninstall-dup",
      apiVersion: "2026-07",
    });
    const second = await processUninstall({
      verifiedShop: SHOP,
      webhookId: "uninstall-dup",
      apiVersion: "2026-07",
    });
    expect(second.duplicate).toBe(true);
    const shop = await prisma.shop.findUniqueOrThrow({
      where: { myshopifyDomain: SHOP },
    });
    expect(shop.processingEnabled).toBe(false);
  });

  async function shopRow() {
    return prisma.shop.findUniqueOrThrow({ where: { myshopifyDomain: SHOP } });
  }

  /** Signing in makes a settings row; the shop cannot be deleted while it is there. */
  async function deleteSettings() {
    await prisma.shopSettings.deleteMany({ where: { shop: SHOP } });
  }

  // Issue #496: the uninstall cancelled the first jobs, but their keys were
  // still taken for that minute, so the reinstall got no sync and no import.
  it("a reinstall in the same minute gets a product sync and an order import of its own", async () => {
    const minuteStart = Math.floor(Date.now() / 60_000) * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(minuteStart);
    try {
      const install = async () => {
        const { tenant } = await runAfterAuthTenantBootstrap(
          new Session({
            id: `offline_${SHOP}`,
            shop: SHOP,
            state: "state",
            isOnline: false,
            accessToken: "fixture-access-token",
          }),
        );
        await enqueueAfterAuthCatalogSync(tenant);
        await enqueueOrderFactsSync(tenant, "install");
      };
      for (const visit of [1, 2, 3]) {
        await install();
        // The hook runs again within the minute: no second pair of jobs.
        await install();
        const open = await prisma.durableJob.findMany({
          where: { shop: { myshopifyDomain: SHOP }, state: { not: "CANCELLED" } },
          select: { jobType: true },
          orderBy: { jobType: "asc" },
        });
        expect(open.map((job) => job.jobType)).toEqual([
          "catalog-sync",
          "order-facts-sync",
        ]);
        await processUninstall({
          verifiedShop: SHOP,
          webhookId: `uninstall-same-minute-${visit}`,
          apiVersion: "2026-07",
        });
      }
    } finally {
      clock.mockRestore();
      await deleteSettings();
    }
  });

  // Attack round 8 (SEC-23): Shopify can deliver app/uninstalled late, or
  // again, after the merchant has installed the app again. Either used to
  // switch the running shop off, cancel its jobs and delete its sessions; a
  // shop nobody opened for the retention window was then erased.
  describe("an uninstall that reaches us after a reinstall", () => {
    async function queuedJob(webhookId: string) {
      const ingested = await ingestAuthenticatedWebhook({
        verifiedShop: SHOP,
        topic: "orders/create",
        webhookId,
        apiVersion: "2026-07",
        payload: {
          id: 7,
          line_items: [{ variant_id: 1, quantity: 1, price: "1.00" }],
        },
      });
      return ingested.job!;
    }

    async function storedSession() {
      await prisma.session.create({
        data: {
          id: `offline_${SHOP}`,
          shop: SHOP,
          state: "state",
          accessToken: "fixture-access-token",
        },
      });
    }

    it("the same delivery again leaves the reinstalled shop running", async () => {
      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-then-reinstall",
        apiVersion: "2026-07",
      });
      await reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP });
      const job = await queuedJob("wh-after-reinstall-1");
      await storedSession();

      const again = await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-then-reinstall",
        apiVersion: "2026-07",
      });

      expect(again.duplicate).toBe(true);
      expect(again.ignored).toBe(true);
      expect(again.ignoredBecause).toBe("repeated_delivery");
      expect(again.cancelledJobs).toBe(0);
      expect(again.sessionsDeleted).toBe(0);
      const shop = await shopRow();
      expect(shop.processingEnabled).toBe(true);
      expect(shop.processingDisabledReason).toBeNull();
      expect(
        (await prisma.durableJob.findUniqueOrThrow({ where: { id: job.id } }))
          .state,
      ).not.toBe("CANCELLED");
      expect(await prisma.session.count({ where: { shop: SHOP } })).toBe(1);
    });

    it("a first delivery that Shopify triggered before the reinstall is recorded and ignored", async () => {
      const uninstalledAt = new Date(Date.now() - 60_000);
      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-first",
        apiVersion: "2026-07",
      });
      await reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP });
      const job = await queuedJob("wh-after-reinstall-2");
      await storedSession();

      const late = await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-late-copy",
        apiVersion: "2026-07",
        triggeredAt: uninstalledAt.toISOString(),
      });

      expect(late.duplicate).toBe(false);
      expect(late.ignored).toBe(true);
      expect(late.ignoredBecause).toBe("before_reinstall");
      const shop = await shopRow();
      expect(shop.processingEnabled).toBe(true);
      expect(
        (await prisma.durableJob.findUniqueOrThrow({ where: { id: job.id } }))
          .state,
      ).not.toBe("CANCELLED");
      expect(await prisma.session.count({ where: { shop: SHOP } })).toBe(1);
      const delivery = await prisma.webhookDelivery.findUniqueOrThrow({
        where: { id: late.deliveryId },
      });
      expect(delivery.quarantineReason).toBe(
        "uninstall_before_current_install",
      );
    });

    it("an uninstall triggered after the reinstall still switches the shop off", async () => {
      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-first",
        apiVersion: "2026-07",
      });
      await reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP });
      await storedSession();

      const second = await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-second",
        apiVersion: "2026-07",
        triggeredAt: new Date(Date.now() + 1_000).toISOString(),
      });

      expect(second.ignored).toBe(false);
      expect(second.ignoredBecause).toBeNull();
      const shop = await shopRow();
      expect(shop.processingEnabled).toBe(false);
      expect(shop.processingDisabledReason).toBe("UNINSTALLED");
      expect(await prisma.session.count({ where: { shop: SHOP } })).toBe(0);
    });

    it.each([undefined, null, "", "not-a-date"])(
      "an uninstall with no usable trigger time (%s) switches the shop off",
      async (triggeredAt) => {
        await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-first",
          apiVersion: "2026-07",
        });
        await reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP });

        const second = await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-no-time",
          apiVersion: "2026-07",
          triggeredAt,
        });

        expect(second.ignored).toBe(false);
        expect((await shopRow()).processingEnabled).toBe(false);
      },
    );

    // The row's creation time is not proof of an install (a webhook for a
    // shop that never opened the app can create the row), so only a verified
    // reinstall makes an older uninstall out of date.
    it("with no reinstall on record, an old trigger time still switches the shop off", async () => {
      const result = await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-old-trigger",
        apiVersion: "2026-07",
        triggeredAt: new Date(Date.now() - 3_600_000).toISOString(),
      });

      expect(result.ignored).toBe(false);
      expect((await shopRow()).processingEnabled).toBe(false);
    });

    // Attack round 10 (OPEN-17 (a)): the first uninstall never reached us,
    // so the shop was never switched off and no reinstall is on record. What
    // is on record is the authorization Shopify verified when the merchant
    // opened the app after installing it again.
    describe("when the first uninstall never arrived and the merchant installed again", () => {
      const AUTHORIZED_AT = new Date("2026-12-16T12:00:00.000Z");
      const secondsBefore = (seconds: number) =>
        new Date(AUTHORIZED_AT.getTime() - seconds * 1_000).toISOString();

      async function authorized(at = AUTHORIZED_AT) {
        const result = await reactivateShopAfterVerifiedReinstall({
          verifiedDomain: SHOP,
          authorizedAt: at,
        });
        expect(result.reactivated).toBe(false);
      }

      it("the late copy is recorded and ignored, and the shop keeps running", async () => {
        await authorized();
        const job = await queuedJob("wh-never-switched-off");
        await storedSession();

        const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
        const late = await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-lost-then-late",
          apiVersion: "2026-07",
          triggeredAt: secondsBefore(3_600),
        });

        expect(late.ignored).toBe(true);
        // Reviewer note N2 on #226: the log names what made it out of date.
        expect(late.ignoredBecause).toBe("before_authorization");
        try {
          expect(warnings).toHaveBeenCalledWith(
            `Ignored an out-of-date app/uninstalled delivery for ${SHOP}: the shop is installed (before_authorization; triggered at ${secondsBefore(3_600)})`,
          );
        } finally {
          warnings.mockRestore();
        }
        expect(late.cancelledJobs).toBe(0);
        expect(late.sessionsDeleted).toBe(0);
        const shop = await shopRow();
        expect(shop.processingEnabled).toBe(true);
        expect(shop.uninstalledAt).toBeNull();
        expect(shop.reinstalledAt).toBeNull();
        expect(shop.lastAuthorizedAt).toEqual(AUTHORIZED_AT);
        expect(
          (await prisma.durableJob.findUniqueOrThrow({ where: { id: job.id } }))
            .state,
        ).not.toBe("CANCELLED");
        expect(await prisma.session.count({ where: { shop: SHOP } })).toBe(1);
        const delivery = await prisma.webhookDelivery.findUniqueOrThrow({
          where: { id: late.deliveryId },
        });
        expect(delivery.quarantineReason).toBe(
          "uninstall_before_current_install",
        );
      });

      it("an uninstall triggered after the authorization switches the shop off", async () => {
        await authorized();
        await storedSession();

        const real = await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-after-authorization",
          apiVersion: "2026-07",
          triggeredAt: new Date(AUTHORIZED_AT.getTime() + 1_000).toISOString(),
        });

        expect(real.ignored).toBe(false);
        const shop = await shopRow();
        expect(shop.processingEnabled).toBe(false);
        expect(shop.processingDisabledReason).toBe("UNINSTALLED");
        expect(await prisma.session.count({ where: { shop: SHOP } })).toBe(0);
      });

      // The two clocks may differ: only an uninstall older by more than the
      // allowance (five seconds) counts as older than the authorization.
      it.each([
        { seconds: 4, ignored: false },
        { seconds: 6, ignored: true },
      ])(
        "an uninstall triggered $seconds s before the authorization: ignored $ignored",
        async ({ seconds, ignored }) => {
          await authorized();

          const result = await processUninstall({
            verifiedShop: SHOP,
            webhookId: `uninstall-${seconds}s-before`,
            apiVersion: "2026-07",
            triggeredAt: secondsBefore(seconds),
          });

          expect(result.ignored).toBe(ignored);
          expect((await shopRow()).processingEnabled).toBe(ignored);
        },
      );

      it.each([undefined, "not-a-date"])(
        "an uninstall with no usable trigger time (%s) switches the shop off",
        async (triggeredAt) => {
          await authorized();

          const result = await processUninstall({
            verifiedShop: SHOP,
            webhookId: "uninstall-no-time-after-authorization",
            apiVersion: "2026-07",
            triggeredAt,
          });

          expect(result.ignored).toBe(false);
          expect((await shopRow()).processingEnabled).toBe(false);
        },
      );

      it("the later of the reinstall and the authorization decides", async () => {
        // Switched off and on again a moment ago, and an authorization from
        // long before: an uninstall between the two is out of date.
        await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-first",
          apiVersion: "2026-07",
        });
        await reactivateShopAfterVerifiedReinstall({
          verifiedDomain: SHOP,
          authorizedAt: AUTHORIZED_AT,
        });
        const shop = await shopRow();
        expect(shop.reinstalledAt!.getTime()).toBeGreaterThan(
          shop.lastAuthorizedAt!.getTime(),
        );

        const late = await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-between",
          apiVersion: "2026-07",
          triggeredAt: new Date(
            shop.reinstalledAt!.getTime() - 60_000,
          ).toISOString(),
        });

        expect(late.ignored).toBe(true);
        expect(late.ignoredBecause).toBe("before_reinstall");
        expect((await shopRow()).processingEnabled).toBe(true);
      });

      it("the authorization time only moves forward", async () => {
        await authorized();
        await authorized(new Date(AUTHORIZED_AT.getTime() - 3_600_000));
        expect((await shopRow()).lastAuthorizedAt).toEqual(AUTHORIZED_AT);

        const later = new Date(AUTHORIZED_AT.getTime() + 60_000);
        await authorized(later);
        expect((await shopRow()).lastAuthorizedAt).toEqual(later);
      });

      it("the sign-in step notes the authorization on a shop that was never switched off", async () => {
        const before = Date.now();
        try {
          const result = await runAfterAuthTenantBootstrap(
            new Session({
              id: `offline_${SHOP}`,
              shop: SHOP,
              state: "state",
              isOnline: false,
            }),
          );
          expect(result.reactivated).toBe(false);
          const shop = await shopRow();
          expect(shop.reinstalledAt).toBeNull();
          expect(shop.lastAuthorizedAt!.getTime()).toBeGreaterThanOrEqual(
            before,
          );
          expect(shop.lastAuthorizedAt!.getTime()).toBeLessThanOrEqual(
            Date.now(),
          );

          const late = await processUninstall({
            verifiedShop: SHOP,
            webhookId: "uninstall-late-after-sign-in",
            apiVersion: "2026-07",
            triggeredAt: new Date(before - 60_000).toISOString(),
          });
          expect(late.ignored).toBe(true);
          expect((await shopRow()).processingEnabled).toBe(true);
        } finally {
          await deleteSettings();
        }
      });

      it("uses the time of the call when the caller gives none", async () => {
        const before = Date.now();
        await reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP });
        expect(
          (await shopRow()).lastAuthorizedAt!.getTime(),
        ).toBeGreaterThanOrEqual(before);
      });

      // A shop on operator hold can be installed. Recorded as uninstalled by
      // a late copy, the retention sweep would erase it after the retention
      // period although the app is installed.
      it("a held shop that is installed is not recorded as uninstalled by the late copy, but is by a later uninstall", async () => {
        await prisma.shop.update({
          where: { myshopifyDomain: SHOP },
          data: {
            processingEnabled: false,
            processingDisabledReason: "MANUAL",
          },
        });
        await expect(
          reactivateShopAfterVerifiedReinstall({
            verifiedDomain: SHOP,
            authorizedAt: AUTHORIZED_AT,
          }),
        ).rejects.toMatchObject({ code: "reinstall_denied" });
        expect((await shopRow()).lastAuthorizedAt).toEqual(AUTHORIZED_AT);

        await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-late-on-held",
          apiVersion: "2026-07",
          triggeredAt: secondsBefore(3_600),
        });
        let shop = await shopRow();
        expect(shop.processingDisabledReason).toBe("MANUAL");
        expect(shop.uninstalledAt).toBeNull();

        await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-real-on-held",
          apiVersion: "2026-07",
          triggeredAt: new Date(AUTHORIZED_AT.getTime() + 60_000).toISOString(),
        });
        shop = await shopRow();
        expect(shop.processingDisabledReason).toBe("MANUAL");
        expect(shop.uninstalledAt).not.toBeNull();
      });

      // Reviewer note N1 on #226: the write of the time must never stand in
      // the way of switching a reinstalled shop back on.
      it("a reinstalled shop is switched on even when the authorization time cannot be written", async () => {
        await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-before-failing-write",
          apiVersion: "2026-07",
        });
        const errors = vi.spyOn(console, "error").mockImplementation(() => {});
        // Only the first write fails: that is the one for the time.
        const shops = getControlPlanePrisma().shop;
        const realUpdateMany = shops.updateMany.bind(shops) as (
          args: unknown,
        ) => Promise<unknown>;
        let failed = false;
        const failOnce = (args: unknown) => {
          if (failed) return realUpdateMany(args);
          failed = true;
          return Promise.reject(new Error("permission denied for table Shop"));
        };
        const write = vi
          .spyOn(shops, "updateMany")
          .mockImplementation(failOnce as unknown as typeof shops.updateMany);
        try {
          const result = await reactivateShopAfterVerifiedReinstall({
            verifiedDomain: SHOP,
            authorizedAt: AUTHORIZED_AT,
          });

          expect(result.reactivated).toBe(true);
          expect(errors).toHaveBeenCalledWith(
            "Could not record the verified authorization time:",
            "Error: permission denied for table Shop",
          );
        } finally {
          write.mockRestore();
          errors.mockRestore();
        }
        const shop = await shopRow();
        expect(shop.processingEnabled).toBe(true);
        expect(shop.lastAuthorizedAt).toBeNull();
        expect(shop.reinstalledAt).not.toBeNull();
      });

      it("a shop that is being erased gets no authorization time", async () => {
        await prisma.shop.update({
          where: { myshopifyDomain: SHOP },
          data: {
            processingEnabled: false,
            processingDisabledReason: "REDACTED",
          },
        });

        await expect(
          reactivateShopAfterVerifiedReinstall({
            verifiedDomain: SHOP,
            authorizedAt: AUTHORIZED_AT,
          }),
        ).rejects.toMatchObject({ code: "reinstall_denied" });

        const shop = await shopRow();
        expect(shop.lastAuthorizedAt).toBeNull();
        expect(shop.processingDisabledReason).toBe("REDACTED");
      });
    });
  });

  // An uninstall used to overwrite whatever had switched the shop off.
  describe("an uninstall for a shop that is already switched off", () => {
    it.each(["MANUAL", "REDACTED"] as const)(
      "keeps a %s shop as it is",
      async (reason) => {
        const disabledAt = new Date(Date.now() - 86_400_000);
        await prisma.shop.update({
          where: { myshopifyDomain: SHOP },
          data: {
            processingEnabled: false,
            processingDisabledReason: reason,
            processingDisabledAt: disabledAt,
          },
        });

        const result = await processUninstall({
          verifiedShop: SHOP,
          webhookId: `uninstall-on-${reason}`,
          apiVersion: "2026-07",
        });

        expect(result.ignored).toBe(false);
        const shop = await shopRow();
        expect(shop.processingEnabled).toBe(false);
        expect(shop.processingDisabledReason).toBe(reason);
        expect(shop.processingDisabledAt?.getTime()).toBe(disabledAt.getTime());
        await expect(
          reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP }),
        ).rejects.toMatchObject({ code: "reinstall_denied" });
      },
    );

    it("a reinstall clears the uninstall time, and a later uninstall on a held shop records its own", async () => {
      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-first",
        apiVersion: "2026-07",
      });
      await reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP });
      expect((await shopRow()).uninstalledAt).toBeNull();

      // An operator hold while installed, then the merchant uninstalls.
      await prisma.shop.update({
        where: { myshopifyDomain: SHOP },
        data: { processingEnabled: false, processingDisabledReason: "MANUAL" },
      });
      const before = Date.now();
      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-while-held",
        apiVersion: "2026-07",
      });

      const shop = await shopRow();
      expect(shop.processingDisabledReason).toBe("MANUAL");
      expect(shop.uninstalledAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(shop.uninstalledAt!.getTime()).toBeGreaterThan(
        shop.reinstalledAt!.getTime(),
      );
    });

    // Attack round 9 (SEC-25): the reinstall of a shop on operator hold is
    // refused, and used to leave the old uninstall time on the row. The
    // retention sweep then erased the data of an installed shop.
    describe("a shop on operator hold that is installed again", () => {
      async function heldThenUninstalled(webhookId: string) {
        await prisma.shop.update({
          where: { myshopifyDomain: SHOP },
          data: {
            processingEnabled: false,
            processingDisabledReason: "MANUAL",
          },
        });
        await processUninstall({
          verifiedShop: SHOP,
          webhookId,
          apiVersion: "2026-07",
        });
        expect((await shopRow()).uninstalledAt).not.toBeNull();
      }

      async function reinstallRefused() {
        await expect(
          reactivateShopAfterVerifiedReinstall({ verifiedDomain: SHOP }),
        ).rejects.toMatchObject({ code: "reinstall_denied" });
      }

      it("stays on hold, and is no longer recorded as uninstalled", async () => {
        await heldThenUninstalled("uninstall-while-held");
        const before = Date.now();

        await reinstallRefused();

        const shop = await shopRow();
        expect(shop.processingEnabled).toBe(false);
        expect(shop.processingDisabledReason).toBe("MANUAL");
        expect(shop.uninstalledAt).toBeNull();
        expect(shop.reinstalledAt!.getTime()).toBeGreaterThanOrEqual(before);
      });

      it("gets no reinstall time when it was never uninstalled", async () => {
        await prisma.shop.update({
          where: { myshopifyDomain: SHOP },
          data: {
            processingEnabled: false,
            processingDisabledReason: "MANUAL",
          },
        });

        await reinstallRefused();

        const shop = await shopRow();
        expect(shop.processingDisabledReason).toBe("MANUAL");
        expect(shop.uninstalledAt).toBeNull();
        expect(shop.reinstalledAt).toBeNull();
      });

      it("is not recorded as uninstalled again by the same delivery, or by one triggered before the reinstall", async () => {
        const uninstalledAt = new Date();
        await heldThenUninstalled("uninstall-while-held");
        await new Promise((resolve) => setTimeout(resolve, 20));
        await reinstallRefused();

        const again = await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-while-held",
          apiVersion: "2026-07",
        });
        expect(again.duplicate).toBe(true);
        expect((await shopRow()).uninstalledAt).toBeNull();

        await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-late-copy",
          apiVersion: "2026-07",
          triggeredAt: new Date(uninstalledAt.getTime() - 60_000).toISOString(),
        });
        const shop = await shopRow();
        expect(shop.uninstalledAt).toBeNull();
        expect(shop.processingDisabledReason).toBe("MANUAL");
      });

      it("is recorded as uninstalled by a later uninstall", async () => {
        await heldThenUninstalled("uninstall-while-held");
        await reinstallRefused();
        const reinstalledAt = (await shopRow()).reinstalledAt!;

        await processUninstall({
          verifiedShop: SHOP,
          webhookId: "uninstall-second",
          apiVersion: "2026-07",
          triggeredAt: new Date(reinstalledAt.getTime() + 1_000).toISOString(),
        });

        const shop = await shopRow();
        expect(shop.processingDisabledReason).toBe("MANUAL");
        expect(shop.uninstalledAt!.getTime()).toBeGreaterThanOrEqual(
          reinstalledAt.getTime(),
        );
      });
    });

    it("an uninstall time from an earlier install is replaced on a shop that is off", async () => {
      const day = 24 * 60 * 60_000;
      await prisma.shop.update({
        where: { myshopifyDomain: SHOP },
        data: {
          processingEnabled: false,
          processingDisabledReason: "MANUAL",
          uninstalledAt: new Date(Date.now() - 90 * day),
          reinstalledAt: new Date(Date.now() - 60 * day),
        },
      });
      const before = Date.now();

      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-stale-time",
        apiVersion: "2026-07",
      });

      expect((await shopRow()).uninstalledAt!.getTime()).toBeGreaterThanOrEqual(
        before,
      );
    });

    it("does not move the uninstall time of a shop already uninstalled", async () => {
      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-first",
        apiVersion: "2026-07",
      });
      const first = await shopRow();

      await new Promise((resolve) => setTimeout(resolve, 20));
      await processUninstall({
        verifiedShop: SHOP,
        webhookId: "uninstall-other-id",
        apiVersion: "2026-07",
      });

      const second = await shopRow();
      expect(second.processingDisabledReason).toBe("UNINSTALLED");
      expect(second.uninstalledAt?.getTime()).toBe(
        first.uninstalledAt?.getTime(),
      );
    });
  });

  it("mixed states cancel in one uninstall transaction", async () => {
    for (const [i, state] of (
      ["PENDING", "DISPATCH_LEASED", "ENQUEUED", "RETRY_WAIT"] as const
    ).entries()) {
      const r = await ingestAuthenticatedWebhook({
        verifiedShop: SHOP,
        topic: "orders/create",
        webhookId: `wh-mix-${i}`,
        apiVersion: "2026-07",
        payload: {
          id: i,
          line_items: [{ variant_id: 1, quantity: 1, price: "1.00" }],
        },
      });
      await forceCancellableStateForTests(prisma, {
        durableJobId: r.job!.id,
        shopId: r.job!.shopId,
        target: state,
      });
    }
    const result = await processUninstall({
      verifiedShop: SHOP,
      webhookId: "uninstall-mix",
      apiVersion: "2026-07",
    });
    expect(result.cancelledJobs).toBe(4);
    const remaining = await prisma.durableJob.count({
      where: {
        shopId: result.shopId,
        state: { in: [...CANCELLABLE_DURABLE_JOB_STATES] },
      },
    });
    expect(remaining).toBe(0);
  });
});
