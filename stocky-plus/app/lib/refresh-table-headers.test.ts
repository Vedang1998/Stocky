import { describe, expect, it, vi } from "vitest";
import { refreshTableHeaders } from "./refresh-table-headers";

describe("refreshTableHeaders", () => {
  it("announces a heading change on every table heading, so Polaris reads them again", () => {
    const headers = [{ dispatchEvent: vi.fn() }, { dispatchEvent: vi.fn() }];
    const root = {
      querySelectorAll: vi.fn((selector: string) =>
        selector === "s-table-header" ? headers : [],
      ),
    };

    refreshTableHeaders(root as unknown as ParentNode);

    for (const header of headers) {
      expect(header.dispatchEvent).toHaveBeenCalledTimes(1);
      const event = header.dispatchEvent.mock.calls[0]![0] as Event;
      expect(event.type).toBe("table-header-attribute-change");
      expect(event.bubbles).toBe(true);
    }
  });

  it("does nothing on a page without tables", () => {
    const root = { querySelectorAll: vi.fn(() => []) };
    expect(() => refreshTableHeaders(root as unknown as ParentNode)).not.toThrow();
  });
});
