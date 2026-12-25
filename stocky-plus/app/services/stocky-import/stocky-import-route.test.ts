/**
 * The Stocky import page's action with sign-in and the tenant context
 * replaced: it signs in once, before taking the one-at-a-time slot, reads
 * nothing while another export is being read, and makes the shop wait after
 * each turn (S251-5, S251-6, S251-7, S251-8).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ActionFunctionArgs } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AFTER_TIMEOUT_WAIT_MS,
  UPLOAD_DEADLINE_MS,
  WAIT_PER_HELD,
} from "./import-slot.server";
import { renderRoute } from "../../test-utils/render-route";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  context: vi.fn(),
}));

vi.mock("../../shopify.server", () => ({ authenticate: { admin: mocks.authenticate } }));
vi.mock("../purchasing/upload-context.server", () => ({ requireUploadContext: mocks.context }));

const { action, default: StockyImport } = await import("../../routes/app.stocky-import");

const signedIn = (shop: string) => ({ session: { shop }, admin: {} });

const send = (request: Request) =>
  action({ request, params: {}, context: {} } as unknown as ActionFunctionArgs);

const upload = () => {
  const body = new FormData();
  body.set("intent", "check");
  return send(new Request("https://app.example.test/app/stocky-import", { method: "POST", body }));
};

/** A body whose first bytes arrive and the rest never do. */
const stalledUpload = () =>
  send(
    new Request("https://app.example.test/app/stocky-import", {
      method: "POST",
      body: new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(10)) }),
      duplex: "half",
    } as RequestInit),
  );

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("Stocky import page action", () => {
  it("sends its buttons switched on when the page is opened directly or refreshed", async () => {
    const buttons = async (planActive: boolean) => {
      const html = await renderRoute(StockyImport, {
        planActive,
        planEnded: !planActive,
        overLimit: null,
      });
      const label = (tag: string) => tag.slice(tag.indexOf(">") + 1);
      const tags = html.match(/<s-button\b[^>]*>(?:Check file|Import)(?=<)/g) ?? [];
      return Object.fromEntries(
        tags.map((tag) => [label(tag), / disabled="([^"]*)"/.exec(tag)?.[1] ?? null]),
      );
    };
    // A Polaris element takes disabled="false" for disabled.
    expect(await buttons(true)).toEqual({ "Check file": null, Import: null });
    expect(await buttons(false)).toEqual({ "Check file": null, Import: "true" });
  });

  it("signs in first and refuses a second upload while one is being read", async () => {
    mocks.authenticate.mockResolvedValueOnce(signedIn("a.myshopify.com"));
    mocks.authenticate.mockResolvedValueOnce(signedIn("b.myshopify.com"));
    let release!: () => void;
    mocks.context.mockReturnValueOnce(
      new Promise((_, reject) => (release = () => reject(new Response(null, { status: 403 })))),
    );

    const first = upload();
    await vi.waitFor(() => expect(mocks.context).toHaveBeenCalledTimes(1));
    const second = await upload();

    expect(second).toEqual({
      ok: false,
      message:
        "ProPo is reading another Stocky export right now. Try again in a minute; nothing was imported.",
      retry: true,
      waitMs: 0,
    });
    expect(mocks.authenticate).toHaveBeenCalledTimes(2);
    expect(mocks.context).toHaveBeenCalledTimes(1);
    release();
    await expect(first).rejects.toBeInstanceOf(Response);
  });

  it("hands its one sign-in to the tenant guard instead of signing in again", async () => {
    const auth = signedIn("once.myshopify.com");
    mocks.authenticate.mockResolvedValue(auth);
    mocks.context.mockResolvedValue(null);

    expect(await upload()).toMatchObject({ ok: false, message: "The file is larger than 25 MB." });
    expect(mocks.authenticate).toHaveBeenCalledTimes(1);
    expect(mocks.context).toHaveBeenCalledWith(expect.objectContaining({ authenticated: auth }));
  });

  it("takes no slot and reads nothing when sign-in fails", async () => {
    mocks.authenticate.mockRejectedValue(new Response(null, { status: 401 }));

    await expect(upload()).rejects.toBeInstanceOf(Response);
    expect(mocks.context).not.toHaveBeenCalled();
  });

  it("makes the shop wait twice its turn and says for how long, after a turn that failed too (R327-2)", async () => {
    vi.useFakeTimers();
    mocks.authenticate.mockResolvedValue(signedIn("repeat.myshopify.com"));
    mocks.context.mockImplementation(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
      return null;
    });

    expect(await upload()).toEqual({
      ok: false,
      message: "The file is larger than 25 MB.",
      waitMs: WAIT_PER_HELD * 20_000,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await upload()).toEqual({
      ok: false,
      message:
        "Each Stocky upload makes this store wait twice as long as ProPo spent on it, so other stores get a turn. Nothing was imported.",
      retry: true,
      waitMs: WAIT_PER_HELD * 20_000 - 10_000,
    });
    expect(mocks.context).toHaveBeenCalledTimes(1);
  });

  it("keeps a shop whose upload ran out of time waiting five minutes", async () => {
    vi.useFakeTimers();
    mocks.authenticate.mockResolvedValue(signedIn("stalled.myshopify.com"));

    const first = stalledUpload();
    await vi.advanceTimersByTimeAsync(UPLOAD_DEADLINE_MS);
    expect(await first).toEqual({
      ok: false,
      message:
        "The upload took longer than 90 seconds, so nothing in it was imported. Use a faster connection if you can.",
      retry: true,
      waitMs: AFTER_TIMEOUT_WAIT_MS,
    });

    // Past twice the time it held the slot, still inside the five minutes.
    await vi.advanceTimersByTimeAsync(WAIT_PER_HELD * UPLOAD_DEADLINE_MS + 1_000);
    expect(await upload()).toMatchObject({
      ok: false,
      waitMs: AFTER_TIMEOUT_WAIT_MS - WAIT_PER_HELD * UPLOAD_DEADLINE_MS - 1_000,
    });
    await vi.advanceTimersByTimeAsync(AFTER_TIMEOUT_WAIT_MS);
    mocks.context.mockResolvedValue(null);
    expect(await upload()).toMatchObject({ ok: false, message: "The file is larger than 25 MB." });
  });

  it("matches what the Stocky import guide tells merchants", () => {
    const guide = readFileSync(
      join(__dirname, "../../../docs/purchasing/STOCKY_IMPORT.md"),
      "utf8",
    ).replace(/\s+/g, " ");
    expect(UPLOAD_DEADLINE_MS).toBe(90_000);
    expect(AFTER_TIMEOUT_WAIT_MS).toBe(5 * 60_000);
    expect(WAIT_PER_HELD).toBe(2);
    expect(guide).toContain("arrive within 90 seconds");
    expect(guide).toContain("waits twice as long as ProPo spent on it");
    expect(guide).toContain("waits five minutes");
  });
});
