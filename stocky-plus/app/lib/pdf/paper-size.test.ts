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

  it("stays US Letter, as before, when the country is not known or is no country code", () => {
    for (const unknown of [null, undefined, "", "  ", "D", "DEU", "12", "D1"]) {
      expect(paperSizeForCountry(unknown)).toBe("LETTER");
    }
  });
});
