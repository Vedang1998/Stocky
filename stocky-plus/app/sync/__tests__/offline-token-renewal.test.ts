/**
 * #371 on PostgreSQL: the lock that keeps a store's token renewals apart is
 * shared by every process, lets go when its holder stops, and the renewed
 * tokens are written encrypted and only over the tokens that were read.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { PrismaClient } from "@prisma/client";
import { Session } from "@shopify/shopify-api";
import {
  createSessionTokenCipher,
  isSealedSessionToken,
} from "../../lib/session-tokens/cipher.server";
import {
  OfflineTokenRenewalError,
  RENEWAL_LOCK_BUSY,
  createOfflineTokenKeeper,
  type OfflineTokenKeeper,
  type RenewalAnswer,
} from "../../lib/session-tokens/offline-token-renewal.server";
import { createRenewalPauseStore } from "../../lib/session-tokens/renewal-pause-store.server";

type Bootstrap = typeof import("../../tenant/bootstrap.server");

// A refusal is remembered in Redis for a minute, so each run has its own stores.
const RUN = randomBytes(4).toString("hex");
const SHOP = `token-renewal-a-${RUN}.myshopify.com`;
const OTHER_SHOP = `token-renewal-b-${RUN}.myshopify.com`;
const SHOPS = [SHOP, OTHER_SHOP];
const OLD_ACCESS = "fixture-access-old-integration_0123456789abcdef";
const OLD_REFRESH = "fixture-refresh-old-integration_0123456789abcdef";
const NEW_ACCESS = "fixture-access-new-integration_0123456789abcdef";
const NEW_REFRESH = "fixture-refresh-new-integration_0123456789abcdef";
const HOLDER = fileURLToPath(
  new URL("./fixtures/hold-renewal-lock.ts", import.meta.url),
);

const RENEWED: RenewalAnswer = {
  kind: "renewed",
  tokens: {
    accessToken: NEW_ACCESS,
    refreshToken: NEW_REFRESH,
    expiresInSeconds: 3600,
    refreshTokenExpiresInSeconds: 90 * 24 * 3600,
    scope: "read_products,read_inventory",
  },
};

function expiredSession(shop: string): Session {
  return new Session({
    id: `offline_${shop}`,
    shop,
    state: "",
    isOnline: false,
    scope: "read_products,read_inventory",
    accessToken: OLD_ACCESS,
    refreshToken: OLD_REFRESH,
    expires: new Date(Date.now() - 60_000),
    refreshTokenExpires: new Date(Date.now() + 60 * 24 * 3600 * 1000),
  });
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("renewing a store's access token on PostgreSQL (#371)", () => {
  const KEY = randomBytes(32).toString("base64");
  const cipher = createSessionTokenCipher(KEY);
  let prisma: PrismaClient;
  let bootstrap: Bootstrap;
  let renewals: string[];
  let answer: (shop: string) => Promise<RenewalAnswer> | RenewalAnswer;
  let children: ChildProcess[];

  /** One process: its own memory of running renewals and of refusals. */
  function process_(): OfflineTokenKeeper {
    return createOfflineTokenKeeper({
      load: (shop) =>
        bootstrap.shopifySessionStorage.loadSession(`offline_${shop}`),
      withLock: bootstrap.withOfflineSessionRenewalLock,
      renew: async (shop) => {
        renewals.push(shop);
        return answer(shop);
      },
      pauses: createRenewalPauseStore(async () => null),
      warn: () => {},
    });
  }

  beforeAll(async () => {
    process.env.SESSION_TOKEN_ENCRYPTION_KEY = KEY;
    bootstrap = await import("../../tenant/bootstrap.server");
    prisma = new PrismaClient();
  });

  afterAll(async () => {
    await prisma.session.deleteMany({ where: { shop: { in: SHOPS } } });
    await prisma.$disconnect();
    delete process.env.SESSION_TOKEN_ENCRYPTION_KEY;
  });

  beforeEach(async () => {
    renewals = [];
    answer = () => RENEWED;
    children = [];
    await prisma.session.deleteMany({ where: { shop: { in: SHOPS } } });
    for (const shop of SHOPS) {
      await bootstrap.shopifySessionStorage.storeSession(expiredSession(shop));
    }
  });

  afterEach(() => {
    for (const child of children) child.kill("SIGKILL");
    vi.unstubAllGlobals();
  });

  it("renews once for ten jobs in two processes, and stores the new tokens encrypted", async () => {
    // Long enough for the second process to find the lock taken.
    answer = async () => {
      await pause(300);
      return RENEWED;
    };
    const worker = process_();
    const web = process_();

    await Promise.all([
      ...Array.from({ length: 5 }, () => worker.requireUsableToken(SHOP)),
      ...Array.from({ length: 5 }, () => web.requireUsableToken(SHOP)),
    ]);

    expect(renewals).toEqual([SHOP]);
    const session = await bootstrap.shopifySessionStorage.loadSession(
      `offline_${SHOP}`,
    );
    expect(session?.accessToken).toBe(NEW_ACCESS);
    expect(session?.refreshToken).toBe(NEW_REFRESH);
    expect(session?.scope).toBe("read_products,read_inventory");
    expect(session?.isExpired(55 * 60_000)).toBe(false);
    const row = await prisma.session.findUniqueOrThrow({
      where: { id: `offline_${SHOP}` },
    });
    expect(isSealedSessionToken(row.accessToken)).toBe(true);
    expect(isSealedSessionToken(row.refreshToken!)).toBe(true);
    expect(cipher.open(row.id, "accessToken", row.accessToken)).toBe(
      NEW_ACCESS,
    );
    expect(cipher.open(row.id, "refreshToken", row.refreshToken!)).toBe(
      NEW_REFRESH,
    );
    expect(row.refreshTokenExpires!.getTime()).toBeGreaterThan(
      Date.now() + 89 * 24 * 3600 * 1000,
    );
  });

  it("lets a second store renew while the first store's renewal is still under way", async () => {
    const firstStore = gate();
    answer = async (shop) => {
      if (shop === SHOP) await firstStore.opened;
      return RENEWED;
    };
    const worker = process_();

    const slow = worker.requireUsableToken(SHOP);
    await process_().requireUsableToken(OTHER_SHOP);

    expect(
      (
        await bootstrap.shopifySessionStorage.loadSession(
          `offline_${OTHER_SHOP}`,
        )
      )?.accessToken,
    ).toBe(NEW_ACCESS);
    expect(
      (await bootstrap.shopifySessionStorage.loadSession(`offline_${SHOP}`))
        ?.accessToken,
    ).toBe(OLD_ACCESS);
    firstStore.open();
    await slow;
    expect(renewals.sort()).toEqual([OTHER_SHOP, SHOP].sort());
  });

  it("takes over when the process that renews is killed halfway", async () => {
    const holder = spawn(process.execPath, ["--import", "tsx", HOLDER, SHOP], {
      env: process.env,
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(holder);
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("holding")) resolve();
      });
      holder.on("exit", (code) =>
        reject(new Error(`lock holder exited early with ${code}`)),
      );
    });

    expect(
      await bootstrap.withOfflineSessionRenewalLock(SHOP, async () => "in"),
    ).toBe(RENEWAL_LOCK_BUSY);
    const waiting = process_().requireUsableToken(SHOP);
    await pause(1_000);
    expect(renewals).toEqual([]);

    holder.removeAllListeners("exit");
    holder.kill("SIGKILL");
    await waiting;

    expect(renewals).toEqual([SHOP]);
    expect(
      (await bootstrap.shopifySessionStorage.loadSession(`offline_${SHOP}`))
        ?.accessToken,
    ).toBe(NEW_ACCESS);
  });

  it("takes over when the process that renews freezes and can no longer let go by itself", async () => {
    const holder = spawn(
      process.execPath,
      ["--import", "tsx", HOLDER, SHOP, "1000"],
      { env: process.env, stdio: ["ignore", "pipe", "inherit"] },
    );
    children.push(holder);
    await new Promise<void>((resolve, reject) => {
      holder.stdout!.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("holding")) resolve();
      });
      holder.on("exit", (code) =>
        reject(new Error(`lock holder exited early with ${code}`)),
      );
    });
    holder.removeAllListeners("exit");
    // Frozen, with its database connection open: only the database can end
    // the transaction that holds the lock.
    holder.kill("SIGSTOP");
    expect(
      await bootstrap.withOfflineSessionRenewalLock(SHOP, async () => "in"),
    ).toBe(RENEWAL_LOCK_BUSY);

    const started = Date.now();
    await process_().requireUsableToken(SHOP, 10_000);

    expect(Date.now() - started).toBeLessThan(6_000);
    expect(renewals).toEqual([SHOP]);
    expect(
      (await bootstrap.shopifySessionStorage.loadSession(`offline_${SHOP}`))
        ?.accessToken,
    ).toBe(NEW_ACCESS);
  });

  it("lets the next one in when a holder overruns its time, and the late holder stores nothing", async () => {
    const late = bootstrap.withOfflineSessionRenewalLock(
      SHOP,
      async (slot) => {
        await pause(1_500);
        return slot.replace(
          new Session({
            ...slot.session!.toObject(),
            accessToken: "fixture-access-from-late-holder_0123456789",
            refreshToken: "fixture-refresh-from-late-holder_0123456789",
          }),
        );
      },
      500,
    );
    late.catch(() => {});
    await pause(900);

    await process_().requireUsableToken(SHOP);

    await expect(late).rejects.toThrow();
    expect(renewals).toEqual([SHOP]);
    expect(
      (await bootstrap.shopifySessionStorage.loadSession(`offline_${SHOP}`))
        ?.accessToken,
    ).toBe(NEW_ACCESS);
  });

  it("does not bring back a session that an uninstall deleted during the renewal", async () => {
    answer = async (shop) => {
      await bootstrap.deleteSessionsForShop(shop);
      return RENEWED;
    };

    await process_().requireUsableToken(SHOP);

    expect(await prisma.session.count({ where: { shop: SHOP } })).toBe(0);
  });

  it("keeps the tokens of a new sign-in that arrived during the renewal", async () => {
    const signedInAnew = new Session({
      ...expiredSession(SHOP).toObject(),
      accessToken: "fixture-access-signed-in-anew_0123456789abcdef",
      refreshToken: "fixture-refresh-signed-in-anew_0123456789abcdef",
      expires: new Date(Date.now() + 3600 * 1000),
    });
    answer = async () => {
      await bootstrap.shopifySessionStorage.storeSession(signedInAnew);
      return RENEWED;
    };

    await process_().requireUsableToken(SHOP);

    const session = await bootstrap.shopifySessionStorage.loadSession(
      `offline_${SHOP}`,
    );
    expect(session?.accessToken).toBe(signedInAnew.accessToken);
    expect(session?.refreshToken).toBe(signedInAnew.refreshToken);
    expect(renewals).toEqual([SHOP]);
  });

  describe("as the app is wired", () => {
    const tokenRequests: Array<{ url: string; body: Record<string, string> }> =
      [];

    function shopifyAnswers(respond: () => Response) {
      tokenRequests.length = 0;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: URL | string, init?: RequestInit) => {
          tokenRequests.push({
            url: String(url),
            body: JSON.parse(String(init?.body)),
          });
          return respond();
        }),
      );
    }

    beforeEach(() => {
      process.env.SHOPIFY_API_KEY = "fixture-client-id";
      process.env.SHOPIFY_API_SECRET = "fixture-client-secret_0123456789";
    });

    it("sends one renewal for ten jobs with the stored refresh token and the app's credentials", async () => {
      shopifyAnswers(
        () =>
          new Response(
            JSON.stringify({
              access_token: NEW_ACCESS,
              refresh_token: NEW_REFRESH,
              expires_in: 3600,
              refresh_token_expires_in: 7776000,
              scope: "read_products,read_inventory",
            }),
            { status: 200 },
          ),
      );

      await Promise.all(
        Array.from({ length: 10 }, () =>
          bootstrap.requireUsableOfflineToken(OTHER_SHOP),
        ),
      );

      expect(tokenRequests).toEqual([
        {
          url: `https://${OTHER_SHOP}/admin/oauth/access_token`,
          body: {
            client_id: "fixture-client-id",
            client_secret: "fixture-client-secret_0123456789",
            grant_type: "refresh_token",
            refresh_token: OLD_REFRESH,
          },
        },
      ]);
      expect(
        (
          await bootstrap.shopifySessionStorage.loadSession(
            `offline_${OTHER_SHOP}`,
          )
        )?.accessToken,
      ).toBe(NEW_ACCESS);
    });

    it("fails a job with a readable reason, free of tokens, when Shopify refuses for good", async () => {
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
      shopifyAnswers(
        () =>
          new Response(
            JSON.stringify({
              error: "invalid_request",
              error_description: `refresh token ${OLD_REFRESH} was revoked`,
            }),
            { status: 401 },
          ),
      );

      const errors = await Promise.all(
        Array.from({ length: 10 }, () =>
          bootstrap.requireUsableOfflineToken(SHOP).catch((e) => e),
        ),
      );

      expect(tokenRequests).toHaveLength(1);
      const reason = `Shopify no longer renews the access token for ${SHOP} (401 invalid_request); it works again once the store opens ProPo`;
      for (const error of errors) {
        expect(error).toBeInstanceOf(OfflineTokenRenewalError);
        expect(error.message).toBe(reason);
      }
      expect(warnings.mock.calls).toEqual([[reason]]);
      expect(
        (await bootstrap.shopifySessionStorage.loadSession(`offline_${SHOP}`))
          ?.accessToken,
      ).toBe(OLD_ACCESS);
      warnings.mockRestore();
    });
  });
});
