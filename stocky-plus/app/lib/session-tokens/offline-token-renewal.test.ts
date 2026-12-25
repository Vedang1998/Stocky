/**
 * #371: one renewal of a store's access token at a time, a refusal by Shopify
 * is waited out, and the reason is readable and free of tokens.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { Session } from "@shopify/shopify-api";
import {
  LEAVE_TO_LIBRARY_MS,
  OfflineTokenRenewalError,
  RENEWAL_LOCK_BUSY,
  RENEWAL_WAIT_MS,
  REQUEST_RENEWAL_WAIT_MS,
  RENEW_AHEAD_MS,
  createOfflineTokenKeeper,
  requestOfflineTokenRenewal,
  type OfflineTokenKeeper,
  type OfflineTokenKeeperDeps,
  type RenewalAnswer,
  type RenewalPause,
} from "./offline-token-renewal.server";

const SHOP = "renewal-a.myshopify.com";
const OTHER_SHOP = "renewal-b.myshopify.com";
const OLD_ACCESS = "fixture-access-old_0123456789abcdef";
const OLD_REFRESH = "fixture-refresh-old_0123456789abcdef";
const NEW_ACCESS = "fixture-access-new_0123456789abcdef";
const NEW_REFRESH = "fixture-refresh-new_0123456789abcdef";
const START = Date.parse("2026-12-23T10:00:00.000Z");
const MINUTE = 60_000;

function offlineSession(shop: string, lifeMs: number): Session {
  return new Session({
    id: `offline_${shop}`,
    shop,
    state: "",
    isOnline: false,
    scope: "read_products,read_inventory",
    accessToken: OLD_ACCESS,
    refreshToken: OLD_REFRESH,
    expires: new Date(START + lifeMs),
    refreshTokenExpires: new Date(START + 90 * 24 * 60 * MINUTE),
  });
}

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

/**
 * Everything the processes of one app share: the stored sessions, the lock,
 * the remembered refusals, the clock, and Shopify. Each keeper made here
 * stands for one process: it has its own memory of running renewals.
 */
function world() {
  let time = START;
  let sleepers: Array<{ at: number; wake: () => void }> = [];
  let passing = false;

  /** Once everyone is waiting, moves the clock on to whoever wakes first. */
  function passTime() {
    if (passing) return;
    passing = true;
    setImmediate(() => {
      passing = false;
      if (sleepers.length === 0) return;
      time = Math.max(time, Math.min(...sleepers.map((sleeper) => sleeper.at)));
      const due = sleepers.filter((sleeper) => sleeper.at <= time);
      sleepers = sleepers.filter((sleeper) => sleeper.at > time);
      for (const sleeper of due) sleeper.wake();
      if (sleepers.length > 0) passTime();
    });
  }
  function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const sleeper = { at: time + ms, wake: resolve };
      sleepers.push(sleeper);
      signal?.addEventListener(
        "abort",
        () => {
          sleepers = sleepers.filter((other) => other !== sleeper);
        },
        { once: true },
      );
      passTime();
    });
  }
  const sessions = new Map<string, Session>();
  const locked = new Set<string>();
  const pauses = new Map<string, RenewalPause>();
  const renewals: Array<{ shop: string; refreshToken: string; at: number }> =
    [];
  const warnings: string[] = [];
  let answer: (
    shop: string,
    call: number,
  ) => Promise<RenewalAnswer> | RenewalAnswer = () => RENEWED;

  /** Session reads so far: a keeper that never waits reads without end. */
  let loads = 0;
  /** One pause read that is held back until the lock is next released. */
  let staleRead: {
    released: Promise<void>;
    release: () => void;
    taken: boolean;
  } | null = null;

  const deps: OfflineTokenKeeperDeps = {
    load: async (shop) => {
      loads += 1;
      // Such a keeper never lets a timer run, so no time limit would end it.
      if (loads > 5_000) {
        throw new Error("the keeper read the session 5,000 times without waiting");
      }
      return sessions.get(shop);
    },
    withLock: async (shop, work) => {
      if (locked.has(shop)) return RENEWAL_LOCK_BUSY;
      locked.add(shop);
      try {
        const read = sessions.get(shop);
        return await work({
          session: read,
          replace: async (next) => {
            if (sessions.get(shop) !== read) return false;
            sessions.set(shop, next);
            return true;
          },
        });
      } finally {
        locked.delete(shop);
        staleRead?.release();
      }
    },
    renew: async (shop, refreshToken) => {
      renewals.push({ shop, refreshToken, at: time });
      return answer(shop, renewals.length);
    },
    pauses: {
      get: async (shop) => {
        const found = pauses.get(shop) ?? null;
        if (staleRead && !staleRead.taken) {
          staleRead.taken = true;
          await staleRead.released;
        }
        return found;
      },
      set: async (shop, pause) => void pauses.set(shop, pause),
    },
    now: () => time,
    sleep,
    warn: (message) => void warnings.push(message),
  };

  return {
    sessions,
    renewals,
    warnings,
    process: (): OfflineTokenKeeper => createOfflineTokenKeeper(deps),
    /** A process that waits on real timers, as the app does. */
    processOnTimers: (): OfflineTokenKeeper =>
      createOfflineTokenKeeper({ ...deps, sleep: undefined }),
    answerWith(next: typeof answer) {
      answer = next;
    },
    /**
     * The next read of a pause answers what was true when it was asked, but
     * only once the store's lock has been released: a slow Redis read.
     */
    answerNextPauseReadLate() {
      const held = gate();
      staleRead = { released: held.opened, release: held.open, taken: false };
    },
    advance(ms: number) {
      time += ms;
    },
    now: () => time,
    /** Time that passes on the shared clock, for an answer that takes a while. */
    wait: (ms: number) => sleep(ms),
  };
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

describe("renewing a store's access token (#371)", () => {
  it("renews once for ten jobs that find the token expired, and all ten go on", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    const worker = w.process();

    await Promise.all(
      Array.from({ length: 10 }, () => worker.requireUsableToken(SHOP)),
    );

    expect(w.renewals).toHaveLength(1);
    expect(w.renewals[0].refreshToken).toBe(OLD_REFRESH);
    expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
    expect(w.sessions.get(SHOP)?.refreshToken).toBe(NEW_REFRESH);
    expect(w.sessions.get(SHOP)?.expires?.getTime()).toBe(START + 60 * MINUTE);
  });

  it("renews once when two processes find the token expired at the same moment", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    const shopify = gate();
    w.answerWith(async () => {
      await shopify.opened;
      return RENEWED;
    });
    const worker = w.process();
    const web = w.process();

    const waiting = Promise.all([
      ...Array.from({ length: 5 }, () => worker.requireUsableToken(SHOP)),
      ...Array.from({ length: 5 }, () => web.requireUsableToken(SHOP)),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    shopify.open();
    await waiting;

    expect(w.renewals).toHaveLength(1);
    expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
  });

  it("does not make one store wait for another store's renewal", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    w.sessions.set(OTHER_SHOP, offlineSession(OTHER_SHOP, -MINUTE));
    const slowShop = gate();
    w.answerWith(async (shop) => {
      if (shop === SHOP) await slowShop.opened;
      return RENEWED;
    });
    const worker = w.process();

    const slow = worker.requireUsableToken(SHOP);
    await worker.requireUsableToken(OTHER_SHOP);

    expect(w.sessions.get(OTHER_SHOP)?.accessToken).toBe(NEW_ACCESS);
    expect(w.sessions.get(SHOP)?.accessToken).toBe(OLD_ACCESS);
    slowShop.open();
    await slow;
    expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
  });

  it("leaves alone a token with enough life, one that never expires, and a store without a session", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, RENEW_AHEAD_MS + MINUTE));
    w.sessions.set(
      OTHER_SHOP,
      new Session({
        id: `offline_${OTHER_SHOP}`,
        shop: OTHER_SHOP,
        state: "",
        isOnline: false,
        accessToken: OLD_ACCESS,
      }),
    );
    const worker = w.process();

    await worker.requireUsableToken(SHOP);
    await worker.requireUsableToken(OTHER_SHOP);
    await worker.requireUsableToken("no-session.myshopify.com");

    expect(w.renewals).toHaveLength(0);
  });

  describe("when Shopify answers 429", () => {
    it("asks again only after Shopify's wait, and then every job goes on", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      w.answerWith((_shop, call) =>
        call === 1
          ? { kind: "throttled", status: 429, retryAfterMs: 30_000 }
          : RENEWED,
      );
      const worker = w.process();
      const web = w.process();

      await Promise.all([
        ...Array.from({ length: 5 }, () => worker.requireUsableToken(SHOP)),
        ...Array.from({ length: 5 }, () => web.requireUsableToken(SHOP)),
      ]);

      expect(w.renewals).toHaveLength(2);
      expect(w.renewals[1].at - w.renewals[0].at).toBeGreaterThanOrEqual(
        30_000,
      );
      expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
      expect(w.warnings).toEqual([
        `Shopify refused to renew the access token for ${SHOP} (429); trying again in 30 seconds`,
      ]);
    });

    it("does not ask again when another process was refused while this one was on its way to the lock", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      w.answerWith((_shop, call) =>
        call === 1
          ? { kind: "throttled", status: 429, retryAfterMs: 30_000 }
          : RENEWED,
      );
      // This process sees no pause, and reaches the lock only after the
      // other one has been refused and has let go of it.
      w.answerNextPauseReadLate();
      const late = w.process().requireUsableToken(SHOP);
      const refused = w.process().requireUsableToken(SHOP);

      await Promise.all([late, refused]);

      expect(w.renewals.map((renewal) => renewal.at - START)).toEqual([0, 30_000]);
      expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
    });

    it("lets jobs go on with a token that still has life, without asking again", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, LEAVE_TO_LIBRARY_MS + MINUTE));
      w.answerWith(() => ({
        kind: "throttled",
        status: 429,
        retryAfterMs: 30_000,
      }));
      const worker = w.process();

      await worker.requireUsableToken(SHOP);
      await worker.requireUsableToken(SHOP);
      await w.process().requireUsableToken(SHOP);

      expect(w.renewals).toHaveLength(1);
      expect(w.now()).toBe(START);
      expect(w.sessions.get(SHOP)?.accessToken).toBe(OLD_ACCESS);
    });

    it("fails the job with a readable reason when the wait is longer than the job may wait", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      w.answerWith(() => ({
        kind: "throttled",
        status: 429,
        retryAfterMs: 120_000,
      }));
      const worker = w.process();

      const error = await worker.requireUsableToken(SHOP).catch((e) => e);

      expect(error).toBeInstanceOf(OfflineTokenRenewalError);
      expect(error.code).toBe("offline_token_renewal_throttled");
      expect(error.permanent).toBe(false);
      expect(error.retryAfterMs).toBe(120_000);
      expect(error.message).toBe(
        `Shopify refused to renew the access token for ${SHOP} (429); trying again in 120 seconds`,
      );
      expect(w.renewals).toHaveLength(1);
      // The next job is told the same, with the time that is left, and
      // Shopify is not asked again.
      w.advance(60_000);
      const later = await worker.requireUsableToken(SHOP).catch((e) => e);
      expect(later.message).toBe(
        `Shopify refused to renew the access token for ${SHOP} (429); trying again in 60 seconds`,
      );
      expect(w.renewals).toHaveLength(1);
    });

    it("tells a POS request at once, while a job in the same process waits the refusal out", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      w.answerWith((_shop, call) =>
        call === 1
          ? { kind: "throttled", status: 429, retryAfterMs: 30_000 }
          : RENEWED,
      );
      const web = w.process();

      const job = web.requireUsableToken(SHOP);
      const request = await web
        .requireUsableToken(SHOP, REQUEST_RENEWAL_WAIT_MS)
        .catch((e) => e);

      expect(request).toBeInstanceOf(OfflineTokenRenewalError);
      expect(request.message).toBe(
        `Shopify refused to renew the access token for ${SHOP} (429); trying again in 30 seconds`,
      );
      expect(w.now()).toBe(START);
      await job;
      expect(w.now()).toBe(START + 30_000);
      expect(w.renewals).toHaveLength(2);
      // With the token renewed the next request goes straight on.
      await web.requireUsableToken(SHOP, REQUEST_RENEWAL_WAIT_MS);
      expect(w.renewals).toHaveLength(2);
    });
  });

  it("lets a POS request go on with the token that a job's renewal is fetching", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    const shopify = gate();
    w.answerWith(async () => {
      await shopify.opened;
      return RENEWED;
    });
    const web = w.process();

    const job = web.requireUsableToken(SHOP);
    const request = web.requireUsableToken(SHOP, REQUEST_RENEWAL_WAIT_MS);
    shopify.open();
    await Promise.all([job, request]);

    expect(w.renewals).toHaveLength(1);
    expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
  });

  it("asks less and less often while Shopify gives no answer, and fails the job with the reason", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    w.answerWith(() => ({
      kind: "unavailable",
      status: 503,
      detail: "server error",
    }));

    const error = await w
      .process()
      .requireUsableToken(SHOP)
      .catch((e) => e);

    expect(w.renewals.map((renewal) => renewal.at - START)).toEqual([
      0, 2_000, 6_000, 14_000, 30_000,
    ]);
    expect(error.code).toBe("offline_token_renewal_unavailable");
    expect(error.permanent).toBe(false);
    expect(error.message).toBe(
      `Shopify did not renew the access token for ${SHOP} (503); trying again in 30 seconds`,
    );
  });

  it("asks again shortly after Shopify gave no answer, within the same job", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    w.answerWith((_shop, call) =>
      call === 1
        ? { kind: "unavailable", status: null, detail: "no answer in time" }
        : RENEWED,
    );

    await w.process().requireUsableToken(SHOP);

    expect(w.renewals).toHaveLength(2);
    expect(w.renewals[1].refreshToken).toBe(OLD_REFRESH);
    expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
    expect(w.warnings).toEqual([
      `Shopify did not renew the access token for ${SHOP} (no answer in time); trying again in 2 seconds`,
    ]);
  });

  describe("when Shopify refuses for good", () => {
    it("fails every waiting job with the reason after one request, and does not ask for each job", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      w.answerWith(() => ({
        kind: "refused",
        status: 401,
        code: "invalid_request",
      }));
      const worker = w.process();
      const web = w.process();

      const results = await Promise.allSettled([
        ...Array.from({ length: 5 }, () => worker.requireUsableToken(SHOP)),
        ...Array.from({ length: 5 }, () => web.requireUsableToken(SHOP)),
      ]);

      expect(w.renewals).toHaveLength(1);
      for (const result of results) {
        expect(result.status).toBe("rejected");
        const error = (result as PromiseRejectedResult).reason;
        expect(error).toBeInstanceOf(OfflineTokenRenewalError);
        expect(error.permanent).toBe(true);
        expect(error.retryAfterMs).toBeNull();
        expect(error.message).toBe(
          `Shopify no longer renews the access token for ${SHOP} (401 invalid_request); it works again once the store opens ProPo`,
        );
      }
      expect(w.sessions.get(SHOP)?.accessToken).toBe(OLD_ACCESS);
    });

    it("asks at most once a minute while jobs keep coming", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      w.answerWith(() => ({
        kind: "refused",
        status: 401,
        code: "invalid_request",
      }));
      const worker = w.process();

      for (let job = 0; job < 7; job += 1) {
        await expect(worker.requireUsableToken(SHOP)).rejects.toThrow(
          OfflineTokenRenewalError,
        );
        w.advance(25_000);
      }

      // A job every 25 seconds for 150 seconds: asked at 0, 75 and 150.
      expect(w.renewals.map((renewal) => renewal.at - START)).toEqual([
        0, 75_000, 150_000,
      ]);
    });

    it("renews again after the store signed in anew", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      w.answerWith(() => ({
        kind: "refused",
        status: 401,
        code: "invalid_request",
      }));
      const worker = w.process();
      await expect(worker.requireUsableToken(SHOP)).rejects.toThrow();

      // The merchant opens the app: the library stores a new session.
      w.sessions.set(SHOP, offlineSession(SHOP, 60 * MINUTE));
      await worker.requireUsableToken(SHOP);

      expect(w.renewals).toHaveLength(1);
    });

    it("does not ask Shopify with a refresh token that has run out", async () => {
      const w = world();
      const session = offlineSession(SHOP, -MINUTE);
      session.refreshTokenExpires = new Date(START - MINUTE);
      w.sessions.set(SHOP, session);

      const error = await w
        .process()
        .requireUsableToken(SHOP)
        .catch((e) => e);

      expect(error.permanent).toBe(true);
      expect(error.message).toContain("(refresh_token_expired)");
      expect(w.renewals).toHaveLength(0);
    });
  });

  it("keeps a session that was replaced while Shopify answered, and does not fail the job", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    const signedInAnew = offlineSession(SHOP, 60 * MINUTE);
    signedInAnew.accessToken = "fixture-access-signed-in-anew_0123456789";
    w.answerWith(() => {
      w.sessions.set(SHOP, signedInAnew);
      return RENEWED;
    });

    await w.process().requireUsableToken(SHOP);

    expect(w.sessions.get(SHOP)).toBe(signedInAnew);
    expect(w.renewals).toHaveLength(1);
  });

  it("does not bring back a session that an uninstall deleted while Shopify answered", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    w.answerWith(() => {
      w.sessions.delete(SHOP);
      return RENEWED;
    });

    await w.process().requireUsableToken(SHOP);

    expect(w.sessions.has(SHOP)).toBe(false);
  });

  it("gives up with a readable reason when another process never finishes its renewal", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    const never = gate();
    w.answerWith(async () => {
      await never.opened;
      return RENEWED;
    });
    const stuck = w.process().requireUsableToken(SHOP);
    stuck.catch(() => {});
    await new Promise((resolve) => setImmediate(resolve));

    const error = await w
      .process()
      .requireUsableToken(SHOP)
      .catch((e) => e);

    expect(error).toBeInstanceOf(OfflineTokenRenewalError);
    expect(error.code).toBe("offline_token_renewal_busy");
    expect(error.message).toBe(
      `The access token for ${SHOP} was not renewed within 35 seconds: a renewal is still under way`,
    );
    expect(w.renewals).toHaveLength(1);
    never.open();
    await expect(stuck).rejects.toMatchObject({
      code: "offline_token_renewal_busy",
    });
  });

  describe("when Shopify is slow to answer a renewal", () => {
    const SLOW_MS = 8_000;

    function slowShopify(w: ReturnType<typeof world>) {
      w.answerWith(async () => {
        await w.wait(SLOW_MS);
        return RENEWED;
      });
    }

    it("keeps a POS request that started the renewal itself to its three seconds, and the renewal still finishes", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      slowShopify(w);
      const web = w.process();

      const error = await web
        .requireUsableToken(SHOP, REQUEST_RENEWAL_WAIT_MS)
        .catch((e) => e);

      expect(error).toBeInstanceOf(OfflineTokenRenewalError);
      expect(error.code).toBe("offline_token_renewal_busy");
      expect(error.message).toBe(
        `The access token for ${SHOP} was not renewed within 3 seconds: a renewal is still under way`,
      );
      expect(w.now() - START).toBe(REQUEST_RENEWAL_WAIT_MS);

      // The renewal was not given up: the next caller waits for the same one.
      await web.requireUsableToken(SHOP);
      expect(w.now() - START).toBe(SLOW_MS);
      expect(w.renewals).toHaveLength(1);
      expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
    });

    it("keeps a POS request that joined a job's renewal to its three seconds, while the job waits it out", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      slowShopify(w);
      const web = w.process();
      const ended: Array<{ who: string; after: number }> = [];

      const job = web
        .requireUsableToken(SHOP)
        .then(() => ended.push({ who: "job went on", after: w.now() - START }));
      const request = web
        .requireUsableToken(SHOP, REQUEST_RENEWAL_WAIT_MS)
        .catch((e: OfflineTokenRenewalError) =>
          ended.push({ who: e.code, after: w.now() - START }),
        );
      await Promise.all([job, request]);

      expect(ended).toEqual([
        { who: "offline_token_renewal_busy", after: REQUEST_RENEWAL_WAIT_MS },
        { who: "job went on", after: SLOW_MS },
      ]);
      expect(w.renewals).toHaveLength(1);
    });

    it("does not make anyone wait for the renewal of a token that still has eight minutes", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, 8 * MINUTE));
      slowShopify(w);
      const web = w.process();

      await web.requireUsableToken(SHOP, REQUEST_RENEWAL_WAIT_MS);
      await web.requireUsableToken(SHOP);

      expect(w.now()).toBe(START);
      expect(w.renewals).toHaveLength(1);
      expect(w.sessions.get(SHOP)?.accessToken).toBe(OLD_ACCESS);

      // It went on without them, and the new token is there when it is needed.
      await w.wait(SLOW_MS + 1);
      expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
      expect(w.renewals).toHaveLength(1);
    });

    it("keeps a job that started the renewal itself to its 35 seconds", async () => {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      const never = gate();
      w.answerWith(async () => {
        await never.opened;
        return RENEWED;
      });

      const error = await w
        .process()
        .requireUsableToken(SHOP)
        .catch((e) => e);

      expect(error.code).toBe("offline_token_renewal_busy");
      expect(w.now() - START).toBe(RENEWAL_WAIT_MS);
      never.open();
    });
  });

  it("stops waiting on time with the app's own timers, and leaves no timer behind after a renewal", async () => {
    vi.useFakeTimers();
    try {
      const w = world();
      w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
      const shopify = gate();
      w.answerWith(async () => {
        await shopify.opened;
        return RENEWED;
      });
      const web = w.processOnTimers();

      const request = web
        .requireUsableToken(SHOP, REQUEST_RENEWAL_WAIT_MS)
        .catch((e: OfflineTokenRenewalError) => e.code);
      await vi.advanceTimersByTimeAsync(REQUEST_RENEWAL_WAIT_MS - 1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await request).toBe("offline_token_renewal_busy");

      const job = web.requireUsableToken(SHOP);
      shopify.open();
      await job;
      expect(w.sessions.get(SHOP)?.accessToken).toBe(NEW_ACCESS);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a renewal that broke after its caller went on, without the error's own text", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, 8 * MINUTE));
    w.answerWith(async () => {
      throw new TypeError(`statement failed near ${OLD_REFRESH}`);
    });

    await w.process().requireUsableToken(SHOP);
    await new Promise((resolve) => setImmediate(resolve));

    expect(w.warnings).toEqual([
      `The renewal of the access token for ${SHOP} failed (TypeError)`,
    ]);
  });

  it("keeps to two renewals at a time in one process when Shopify does not answer for many stores", async () => {
    const w = world();
    const shops = Array.from(
      { length: 6 },
      (_, i) => `store-${i}.myshopify.com`,
    );
    // Four stores must renew now; two could still work with the token they have.
    shops.forEach((shop, i) =>
      w.sessions.set(shop, offlineSession(shop, i < 4 ? -MINUTE : 8 * MINUTE)),
    );
    const never = gate();
    w.answerWith(async () => {
      await never.opened;
      return RENEWED;
    });
    const worker = w.process();

    const jobs = shops.map((shop) =>
      worker.requireUsableToken(shop).then(
        () => "went on",
        (e: OfflineTokenRenewalError) => e.code,
      ),
    );
    const queued = await Promise.all(jobs.slice(2));

    expect(w.renewals.map((r) => r.shop)).toEqual(shops.slice(0, 2));
    expect(queued).toEqual([
      "offline_token_renewal_busy",
      "offline_token_renewal_busy",
      "went on",
      "went on",
    ]);
    // The two that renew wait no longer than the others.
    expect(await Promise.all(jobs.slice(0, 2))).toEqual([
      "offline_token_renewal_busy",
      "offline_token_renewal_busy",
    ]);
    expect(w.now() - START).toBe(RENEWAL_WAIT_MS);
    never.open();
    // With Shopify answering again every store renews, the first two without
    // a second request.
    await Promise.all(
      shops.slice(0, 4).map((shop) => worker.requireUsableToken(shop)),
    );
    expect(w.renewals.map((r) => r.shop)).toEqual(shops.slice(0, 4));
  });

  it("never puts a token in a reason or a log line", async () => {
    const w = world();
    w.sessions.set(SHOP, offlineSession(SHOP, -MINUTE));
    const answers: RenewalAnswer[] = [
      { kind: "throttled", status: 429, retryAfterMs: 120_000 },
      { kind: "unavailable", status: 503, detail: "server error" },
      { kind: "refused", status: 400, code: "invalid_grant" },
    ];
    const reasons: string[] = [];
    for (const refusal of answers) {
      w.answerWith(() => refusal);
      const error = await w
        .process()
        .requireUsableToken(SHOP)
        .catch((e) => e);
      reasons.push(error.message, String(error), JSON.stringify(error));
      w.advance(10 * MINUTE);
    }

    expect(w.warnings.length).toBeGreaterThanOrEqual(answers.length);
    for (const text of [...reasons, ...w.warnings]) {
      expect(text).not.toContain(OLD_ACCESS);
      expect(text).not.toContain(OLD_REFRESH);
    }
  });
});

describe("asking Shopify for a renewal", () => {
  const SECRET = "fixture-client-secret_0123456789abcdef";

  function ask(fetchFn: typeof fetch, shop = SHOP, timeoutMs = 50) {
    return requestOfflineTokenRenewal({
      shop,
      refreshToken: OLD_REFRESH,
      clientId: "fixture-client-id",
      clientSecret: SECRET,
      fetchFn,
      timeoutMs,
    });
  }

  function answering(status: number, body: string, headers: HeadersInit = {}) {
    return vi.fn<typeof fetch>(
      async () => new Response(body, { status, headers }),
    );
  }

  it("sends the refresh token to the store's token address and reads the new tokens", async () => {
    const fetchFn = answering(
      200,
      JSON.stringify({
        access_token: NEW_ACCESS,
        refresh_token: NEW_REFRESH,
        expires_in: 3600,
        refresh_token_expires_in: 7776000,
        scope: "read_products",
      }),
    );

    const answer = await ask(fetchFn);

    expect(answer).toEqual({
      kind: "renewed",
      tokens: {
        accessToken: NEW_ACCESS,
        refreshToken: NEW_REFRESH,
        expiresInSeconds: 3600,
        refreshTokenExpiresInSeconds: 7776000,
        scope: "read_products",
      },
    });
    const [url, init] = fetchFn.mock.calls[0];
    expect(String(url)).toBe(`https://${SHOP}/admin/oauth/access_token`);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({
      client_id: "fixture-client-id",
      client_secret: SECRET,
      grant_type: "refresh_token",
      refresh_token: OLD_REFRESH,
    });
  });

  it.each([
    ["the Retry-After header", "{}", { "Retry-After": "12" }, 12_000],
    [
      "the sentence in the answer",
      "Too many refresh_token requests for this app on this shop. Retry in 30 seconds.",
      {},
      30_000,
    ],
    ["30 seconds when Shopify names no time", "", {}, 30_000],
    ["no more than two minutes", "", { "Retry-After": "86400" }, 120_000],
  ])(
    "reads the wait of a 429 from %s",
    async (_name, body, headers, expected) => {
      expect(await ask(answering(429, body, headers))).toEqual({
        kind: "throttled",
        status: 429,
        retryAfterMs: expected,
      });
    },
  );

  it("tells a refusal for good from an outage", async () => {
    expect(
      await ask(answering(401, JSON.stringify({ error: "invalid_request" }))),
    ).toEqual({ kind: "refused", status: 401, code: "invalid_request" });
    expect(await ask(answering(503, "upstream down"))).toEqual({
      kind: "unavailable",
      status: 503,
      detail: "server error",
    });
    expect(
      await ask(
        vi.fn<typeof fetch>(async () =>
          Promise.reject(new TypeError("fetch failed")),
        ),
      ),
    ).toEqual({ kind: "unavailable", status: null, detail: "network error" });
    expect(
      await ask(
        vi.fn<typeof fetch>(
          (_url, init) =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(init.signal?.reason),
              );
            }),
        ),
      ),
    ).toEqual({
      kind: "unavailable",
      status: null,
      detail: "no answer in time",
    });
  });

  it("does not take an answer without both tokens for a renewal", async () => {
    expect(
      await ask(
        answering(
          200,
          JSON.stringify({ access_token: NEW_ACCESS, expires_in: 3600 }),
        ),
      ),
    ).toEqual({
      kind: "unavailable",
      status: 200,
      detail: "answer without tokens",
    });
    expect(await ask(answering(200, "<html>"))).toEqual({
      kind: "unavailable",
      status: 200,
      detail: "answer without tokens",
    });
  });

  it("stops reading an answer that is far longer than a token answer", async () => {
    let chunksSent = 0;
    const endless = (status: number) =>
      vi.fn<typeof fetch>(
        async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                chunksSent += 1;
                controller.enqueue(new Uint8Array(4_096).fill(0x61));
              },
            }),
            { status },
          ),
      );

    const fetchFn = endless(200);
    expect(await ask(fetchFn)).toEqual({
      kind: "unavailable",
      status: 200,
      detail: "answer without tokens",
    });
    expect(chunksSent).toBeLessThanOrEqual(6);
    // The request is ended, so the connection is not kept for the rest.
    expect(fetchFn.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(await ask(endless(429))).toEqual({
      kind: "throttled",
      status: 429,
      retryAfterMs: 30_000,
    });
  });

  it("keeps nothing of an answer that Shopify refused, apart from its status and error code", async () => {
    const leaky = JSON.stringify({
      error: `invalid_request ${OLD_REFRESH}`,
      error_description: `The refresh token ${OLD_REFRESH} was issued to ${SECRET}`,
    });
    for (const status of [400, 401, 429, 500]) {
      const text = JSON.stringify(await ask(answering(status, leaky)));
      expect(text).not.toContain(OLD_REFRESH);
      expect(text).not.toContain(SECRET);
    }
    expect(await ask(answering(400, leaky))).toEqual({
      kind: "refused",
      status: 400,
      code: null,
    });
  });

  it("does not follow a redirect, which would carry the secret to another host", async () => {
    const listen = (server: Server) =>
      new Promise<number>((resolve) => {
        server.listen(0, "127.0.0.1", () =>
          resolve((server.address() as AddressInfo).port),
        );
      });
    const received: string[] = [];
    const elsewhere = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        received.push(`${request.method} ${body}`);
        response.end("{}");
      });
    });
    const elsewherePort = await listen(elsewhere);
    let status = 307;
    const shopify = createServer((request, response) => {
      request.resume();
      response.writeHead(status, {
        Location: `http://127.0.0.1:${elsewherePort}/admin/oauth/access_token`,
      });
      response.end();
    });
    const shopifyPort = await listen(shopify);
    // The real fetch with the options the renewal passes, against a server
    // that stands for the store's domain.
    const fetchFn: typeof fetch = (_url, init) =>
      fetch(`http://127.0.0.1:${shopifyPort}/admin/oauth/access_token`, init);

    try {
      for (status of [307, 308, 301, 302, 303]) {
        // A real connection: 50 ms can pass on a busy machine.
        expect(await ask(fetchFn, SHOP, 5_000)).toEqual({
          kind: "unavailable",
          status: null,
          detail: "network error",
        });
      }
      expect(received).toEqual([]);
    } finally {
      await Promise.all(
        [shopify, elsewhere].map(
          (server) =>
            new Promise((resolve) => {
              server.closeAllConnections();
              server.close(resolve);
            }),
        ),
      );
    }
  });

  it("sends the app's secret nowhere but to a store's own Shopify domain", async () => {
    const fetchFn = answering(200, "{}");
    for (const shop of [
      "evil.example/x?",
      "evil.example",
      "shop.myshopify.com.evil.example",
      "shop.myshopify.com@evil.example",
      "evil.example#.myshopify.com",
      "shop.myshopify.com:8443",
      "a b",
      "",
    ]) {
      expect(await ask(fetchFn, shop)).toEqual({
        kind: "refused",
        status: null,
        code: "invalid_shop_domain",
      });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
