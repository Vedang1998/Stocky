import { Session } from "@shopify/shopify-api";
import { readBoundedBytes } from "../http/bounded-request.server";

/**
 * Renews a store's expiring offline access token, once per store at a time.
 *
 * Shopify limits renewals per app and store and answers the rest with 429
 * ("Retry in 30 seconds"). The Shopify library renews inside every caller that
 * finds the token close to expiry, so the jobs of a busy store all renewed at
 * the same moment (#371). Here one caller renews while holding the store's
 * lock, which every process shares; the others wait and read what it stored.
 * A refusal is remembered for as long as Shopify asked, so nobody asks again
 * before then.
 *
 * Shopify keeps the refresh token that was presented usable until its
 * replacement is used, so a renewal whose answer was lost is simply repeated
 * with the same token.
 */

/** A token with less life than this is renewed before background work uses it. */
export const RENEW_AHEAD_MS = 10 * 60_000;

/**
 * The Shopify library renews by itself a token with less life than five
 * minutes (WITHIN_MILLISECONDS_OF_EXPIRY in @shopify/shopify-app-react-router)
 * and holds no lock for it. So a token is left to the library only with more
 * life than that, plus the time the library takes to read it.
 */
export const LEAVE_TO_LIBRARY_MS = 5 * 60_000 + 30_000;

/**
 * Longest background work waits for a renewal: one refusal of 30 seconds,
 * then the renewal. A job attempt holds its lease for 60 seconds
 * (DEFAULT_ATTEMPT_LEASE_MS), so this leaves it time for its own work.
 */
export const RENEWAL_WAIT_MS = 35_000;

/**
 * Longest a caller waits that someone is waiting on: a POS request, or a
 * webhook delivery, which Shopify gives five seconds. Enough for a renewal
 * that is under way to finish; a refusal is not waited out, and neither is a
 * renewal that Shopify is slow to answer.
 */
export const REQUEST_RENEWAL_WAIT_MS = 3_000;

/**
 * A renewal holds a database connection while it waits for Shopify. This is
 * the most one process holds that way, so that Shopify not answering for
 * many stores cannot use up the pool that every request reads sessions from.
 */
export const RENEWALS_AT_ONCE = 2;

const REQUEST_TIMEOUT_MS = 10_000;
const LOCK_POLL_MS = 250;
const THROTTLED_DEFAULT_MS = 30_000;
const THROTTLED_MIN_MS = 1_000;
const THROTTLED_MAX_MS = 120_000;
/** After no answer: 2, 4, 8 … seconds, so an outage is not hammered. */
const UNAVAILABLE_FIRST_PAUSE_MS = 2_000;
const UNAVAILABLE_MAX_PAUSE_MS = 30_000;
const REFUSED_PAUSE_MS = 60_000;
/** No refusal is remembered for longer than this, whoever wrote it down. */
export const LONGEST_RENEWAL_PAUSE_MS = THROTTLED_MAX_MS;
/** A token answer is a few hundred bytes; a longer body is not read. */
const MAX_BODY_BYTES = 16_384;
const SHOP_DOMAIN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*\.myshopify\.com$/;

export type RenewedTokens = {
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
  refreshTokenExpiresInSeconds: number;
  scope: string | undefined;
};

export type RenewalAnswer =
  | { kind: "renewed"; tokens: RenewedTokens }
  /** 429: Shopify takes no renewal for this store before the wait is over. */
  | { kind: "throttled"; status: number; retryAfterMs: number }
  /** No usable answer (time-out, network, 5xx): the same request may be repeated. */
  | { kind: "unavailable"; status: number | null; detail: string }
  /** Shopify no longer accepts this refresh token; repeating cannot help. */
  | { kind: "refused"; status: number | null; code: string | null };

export type RenewalRefusal = Exclude<RenewalAnswer, { kind: "renewed" }>;

/** A refusal and the time before which the store's renewal is not repeated. */
export type RenewalPause = { until: number; refusal: RenewalRefusal };

export type RenewalPauseStore = {
  get(shop: string): Promise<RenewalPause | null>;
  set(shop: string, pause: RenewalPause): Promise<void>;
};

export type OfflineTokenRenewalErrorCode =
  | "offline_token_renewal_throttled"
  | "offline_token_renewal_unavailable"
  | "offline_token_renewal_refused"
  | "offline_token_renewal_busy";

/**
 * Why a store's access token could not be renewed. The message names the
 * store and Shopify's status and never carries a token or a response body, so
 * it can be logged and stored on a job.
 */
export class OfflineTokenRenewalError extends Error {
  constructor(
    readonly code: OfflineTokenRenewalErrorCode,
    message: string,
    /** Time until a renewal may work; null when repeating cannot help. */
    readonly retryAfterMs: number | null,
  ) {
    super(message);
    this.name = "OfflineTokenRenewalError";
  }

  get permanent(): boolean {
    return this.code === "offline_token_renewal_refused";
  }
}

function seconds(ms: number): string {
  const whole = Math.max(1, Math.ceil(ms / 1000));
  return `${whole} second${whole === 1 ? "" : "s"}`;
}

function refusalError(
  shop: string,
  refusal: RenewalRefusal,
  retryAfterMs: number,
): OfflineTokenRenewalError {
  switch (refusal.kind) {
    case "throttled":
      return new OfflineTokenRenewalError(
        "offline_token_renewal_throttled",
        `Shopify refused to renew the access token for ${shop} (${refusal.status}); trying again in ${seconds(retryAfterMs)}`,
        retryAfterMs,
      );
    case "unavailable":
      return new OfflineTokenRenewalError(
        "offline_token_renewal_unavailable",
        `Shopify did not renew the access token for ${shop} (${refusal.status ?? refusal.detail}); trying again in ${seconds(retryAfterMs)}`,
        retryAfterMs,
      );
    case "refused": {
      const reason = [refusal.status, refusal.code]
        .filter((part) => part !== null)
        .join(" ");
      return new OfflineTokenRenewalError(
        "offline_token_renewal_refused",
        `Shopify no longer renews the access token for ${shop} (${reason}); it works again once the store opens ProPo`,
        null,
      );
    }
  }
}

/** `unanswered` counts the store's requests without an answer, this one included. */
function pauseMs(refusal: RenewalRefusal, unanswered: number): number {
  switch (refusal.kind) {
    case "throttled":
      return refusal.retryAfterMs;
    case "unavailable":
      return Math.min(
        UNAVAILABLE_MAX_PAUSE_MS,
        UNAVAILABLE_FIRST_PAUSE_MS * 2 ** (unanswered - 1),
      );
    case "refused":
      return REFUSED_PAUSE_MS;
  }
}

function retryAfterMs(response: Response, body: string): number {
  const header = Number(response.headers.get("Retry-After"));
  const fromBody = Number(/\bRetry in (\d+) seconds?\b/i.exec(body)?.[1]);
  const asked =
    Number.isFinite(header) && header > 0
      ? header * 1000
      : Number.isFinite(fromBody) && fromBody > 0
        ? fromBody * 1000
        : THROTTLED_DEFAULT_MS;
  return Math.min(THROTTLED_MAX_MS, Math.max(THROTTLED_MIN_MS, asked));
}

function parsedObject(body: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(body);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function renewedTokens(body: string): RenewedTokens | null {
  const parsed = parsedObject(body);
  if (!parsed) return null;
  const {
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_in: expiresInSeconds,
    refresh_token_expires_in: refreshTokenExpiresInSeconds,
    scope,
  } = parsed;
  if (
    typeof accessToken !== "string" ||
    accessToken === "" ||
    typeof refreshToken !== "string" ||
    refreshToken === "" ||
    typeof expiresInSeconds !== "number" ||
    !(expiresInSeconds > 0) ||
    typeof refreshTokenExpiresInSeconds !== "number" ||
    !(refreshTokenExpiresInSeconds > 0)
  ) {
    return null;
  }
  return {
    accessToken,
    refreshToken,
    expiresInSeconds,
    refreshTokenExpiresInSeconds,
    scope: typeof scope === "string" && scope !== "" ? scope : undefined,
  };
}

/** OAuth error codes are short lower-case words; anything else is not kept. */
function errorCode(body: string): string | null {
  const code = parsedObject(body)?.error;
  return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : null;
}

/**
 * Asks Shopify for a new access token with the stored refresh token. Never
 * throws: every outcome is an answer, and none of them carries the response
 * body.
 */
export async function requestOfflineTokenRenewal(input: {
  shop: string;
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): Promise<RenewalAnswer> {
  // The request carries the app's secret, so it goes to a store's own
  // Shopify domain and nowhere else.
  if (!SHOP_DOMAIN.test(input.shop)) {
    return { kind: "refused", status: null, code: "invalid_shop_domain" };
  }
  const url = `https://${input.shop}/admin/oauth/access_token`;

  let response: Response;
  let body: string;
  const longAnswer = new AbortController();
  try {
    response = await (input.fetchFn ?? fetch)(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: input.clientId,
        client_secret: input.clientSecret,
        grant_type: "refresh_token",
        refresh_token: input.refreshToken,
      }),
      // A redirect would send this body, with the secret, to another host.
      redirect: "error",
      signal: AbortSignal.any([
        AbortSignal.timeout(input.timeoutMs ?? REQUEST_TIMEOUT_MS),
        longAnswer.signal,
      ]),
    });
    const bytes = await readBoundedBytes(response, MAX_BODY_BYTES);
    // The rest of a longer body is not read, so the request is ended.
    if (bytes === null) longAnswer.abort();
    body = bytes === null ? "" : new TextDecoder().decode(bytes);
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      kind: "unavailable",
      status: null,
      detail: timedOut ? "no answer in time" : "network error",
    };
  }

  if (response.ok) {
    const tokens = renewedTokens(body);
    return tokens
      ? { kind: "renewed", tokens }
      : {
          kind: "unavailable",
          status: response.status,
          detail: "answer without tokens",
        };
  }
  if (response.status === 429) {
    return {
      kind: "throttled",
      status: 429,
      retryAfterMs: retryAfterMs(response, body),
    };
  }
  if (response.status >= 500 || response.status === 408) {
    return {
      kind: "unavailable",
      status: response.status,
      detail: "server error",
    };
  }
  return { kind: "refused", status: response.status, code: errorCode(body) };
}

/** The stored session with the renewed tokens, as the library would build it. */
export function renewedSession(
  stored: Session,
  tokens: RenewedTokens,
  now: number,
): Session {
  return new Session({
    ...stored.toObject(),
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expires: new Date(now + tokens.expiresInSeconds * 1000),
    refreshTokenExpires: new Date(
      now + tokens.refreshTokenExpiresInSeconds * 1000,
    ),
    scope: tokens.scope ?? stored.scope,
  });
}

/** What the lock holder sees: the stored session, and the way to replace it. */
export type OfflineSessionSlot = {
  session: Session | undefined;
  /**
   * Stores `next` in place of `session`. False when the stored session
   * changed or went away since it was read: a new sign-in, or an uninstall.
   */
  replace(next: Session): Promise<boolean>;
};

export const RENEWAL_LOCK_BUSY = Symbol("offline token renewal lock is held");

export type OfflineTokenKeeperDeps = {
  /** The store's offline session as stored, tokens readable. */
  load(shop: string): Promise<Session | undefined>;
  /**
   * Runs `work` while holding the store's renewal lock, which all processes
   * share. Answers RENEWAL_LOCK_BUSY at once when another holder has it.
   */
  withLock<T>(
    shop: string,
    work: (slot: OfflineSessionSlot) => Promise<T>,
  ): Promise<T | typeof RENEWAL_LOCK_BUSY>;
  renew(shop: string, refreshToken: string): Promise<RenewalAnswer>;
  pauses: RenewalPauseStore;
  now?: () => number;
  /** Resolves after `ms`; a sleep whose `signal` aborts may never resolve. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  warn?: (message: string) => void;
};

export type OfflineTokenKeeper = {
  /**
   * Returns once the store's offline token can be used and the Shopify
   * library will not renew it by itself: it has enough life left, was just
   * renewed, or there is no session or no expiring token to renew. Throws an
   * OfflineTokenRenewalError when the renewal cannot be done within `waitMs`.
   */
  requireUsableToken(shop: string, waitMs?: number): Promise<void>;
};

function expiresWithin(session: Session, ms: number, now: number): boolean {
  return session.expires !== undefined && session.expires.getTime() - ms < now;
}

/** True for an expiring offline token that should be renewed now. */
export function needsRenewal(session: Session, now: number): boolean {
  return (
    !session.isOnline &&
    Boolean(session.refreshToken) &&
    expiresWithin(session, RENEW_AHEAD_MS, now)
  );
}

/** Under the lock: nothing left to do, or look again (changed, refused). */
type Step = "done" | "again";

const NOT_IN_TIME = Symbol("the renewal did not finish before the deadline");

function timerSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => clearTimeout(timer), {
      once: true,
    });
  });
}

export function createOfflineTokenKeeper(
  deps: OfflineTokenKeeperDeps,
): OfflineTokenKeeper {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? timerSleep;
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  /** Callers of one process that want the same store share one go at the lock. */
  const attempts = new Map<string, Promise<Step | typeof RENEWAL_LOCK_BUSY>>();
  /** Requests in a row that Shopify left without an answer, by store. */
  const unanswered = new Map<string, number>();
  /** Renewals of this process that hold a database connection now. */
  let underLock = 0;

  async function activePause(shop: string): Promise<RenewalPause | null> {
    const pause = await deps.pauses.get(shop);
    return pause && pause.until > now() ? pause : null;
  }

  /** One renewal, or the finding that none is needed, under the lock. */
  async function renewUnderLock(
    shop: string,
    slot: OfflineSessionSlot,
  ): Promise<Step> {
    const stored = slot.session;
    if (!stored || !needsRenewal(stored, now())) return "done";
    // Another process may have been refused while this one waited for the lock.
    if (await activePause(shop)) return "again";

    const refreshExpired =
      stored.refreshTokenExpires !== undefined &&
      stored.refreshTokenExpires.getTime() <= now();
    const answer: RenewalAnswer = refreshExpired
      ? { kind: "refused", status: null, code: "refresh_token_expired" }
      : await deps.renew(shop, stored.refreshToken!);

    if (answer.kind !== "unavailable") unanswered.delete(shop);
    if (answer.kind === "renewed") {
      const next = renewedSession(stored, answer.tokens, now());
      // A session that changed under the renewal is read again.
      return (await slot.replace(next)) ? "done" : "again";
    }
    if (answer.kind === "unavailable") {
      unanswered.set(shop, (unanswered.get(shop) ?? 0) + 1);
    }
    const wait = pauseMs(answer, unanswered.get(shop) ?? 0);
    await deps.pauses.set(shop, { until: now() + wait, refusal: answer });
    warn(refusalError(shop, answer, wait).message);
    return "again";
  }

  /**
   * One go at the lock, or busy when this process has its fill of them. It
   * runs to its end whether or not its callers wait for it, so a failure is
   * reported here as well as to the callers that still wait.
   */
  function tryLock(shop: string): Promise<Step | typeof RENEWAL_LOCK_BUSY> {
    const underWay = attempts.get(shop);
    if (underWay) return underWay;
    if (underLock >= RENEWALS_AT_ONCE)
      return Promise.resolve(RENEWAL_LOCK_BUSY);
    underLock += 1;
    const attempt = deps
      .withLock(shop, (slot) => renewUnderLock(shop, slot))
      .finally(() => {
        underLock -= 1;
        attempts.delete(shop);
      });
    attempts.set(shop, attempt);
    attempt.catch((error: unknown) => {
      // The name only: a database error can quote the statement it failed on.
      const name = error instanceof Error ? error.name : "unknown error";
      warn(`The renewal of the access token for ${shop} failed (${name})`);
    });
    return attempt;
  }

  /** The outcome of `work`, or NOT_IN_TIME when the deadline comes first. */
  async function settledBy<T>(
    work: Promise<T>,
    deadline: number,
  ): Promise<T | typeof NOT_IN_TIME> {
    const settled = new AbortController();
    try {
      return await Promise.race([
        work,
        sleep(Math.max(0, deadline - now()), settled.signal).then(
          (): typeof NOT_IN_TIME => NOT_IN_TIME,
        ),
      ]);
    } finally {
      settled.abort();
    }
  }

  async function run(shop: string, waitMs: number): Promise<void> {
    const deadline = now() + waitMs;
    for (;;) {
      const session = await deps.load(shop);
      if (!session || !needsRenewal(session, now())) return;
      // Renewing ahead of time leaves room to go on with the token as it is
      // while a renewal is refused or under way elsewhere.
      const stillGood = !expiresWithin(session, LEAVE_TO_LIBRARY_MS, now());

      const pause = await activePause(shop);
      if (pause) {
        if (stillGood) return;
        const wait = pause.until - now();
        if (pause.refusal.kind === "refused" || now() + wait > deadline) {
          throw refusalError(shop, pause.refusal, wait);
        }
        await sleep(wait);
        continue;
      }

      const attempt = tryLock(shop);
      // The renewal goes on by itself; this caller does not need its result.
      if (stillGood) return;

      const step = await settledBy(attempt, deadline);
      if (step === "done") return;
      if (step === "again") continue;
      if (step === NOT_IN_TIME || now() + LOCK_POLL_MS > deadline) {
        throw new OfflineTokenRenewalError(
          "offline_token_renewal_busy",
          `The access token for ${shop} was not renewed within ${seconds(waitMs)}: a renewal is still under way`,
          LOCK_POLL_MS,
        );
      }
      await sleep(LOCK_POLL_MS);
    }
  }

  return {
    requireUsableToken: (shop, waitMs = RENEWAL_WAIT_MS) => run(shop, waitMs),
  };
}
