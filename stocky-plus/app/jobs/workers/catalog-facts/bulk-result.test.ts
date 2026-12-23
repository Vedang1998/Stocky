import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchBulkResult } from "./bulk-result";

const URL = "https://bulk.example.test/file";
const FILE = "0123456789";
const POINT = { byteOffset: 4, lines: 2, roots: 1 };

function host(response: () => Response) {
  const fetched = vi.fn<typeof fetch>(async () => response());
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

async function text(source: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const part of source) parts.push(part);
  return Buffer.concat(parts).toString();
}

async function readable(result: Awaited<ReturnType<typeof fetchBulkResult>>) {
  if (!result.ok) throw new Error(`refused with HTTP ${result.httpStatus}`);
  return { body: await text(result.source), resumeFrom: result.resumeFrom };
}

/** Sends the file in pieces of three bytes. */
function inPieces(file: string): ReadableStream<Uint8Array> {
  const pieces = file.match(/.{1,3}/g)!;
  return new ReadableStream({
    pull(controller) {
      const piece = pieces.shift();
      if (piece) controller.enqueue(new TextEncoder().encode(piece));
      else controller.close();
    },
  });
}

describe("opening a bulk result", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks for the whole file the first time", async () => {
    const fetched = host(() => new Response(FILE));
    expect(await readable(await fetchBulkResult(URL, null))).toEqual({
      body: FILE,
      resumeFrom: undefined,
    });
    expect(new Headers(fetched.mock.calls[0]![1]!.headers).has("range")).toBe(
      false,
    );
  });

  it("asks only for what is left after a saved point", async () => {
    const fetched = host(() => new Response(FILE.slice(4), { status: 206 }));
    expect(await readable(await fetchBulkResult(URL, POINT))).toEqual({
      body: "456789",
      resumeFrom: POINT,
    });
    expect(new Headers(fetched.mock.calls[0]![1]!.headers).get("range")).toBe(
      "bytes=4-",
    );
  });

  it("skips what it has when the host sends the whole file anyway", async () => {
    host(() => new Response(inPieces(FILE)));
    expect((await readable(await fetchBulkResult(URL, POINT))).body).toBe(
      "456789",
    );
  });

  it("has nothing left to read when the saved point is the end of the file", async () => {
    host(() => new Response(null, { status: 416 }));
    expect(await readable(await fetchBulkResult(URL, POINT))).toEqual({
      body: "",
      resumeFrom: POINT,
    });
  });

  it.each([
    [503, true],
    [429, true],
    [403, false],
    [404, false],
  ])("treats HTTP %i as worth another try: %s", async (status, transient) => {
    host(() => new Response("no", { status }));
    expect(await fetchBulkResult(URL, null)).toEqual({
      ok: false,
      httpStatus: status,
      transient,
    });
  });
});
