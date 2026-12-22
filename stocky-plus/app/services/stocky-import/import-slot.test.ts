import { describe, expect, it } from "vitest";
import { withStockyImportSlot } from "./import-slot.server";

describe("withStockyImportSlot", () => {
  it("refuses a second import while one runs, and frees the slot after it ends or fails", async () => {
    let finish!: () => void;
    const first = withStockyImportSlot(
      () => new Promise<string>((resolve) => (finish = () => resolve("first"))),
    );

    expect(await withStockyImportSlot(async () => "second")).toBeNull();
    finish();
    expect(await first).toBe("first");
    await expect(
      withStockyImportSlot(async () => {
        throw new Error("broken file");
      }),
    ).rejects.toThrow("broken file");
    expect(await withStockyImportSlot(async () => "third")).toBe("third");
  });
});
