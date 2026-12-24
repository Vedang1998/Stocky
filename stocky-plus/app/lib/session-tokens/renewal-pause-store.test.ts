/**
 * #371: a refusal by Shopify is remembered by every process until the wait
 * is over, and a Redis outage does not stop renewals.
 */
import { describe, expect, it } from "vitest";
import {
  LONGEST_RENEWAL_PAUSE_MS,
  type RenewalPause,
} from "./offline-token-renewal.server";
import { createRenewalPauseStore } from "./renewal-pause-store.server";

const SHOP = "pause-a.myshopify.com";
const START = Date.parse("2026-12-23T10:00:00.000Z");

const THROTTLED: RenewalPause = {
  until: START + 30_000,
  refusal: { kind: "throttled", status: 429, retryAfterMs: 30_000 },
};

/** A Redis that two processes share, with its own expiry of keys. */
function fakeRedis(now: () => number) {
  const values = new Map<string, { value: string; expiresAt: number }>();
  return {
    values,
    async get(key: string) {
      const entry = values.get(key);
      return entry && entry.expiresAt > now() ? entry.value : null;
    },
    async set(key: string, value: string, _px: "PX", ms: number) {
      values.set(key, { value, expiresAt: now() + ms });
      return "OK" as const;
    },
  };
}

describe("remembering Shopify's refusals (#371)", () => {
  it("tells another process about a refusal until the wait is over", async () => {
    let time = START;
    const redis = fakeRedis(() => time);
    const connect = async () => redis as never;
    const worker = createRenewalPauseStore(connect, () => time);
    const web = createRenewalPauseStore(connect, () => time);

    await worker.set(SHOP, THROTTLED);

    expect(await web.get(SHOP)).toEqual(THROTTLED);
    expect(await web.get("pause-b.myshopify.com")).toBeNull();
    time += 30_000;
    expect(await web.get(SHOP)).toBeNull();
    expect(await worker.get(SHOP)).toBeNull();
  });

  it("stores the refusal's kind and status and nothing else", async () => {
    const redis = fakeRedis(() => START);
    const store = createRenewalPauseStore(
      async () => redis as never,
      () => START,
    );

    await store.set(SHOP, THROTTLED);

    expect([...redis.values.keys()]).toEqual([
      `propo:offline-token-renewal:pause:${SHOP}`,
    ]);
    expect(JSON.parse([...redis.values.values()][0].value)).toEqual(THROTTLED);
  });

  it.each([
    ["Redis is not configured", async () => null],
    [
      "Redis cannot be reached",
      async () => {
        throw new Error("connect ECONNREFUSED");
      },
    ],
    [
      "Redis fails each command",
      async () =>
        ({
          get: async () => Promise.reject(new Error("READONLY")),
          set: async () => Promise.reject(new Error("READONLY")),
        }) as never,
    ],
    [
      "Redis does not answer",
      async () =>
        ({
          get: () => new Promise(() => {}),
          set: () => new Promise(() => {}),
        }) as never,
    ],
  ])(
    "still remembers the refusal in its own process when %s",
    async (_name, connect) => {
      let time = START;
      const store = createRenewalPauseStore(connect, () => time);

      await store.set(SHOP, THROTTLED);

      expect(await store.get(SHOP)).toEqual(THROTTLED);
      time += 30_000;
      expect(await store.get(SHOP)).toBeNull();
    },
  );

  it("ignores a stored value it does not understand", async () => {
    const redis = fakeRedis(() => START);
    redis.values.set(`propo:offline-token-renewal:pause:${SHOP}`, {
      value: '{"until":"soon","refusal":{"kind":"nonsense"}}',
      expiresAt: START + 60_000,
    });
    const store = createRenewalPauseStore(
      async () => redis as never,
      () => START,
    );

    expect(await store.get(SHOP)).toBeNull();
  });

  it("does not take a time without a refusal for a pause", async () => {
    const redis = fakeRedis(() => START);
    const store = createRenewalPauseStore(
      async () => redis as never,
      () => START,
    );
    for (const value of [
      { until: START + 30_000 },
      { until: START + 30_000, refusal: null },
      { until: START + 30_000, refusal: { kind: "renewed" } },
    ]) {
      redis.values.set(`propo:offline-token-renewal:pause:${SHOP}`, {
        value: JSON.stringify(value),
        expiresAt: START + 60_000,
      });
      expect(await store.get(SHOP)).toBeNull();
    }
  });

  it("does not take a value that ends later than any pause for a pause, however often it is read", async () => {
    let time = START;
    const redis = fakeRedis(() => time);
    const key = `propo:offline-token-renewal:pause:${SHOP}`;
    // Written by a process whose clock is a day ahead, or by mistake.
    redis.values.set(key, {
      value: JSON.stringify({ ...THROTTLED, until: START + 24 * 3_600_000 }),
      expiresAt: START + 24 * 3_600_000,
    });
    const store = createRenewalPauseStore(
      async () => redis as never,
      () => time,
    );

    expect(await store.get(SHOP)).toBeNull();
    time += LONGEST_RENEWAL_PAUSE_MS;
    expect(await store.get(SHOP)).toBeNull();
    expect(LONGEST_RENEWAL_PAUSE_MS).toBe(120_000);

    // The refusal that the early request then gets is stored and kept.
    await store.set(SHOP, { ...THROTTLED, until: time + 30_000 });
    expect(await store.get(SHOP)).toEqual({
      ...THROTTLED,
      until: time + 30_000,
    });
  });

  it("takes the longest pause from a process whose clock is a few seconds ahead, and ends it when it says", async () => {
    let time = START;
    const redis = fakeRedis(() => time);
    const longest = {
      ...THROTTLED,
      until: START + LONGEST_RENEWAL_PAUSE_MS + 3_000,
    };
    redis.values.set(`propo:offline-token-renewal:pause:${SHOP}`, {
      value: JSON.stringify(longest),
      expiresAt: START + 24 * 3_600_000,
    });
    const store = createRenewalPauseStore(
      async () => redis as never,
      () => time,
    );

    expect(await store.get(SHOP)).toEqual(longest);
    time = longest.until - 1;
    expect(await store.get(SHOP)).toEqual(longest);
    time = longest.until;
    expect(await store.get(SHOP)).toBeNull();
  });
});
