import { describe, expect, it } from "vitest";
import {
  ADJUSTMENT_REASONS,
  MAX_ADJUSTMENT_LINES,
  MAX_ADJUSTMENT_REASON_NAME_LENGTH,
  MAX_ADJUSTMENT_TEXT_LENGTH,
  adjustmentReasonLabel,
  isAdjustmentMode,
  isAdjustmentReason,
  isBuiltInReasonName,
  isReversalName,
  normalizeReasonName,
  ownReasonValue,
  parseAdjustmentLines,
  readOwnReasonId,
  reasonNameKey,
} from "./adjustment-input";
import { MAX_REASON_LABEL_LENGTH } from "../inventory-writes/payload";
import { SHOPIFY_INVENTORY_REASONS } from "../inventory-writes/types";

const lines = (text: string, mode: "ADJUST" | "SET" = "ADJUST") => {
  const parsed = parseAdjustmentLines(text, mode);
  if (!parsed.ok) throw new Error(parsed.errors.join(" | "));
  return parsed.lines;
};

const errors = (text: string, mode: "ADJUST" | "SET" = "ADJUST") => {
  const parsed = parseAdjustmentLines(text, mode);
  if (parsed.ok) throw new Error("expected the lines to be refused");
  return parsed.errors;
};

describe("parseAdjustmentLines", () => {
  it("reads a code and a signed quantity separated by a comma, tab or semicolon", () => {
    expect(lines("ABC-1, 5\nABC-2\t-3\nABC-3;+2")).toEqual([
      { lineNumber: 1, code: "ABC-1", quantity: 5 },
      { lineNumber: 2, code: "ABC-2", quantity: -3 },
      { lineNumber: 3, code: "ABC-3", quantity: 2 },
    ]);
  });

  it("accepts Windows line endings and skips blank lines, keeping the pasted line numbers", () => {
    expect(lines("\r\nABC-1,1\r\n\r\n  ABC-2 , 2  \r\n")).toEqual([
      { lineNumber: 2, code: "ABC-1", quantity: 1 },
      { lineNumber: 4, code: "ABC-2", quantity: 2 },
    ]);
  });

  it("takes the quantity from the last field, so a code may contain a comma", () => {
    expect(lines("Wine, red 75cl, 4")).toEqual([
      { lineNumber: 1, code: "Wine, red 75cl", quantity: 4 },
    ]);
  });

  it("keeps a barcode's leading zeros", () => {
    expect(lines("0012345678905,1")[0].code).toBe("0012345678905");
  });

  it.each([
    ["ABC-1", "no quantity"],
    ["ABC-1,", "an empty quantity"],
    [",5", "no code"],
  ])("refuses %j (%s) and names the line", (row) => {
    expect(errors(`OK-1,1\n${row}`)).toEqual([
      "Line 2: enter a SKU or barcode, a comma, then a quantity.",
    ]);
  });

  it.each(["1.5", "1e3", "five", "0x10", "1 000", "12345678", "--1", "1-"])(
    "refuses the quantity %j",
    (quantity) => {
      expect(errors(`ABC-1,${quantity}`)).toEqual([
        `Line 1: "${quantity}" is not a whole number of at most 1,000,000.`,
      ]);
    },
  );

  it("refuses a quantity above the limit in either direction", () => {
    expect(errors("ABC-1,1000001")).toHaveLength(1);
    expect(errors("ABC-1,-1000001")).toHaveLength(1);
    expect(lines("ABC-1,1000000\nABC-2,-1000000")).toHaveLength(2);
  });

  it("refuses a change of 0, but lets a quantity be set to 0", () => {
    expect(errors("ABC-1,0")).toEqual(["Line 1: a change of 0 does nothing."]);
    expect(lines("ABC-1,0", "SET")).toEqual([
      { lineNumber: 1, code: "ABC-1", quantity: 0 },
    ]);
  });

  it("refuses setting a quantity below 0", () => {
    expect(errors("ABC-1,-1", "SET")).toEqual([
      "Line 1: a quantity cannot be set below 0.",
    ]);
  });

  it("refuses the same code twice and says where it was first", () => {
    expect(errors("ABC-1,1\nABC-2,1\nABC-1,3")).toEqual([
      "Line 3: ABC-1 is already on line 1.",
    ]);
  });

  it("reports every bad line at once", () => {
    expect(errors("ABC-1\nABC-2,x\nABC-3,1")).toHaveLength(2);
  });

  it("refuses an overlong code", () => {
    expect(errors(`${"A".repeat(256)},1`)).toEqual([
      "Line 1: the SKU or barcode is too long.",
    ]);
    expect(lines(`${"A".repeat(255)},1`)).toHaveLength(1);
  });

  it("refuses empty input", () => {
    expect(errors("")).toEqual(["Enter at least one line."]);
    expect(errors(" \n\t\n")).toEqual(["Enter at least one line."]);
  });

  it("refuses more lines than one adjustment may hold", () => {
    const text = (count: number) =>
      Array.from({ length: count }, (_, i) => `SKU-${i},1`).join("\n");
    expect(lines(text(MAX_ADJUSTMENT_LINES))).toHaveLength(
      MAX_ADJUSTMENT_LINES,
    );
    expect(errors(text(MAX_ADJUSTMENT_LINES + 1))).toEqual([
      `One adjustment can change at most ${MAX_ADJUSTMENT_LINES} items. Split the rest into another adjustment.`,
    ]);
  });

  it("refuses text too long to be a list of items without reading it", () => {
    expect(errors("A".repeat(MAX_ADJUSTMENT_TEXT_LENGTH + 1))).toEqual([
      `That is too much text for one adjustment. Enter at most ${MAX_ADJUSTMENT_LINES} lines.`,
    ]);
  });
});

describe("adjustment reasons and modes", () => {
  it("offers only reason codes Shopify accepts, each once", () => {
    const codes = ADJUSTMENT_REASONS.map((reason) => reason.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const code of codes) {
      expect(SHOPIFY_INVENTORY_REASONS).toContain(code);
    }
  });

  it("recognises its own reasons and modes only", () => {
    expect(isAdjustmentReason("damaged")).toBe(true);
    expect(isAdjustmentReason("movement_created")).toBe(false);
    expect(isAdjustmentReason(null)).toBe(false);
    expect(isAdjustmentMode("SET")).toBe(true);
    expect(isAdjustmentMode("set")).toBe(false);
    expect(isAdjustmentMode(undefined)).toBe(false);
  });

  it("labels a reason, and falls back to the code for one it does not offer", () => {
    expect(adjustmentReasonLabel("shrinkage")).toBe("Theft or loss");
    expect(adjustmentReasonLabel("correction")).toBe("Correction");
    expect(adjustmentReasonLabel("movement_created")).toBe("movement_created");
  });
});

describe("the shop's own reasons", () => {
  it("stores a name without the space around it or repeated inside it", () => {
    expect(normalizeReasonName("  Sent  to\tphoto\u00a0studio \n")).toBe(
      "Sent to photo studio",
    );
    expect(normalizeReasonName(" \t ")).toBe("");
    // Full-width letters pasted from another program read as the same name.
    expect(normalizeReasonName("\uff33\uff41\uff4d\uff50\uff4c\uff45")).toBe(
      "Sample",
    );
  });

  it("stores a name without the characters that draw nothing", () => {
    // Zero-width space, soft hyphen, right-to-left override, word joiner, a
    // direction mark and a Hangul filler: none of them shows on a page.
    expect(
      normalizeReasonName(
        "Sent\u200b to\u00ad pho\u202eto\u2060 st\u200eud\u3164io",
      ),
    ).toBe("Sent to photo studio");
    // A NUL or half a character the database would refuse outright.
    expect(normalizeReasonName("Photo\u0000 shoot\ud83d")).toBe("Photo shoot");
    expect(normalizeReasonName("\udc00Photo shoot")).toBe("Photo shoot");
    // No doubled or leading space is left where one was taken out.
    expect(normalizeReasonName("\u200b Sent \u200b to studio \u2060")).toBe(
      "Sent to studio",
    );
  });

  it("keeps the joiners and emoji selectors a name is spelled with", () => {
    // A woman mechanic is three code points joined by a zero-width joiner; the
    // warning sign is drawn as an emoji because of the selector after it.
    expect(normalizeReasonName("\u{1f469}\u200d\u{1f527} Repair")).toBe(
      "\u{1f469}\u200d\u{1f527} Repair",
    );
    expect(normalizeReasonName("\u26a0\ufe0f Damaged in store")).toBe(
      "\u26a0\ufe0f Damaged in store",
    );
    // Persian spells some words with a zero-width non-joiner.
    expect(
      normalizeReasonName("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"),
    ).toBe("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645");
  });

  it("stores no name that is made of nothing one can see", () => {
    expect(normalizeReasonName("\u200d")).toBe("");
    expect(normalizeReasonName(" \ufe0f \u200c\u200b ")).toBe("");
    expect(normalizeReasonName("\u0000")).toBe("");
  });

  it("treats names that differ only in what cannot be seen as one name", () => {
    for (const hidden of ["\u200d", "\u200c", "\ufe0f", "\ufe0e"]) {
      expect(reasonNameKey(normalizeReasonName(`Sam${hidden}ples`))).toBe(
        "samples",
      );
      expect(reasonNameKey(normalizeReasonName(`Samples${hidden}`))).toBe(
        "samples",
      );
    }
    // What a name is spelled with still tells two names apart.
    expect(reasonNameKey("\u{1f469}\u200d\u{1f527} Repair")).not.toBe(
      reasonNameKey("\u{1f527} Repair"),
    );
  });

  it("sees a built-in name or the history's own heading through hidden characters", () => {
    const hiddenOnes = [
      "\u200b", // zero-width space
      "\u00ad", // soft hyphen
      "\u202e", // right-to-left override
      "\u2060", // word joiner
      "\u200d", // zero-width joiner
      "\u200c", // zero-width non-joiner
      "\ufe0f", // emoji selector
      "\u0000", // NUL
    ];
    for (const hidden of hiddenOnes) {
      expect(isReversalName(normalizeReasonName(`Rever${hidden}sal`))).toBe(
        true,
      );
      expect(isReversalName(normalizeReasonName(`${hidden}Reversal`))).toBe(
        true,
      );
      expect(isReversalName(normalizeReasonName(`Reversal${hidden}`))).toBe(
        true,
      );
      expect(isBuiltInReasonName(normalizeReasonName(`Dam${hidden}aged`))).toBe(
        true,
      );
      expect(
        isBuiltInReasonName(normalizeReasonName(`Theft${hidden} or loss`)),
      ).toBe(true);
    }
    expect(isReversalName(normalizeReasonName("Rever sal"))).toBe(false);
  });

  it("keeps no joiner or selector where it has nothing to join or select", () => {
    // At the start of a name or straight after a space it draws nothing and
    // belongs to nothing (SEC189-F1).
    expect(normalizeReasonName("\u200d Reversal")).toBe("Reversal");
    expect(normalizeReasonName("\ufe0f Damaged")).toBe("Damaged");
    expect(normalizeReasonName("\u200dReversal")).toBe("Reversal");
    expect(normalizeReasonName("Theft \u200d or loss")).toBe("Theft or loss");
    expect(normalizeReasonName("Theft \u200c\ufe0f\u200d or \u200dloss")).toBe(
      "Theft or loss",
    );
    expect(normalizeReasonName("Samples \u200c")).toBe("Samples");
    // After something visible it stays, the last character of a name too.
    expect(normalizeReasonName("Repair \u{1f469}\u200d\u{1f527}")).toBe(
      "Repair \u{1f469}\u200d\u{1f527}",
    );
    expect(normalizeReasonName("Fragile \u26a0\ufe0f")).toBe(
      "Fragile \u26a0\ufe0f",
    );
  });

  it("compares names with no space or mark left over from what cannot be seen", () => {
    // A kept character before a space must not leave the space in the key.
    expect(reasonNameKey("Reversal\u200d ")).toBe("reversal");
    expect(reasonNameKey(" \u200dReversal")).toBe("reversal");
    expect(reasonNameKey("Theft\u200d \u200d or loss")).toBe("theft or loss");
    expect(isReversalName(normalizeReasonName("Reversal \u200d"))).toBe(true);
    expect(isReversalName(normalizeReasonName("\u200d Reversal"))).toBe(true);
    expect(
      isBuiltInReasonName(normalizeReasonName("Theft \u200d or loss")),
    ).toBe(true);
    expect(isBuiltInReasonName(normalizeReasonName("\ufe0f Damaged"))).toBe(
      true,
    );
  });

  it("reads a letter and its accent as one letter, whatever was hidden between them", () => {
    // "Cafe", something hidden, then a combining acute accent draws "Café"
    // (SEC189-F2).
    const cafe = "Caf\u00e9";
    expect(normalizeReasonName("Cafe\u200b\u0301")).toBe(cafe);
    expect(normalizeReasonName("Cafe\u00ad\u0301")).toBe(cafe);
    // A joiner is kept in the name, so it is the key that has to agree.
    expect(reasonNameKey(normalizeReasonName("Cafe\u200d\u0301"))).toBe(
      reasonNameKey(cafe),
    );
    expect(reasonNameKey(normalizeReasonName("Cafe\u200b\u0301"))).toBe(
      reasonNameKey(cafe),
    );
  });

  it("takes out the few blank characters Unicode does not list as ignorable", () => {
    // Braille blank, the interlinear annotation marks, an Egyptian format
    // control and the musical null notehead.
    expect(
      normalizeReasonName("Rever\u2800sal\ufff9\ufffa\ufffb\u{13430}\u{1d159}"),
    ).toBe("Reversal");
    expect(normalizeReasonName("\u2800")).toBe("");
  });

  it("allows no name longer than the ledger keeps with an adjustment", () => {
    expect(MAX_ADJUSTMENT_REASON_NAME_LENGTH).toBeLessThanOrEqual(
      MAX_REASON_LABEL_LENGTH,
    );
  });

  it("treats names that differ only in capitals as one name", () => {
    expect(reasonNameKey("Staff Purchase")).toBe(
      reasonNameKey("staff purchase"),
    );
    expect(reasonNameKey("Staff purchase")).not.toBe(
      reasonNameKey("Staff purchases"),
    );
  });

  it("recognises the built-in reasons by name, whatever the capitals", () => {
    expect(isBuiltInReasonName("Damaged")).toBe(true);
    expect(isBuiltInReasonName("THEFT OR LOSS")).toBe(true);
    expect(isBuiltInReasonName("Damaged in transit")).toBe(false);
  });

  it("knows the name the history gives an undone adjustment, whatever its capitals", () => {
    expect(isReversalName("Reversal")).toBe(true);
    expect(isReversalName("REVERSAL")).toBe(true);
    expect(isReversalName("Reversal of a count")).toBe(false);
  });

  it("never mistakes a built-in reason code for one of the shop's own reasons, or the other way round", () => {
    const value = ownReasonValue("cm3abc123");

    expect(readOwnReasonId(value)).toBe("cm3abc123");
    expect(isAdjustmentReason(value)).toBe(false);
    for (const reason of ADJUSTMENT_REASONS) {
      expect(readOwnReasonId(reason.code)).toBeNull();
    }
  });

  it.each([
    "own:",
    "own:has space",
    "own:../x",
    "own:a,b",
    `own:${"a".repeat(65)}`,
    "OWN:abc",
    " own:abc",
    "abc",
    "",
    null,
    undefined,
    7,
    ["own:abc"],
  ])("reads no reason ID from %j", (value) => {
    expect(readOwnReasonId(value)).toBeNull();
  });
});
