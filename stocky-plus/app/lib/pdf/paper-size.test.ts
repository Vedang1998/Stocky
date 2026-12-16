import { describe, expect, it } from "vitest";
import { paperSizeForCountry } from "./paper-size";

describe("The paper a document is laid out for", () => {
  it("is US Letter in the countries where that is the standard paper", () => {
    for (const country of ["US", "CA", "MX", "PH", "CL", "CO", "PR"]) {
      expect(paperSizeForCountry(country)).toBe("LETTER");
    }
  });

  it("is A4 everywhere else", () => {
    for (const country of ["GB", "DE", "FR", "AU", "NZ", "IN", "JP", "BR"]) {
      expect(paperSizeForCountry(country)).toBe("A4");
    }
  });

  it("reads the code whatever its capitals or the spaces around it", () => {
    expect(paperSizeForCountry("de")).toBe("A4");
    expect(paperSizeForCountry(" us ")).toBe("LETTER");
  });

  it("stays US Letter, as before, when no country is given or the text is no two-letter code", () => {
    for (const missing of [null, undefined, "", "  ", "D", "DEU", "12", "D1"]) {
      expect(paperSizeForCountry(missing)).toBe("LETTER");
    }
  });

  it("is A4 for a two-letter code that is no country, like every code outside the list", () => {
    expect(paperSizeForCountry("ZZ")).toBe("A4");
    expect(paperSizeForCountry("XX")).toBe("A4");
  });
});
