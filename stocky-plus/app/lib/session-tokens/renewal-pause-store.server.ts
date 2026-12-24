import IORedis from "ioredis";
import {
  LONGEST_RENEWAL_PAUSE_MS,
  type RenewalPause,
  type RenewalPauseStore,
  type RenewalRefusal,
} from "./offline-token-renewal.server";

const KEY_PREFIX = "propo:offline-token-renewal:pause:";

/** Longest a renewal waits on Redis before it goes by this process alone. */
const COMMAND_TIMEOUT_MS = 250;

type PauseClient = Pick<IORedis, "get" | "set">;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`renewal pause store timed out after ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function isRefusal(value: unknown): value is RenewalRefusal {
  const kind = (value as { kind?: unknown } | null)?.kind;
  return kind === "throttled" || kind === "unavailable" || kind === "refused";
}

/** How far another process's clock may be ahead of this one. */
const CLOCK_ALLOWANCE_MS = 5_000;

/**
 * A pause as another process wrote it down. Its end was set by that
 * process's clock. One that ends later than any pause this code sets is
 * not a pause: a wrong clock, or a wrong value in Redis, would otherwise
 * stop a store's renewals for as long as the value says. Leaving it out
 * costs one early request at most, which Shopify answers with a refusal
 * that is then stored correctly.
 */
function parsePause(raw: string | null, now: number): RenewalPause | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as { until?: unknown; refusal?: unknown };
    return typeof parsed.until === "number" &&
      parsed.until <= now + LONGEST_RENEWAL_PAUSE_MS + CLOCK_ALLOWANCE_MS &&
      isRefusal(parsed.refusal)
      ? { until: parsed.until, refusal: parsed.refusal }
      : null;
  } catch {
    return null;
  }
}

/**
 * Remembers Shopify's refusals so that no process asks again too early.
 *
 * Every pause is kept in this process and, when there is a Redis to connect
 * to, there for the others. Redis only makes the processes polite to Shopify together;
 * the store's lock is what keeps renewals apart. So when Redis does not
 * answer, a renewal goes by what this process knows instead of failing.
 */
export function createRenewalPauseStore(
  connect: () => Promise<PauseClient | null>,
  now: () => number = Date.now,
): RenewalPauseStore {
  const local = new Map<string, RenewalPause>();

  return {
    async get(shop) {
      const own = local.get(shop) ?? null;
      if (own && own.until <= now()) local.delete(shop);
      let shared: RenewalPause | null = null;
      try {
        const client = await connect();
        if (client) {
          shared = parsePause(
            await withTimeout(
              client.get(KEY_PREFIX + shop),
              COMMAND_TIMEOUT_MS,
            ),
            now(),
          );
        }
      } catch {
        shared = null;
      }
      const known = [own, shared].filter(
        (pause): pause is RenewalPause => pause !== null && pause.until > now(),
      );
      return known.sort((a, b) => b.until - a.until)[0] ?? null;
    },
    async set(shop, pause) {
      local.set(shop, pause);
      try {
        const client = await connect();
        if (!client) return;
        await withTimeout(
          client.set(
            KEY_PREFIX + shop,
            JSON.stringify(pause),
            "PX",
            Math.max(1, pause.until - now()),
          ),
          COMMAND_TIMEOUT_MS,
        );
      } catch {
        // Kept in this process; the others find out from Shopify.
      }
    },
  };
}

let sharedClient: Promise<PauseClient | null> | null = null;

/**
 * The app's Redis on its own connection: the queue connection retries
 * commands without limit, which would hold a renewal open during a Redis
 * outage. Null without REDIS_URL. The queue module is loaded on first use
 * because it reaches back to the module that builds the session storage.
 */
function connectToRedis(): Promise<PauseClient | null> {
  sharedClient ??= import("../../jobs/queue.server").then(
    ({ requireRedisUrl }) => {
      try {
        const client = new IORedis(requireRedisUrl(), {
          maxRetriesPerRequest: 1,
        });
        // Connection errors surface on each command; without a listener
        // ioredis also prints every reconnect failure.
        client.on("error", () => {});
        return client;
      } catch {
        return null;
      }
    },
  );
  return sharedClient;
}

let sharedStore: RenewalPauseStore | null = null;

export function getRenewalPauseStore(): RenewalPauseStore {
  sharedStore ??= createRenewalPauseStore(connectToRedis);
  return sharedStore;
}
