import { describe, expect, it } from "vitest";
import { likeLiteral } from "./like-literal";

describe("likeLiteral", () => {
  it("escapes the LIKE wildcards and the escape character", () => {
    expect(likeLiteral("50%_off\\")).toBe("50\\%\\_off\\\\");
  });

  it("leaves other text alone", () => {
    expect(likeLiteral("Acme Wines #12")).toBe("Acme Wines #12");
  });
});
