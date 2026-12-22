import { describe, expect, it, vi } from "vitest";
import {
  describeStillToShip,
  describeTransfer,
  transferHeading,
  loadTransferSheet,
  loadTransfers,
  mostCountedIn,
  nextTransferLimit,
  OLDER_TRANSFERS_NOTE,
  postTransferReceipt,
  sendTransferCount,
  sendTransferScan,
  TRANSFER_MESSAGES,
} from "./transfers";

function respond(status: number, body: unknown = {}) {
  const fetchImpl = vi.fn<(url: string, init?: object) => Promise<Response>>();
  fetchImpl.mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response);
  return fetchImpl;
}

describe("requests", () => {
  it("lists transfers for the POS location and escapes ids", async () => {
    const fetchImpl = respond(200, { receivingEnabled: true, transfers: [], hasMore: false });
    await loadTransfers(fetchImpl, 12);
    expect(fetchImpl).toHaveBeenCalledWith("/api/pos/transfers?location=12", { signal: undefined });
    await loadTransferSheet(fetchImpl, 12, "a/b");
    expect(fetchImpl).toHaveBeenLastCalledWith("/api/pos/transfers/a%2Fb?location=12", {
      signal: undefined,
    });
  });

  it("asks for a location before calling the app", async () => {
    const fetchImpl = respond(200);
    for (const result of [
      await loadTransfers(fetchImpl, null),
      await loadTransferSheet(fetchImpl, null, "t"),
      await sendTransferScan(fetchImpl, null, "t", "1"),
      await postTransferReceipt(fetchImpl, null, "t"),
    ]) {
      expect(result).toMatchObject({ ok: false, message: TRANSFER_MESSAGES.noLocation });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts a scan, a set and a post", async () => {
    const fetchImpl = respond(200, { ok: true, scanned: null, posted: null, sheet: null });
    await sendTransferScan(fetchImpl, 12, "t1", "123", 2);
    await sendTransferCount(fetchImpl, 12, "t1", "l1", 0);
    await postTransferReceipt(fetchImpl, 12, "t1");
    const bodies = fetchImpl.mock.calls.map(([, init]) =>
      JSON.parse((init as { body: string }).body),
    );
    expect(bodies).toEqual([
      { intent: "scan", code: "123", quantity: 2 },
      { intent: "set", lineId: "l1", quantity: 0 },
      { intent: "post" },
    ]);
  });

  it("passes a refusal the app explained through as-is", async () => {
    const fetchImpl = respond(409, { error: { code: "conflict", message: "Only a transfer in transit can be received." } });
    expect(await postTransferReceipt(fetchImpl, 12, "t")).toMatchObject({
      ok: false,
      message: "Only a transfer in transit can be received.",
    });
  });

  it("does not claim a scan or post failed when the connection dropped or the server errored", async () => {
    const dropped = vi.fn(async () => {
      throw new TypeError("network");
    });
    expect(await sendTransferScan(dropped, 12, "t", "1")).toMatchObject({
      ok: false,
      message: TRANSFER_MESSAGES.scanUnsure,
    });
    expect(await postTransferReceipt(dropped, 12, "t")).toMatchObject({
      ok: false,
      message: TRANSFER_MESSAGES.postUnsure,
    });
    for (const status of [500, 502, 503]) {
      expect(await sendTransferScan(respond(status), 12, "t", "1")).toMatchObject({
        ok: false,
        message: TRANSFER_MESSAGES.scanUnsure,
      });
      expect(await postTransferReceipt(respond(status), 12, "t")).toMatchObject({
        ok: false,
        message: TRANSFER_MESSAGES.postUnsure,
      });
    }
  });
});

describe("typed counts", () => {
  it("bounds a line's count by what is counted in plus what is still unaccounted for", () => {
    expect(mostCountedIn({ countedInQty: 3, outstandingQty: 4 })).toBe(7);
  });
});

describe("transferHeading", () => {
  const base = { shippedAt: null, shippedUnits: 1, outstandingUnits: 1, countedInUnits: 0 };
  it("names where the transfer came from, or falls back to a short id", () => {
    expect(transferHeading({ ...base, id: "cabc123456", sourceName: "Warehouse" })).toBe("From Warehouse");
    expect(transferHeading({ ...base, id: "cabc123456", sourceName: null })).toBe("Transfer …123456");
  });
});

describe("describeTransfer", () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  it("says when it was sent and what is left", () => {
    expect(
      describeTransfer(
        { id: "t", sourceName: null, shippedAt: "2026-11-25T08:00:00Z", shippedUnits: 10, outstandingUnits: 7, countedInUnits: 3 },
        now,
      ),
    ).toBe("Sent today · 7 of 10 units to receive · 3 counted in");
    expect(
      describeTransfer(
        { id: "t", sourceName: null, shippedAt: "2026-11-22T08:00:00Z", shippedUnits: 4, outstandingUnits: 4, countedInUnits: 0 },
        now,
      ),
    ).toBe("Sent 3 d ago · 4 of 4 units to receive");
    expect(
      describeTransfer({ id: "t", sourceName: null, shippedAt: null, shippedUnits: 4, outstandingUnits: 4, countedInUnits: 0 }, now),
    ).toBe("4 of 4 units to receive");
  });

  it("says how many units are still to ship on a transfer sent in several shipments", () => {
    expect(
      describeTransfer(
        {
          id: "t",
          sourceName: null,
          shippedAt: "2026-11-25T08:00:00Z",
          shippedUnits: 10,
          outstandingUnits: 7,
          countedInUnits: 0,
          toShipUnits: 5,
        },
        now,
      ),
    ).toBe("Sent today · 7 of 10 units to receive · 5 still to ship");
    // Everything sent so far is in stock, and more is coming.
    expect(
      describeTransfer(
        {
          id: "t",
          sourceName: null,
          shippedAt: "2026-11-22T08:00:00Z",
          shippedUnits: 1,
          outstandingUnits: 0,
          countedInUnits: 0,
          toShipUnits: 1,
        },
        now,
      ),
    ).toBe("Sent 3 d ago · Nothing to receive yet · 1 still to ship");
  });

  it("reads an answer from an app version that does not say what is still to ship", () => {
    expect(
      describeTransfer({ id: "t", sourceName: null, shippedAt: null, shippedUnits: 4, outstandingUnits: 0, countedInUnits: 4 }, now),
    ).toBe("0 of 4 units to receive · 4 counted in");
  });
});

describe("describeStillToShip", () => {
  it("is empty unless units are still at the other location", () => {
    expect(describeStillToShip(0)).toBeNull();
    expect(describeStillToShip(undefined)).toBeNull();
    expect(describeStillToShip(1)).toBe(
      "1 more unit has not been sent yet. It appears here once it leaves the other location.",
    );
    expect(describeStillToShip(9)).toBe(
      "9 more units have not been sent yet. They appear here once they leave the other location.",
    );
  });
});

describe("unreadable answers", () => {
  it("treats a 2xx the device cannot read as unsure, not as a failure to retry", async () => {
    const unreadable = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("bad json");
      },
    })) as unknown as Parameters<typeof sendTransferScan>[0];
    expect(await sendTransferScan(unreadable, 12, "t", "1")).toMatchObject({
      ok: false,
      message: TRANSFER_MESSAGES.scanUnsure,
    });
    expect(await postTransferReceipt(unreadable, 12, "t")).toMatchObject({
      ok: false,
      message: TRANSFER_MESSAGES.postUnsure,
    });
  });

  it("still shows what the app said for a refusal", async () => {
    const result = await sendTransferScan(respond(429), 12, "t", "1");
    expect(result).toMatchObject({ ok: false, status: 429 });
  });
});

describe("a 404 with no reason", () => {
  it("says the transfer was not found, not the purchase order, and keeps a reason the app gave", async () => {
    expect(await loadTransferSheet(respond(404), 11, "tr-1")).toMatchObject({
      ok: false,
      status: 404,
      message: TRANSFER_MESSAGES.notFound,
    });
    expect(await sendTransferScan(respond(404), 11, "tr-1", "1")).toMatchObject({
      ok: false,
      message: TRANSFER_MESSAGES.notFound,
    });
    expect(
      await loadTransferSheet(respond(404, { error: { message: "Gone." } }), 11, "tr-1"),
    ).toMatchObject({ ok: false, message: "Gone." });
  });
});

describe("a longer transfer list", () => {
  it("asks for more in steps up to the cap, then stops", () => {
    expect(nextTransferLimit(20)).toBe(40);
    expect(nextTransferLimit(80)).toBe(100);
    expect(nextTransferLimit(100)).toBeNull();
  });

  it("says where an older transfer can be received once the list is as long as it gets (SEC206-N2)", () => {
    expect(nextTransferLimit(100)).toBeNull();
    expect(OLDER_TRANSFERS_NOTE).toBe(
      "Only the 100 transfers sent last are shown here. Receive an older one from Transfers in ProPo on the web.",
    );
  });

  it("sends the size only when it is more than the first page", async () => {
    const first = respond(200, { transfers: [], hasMore: false });
    await loadTransfers(first, 11);
    expect(first.mock.calls[0][0]).toBe("/api/pos/transfers?location=11");

    const more = respond(200, { transfers: [], hasMore: false });
    await loadTransfers(more, 11, undefined, 40);
    expect(more.mock.calls[0][0]).toBe("/api/pos/transfers?limit=40&location=11");
  });
});
