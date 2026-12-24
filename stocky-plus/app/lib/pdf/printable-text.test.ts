import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  MISSING_LETTERS_NOTICE,
  MISSING_LETTER_MARK,
  drawsNothing,
  printableText,
} from "./printable-text";

const FONTS = path.join(process.cwd(), "app/assets/fonts/noto-sans");

describe("printableText", () => {
  it("leaves every letter the papers' font has as it was written", () => {
    const names = [
      "Café crème",
      "Łódź żółć",
      "İstanbul şeker",
      "Tiếng Việt ễ ế ợ ư đ",
      "Ελληνικά Ω",
      "Привет Яблоко",
      "€ 5 — “quoted” ’ • № ẞ",
      "SKU-0123/AB_9 #4",
      "two\nlines",
    ];
    for (const name of names) {
      expect(printableText(name)).toEqual({ text: name, replaced: false });
    }
  });

  it("joins a letter and its accent written apart, so it prints as one letter", () => {
    expect(printableText("Cafe\u0301")).toEqual({
      text: "Caf\u00e9",
      replaced: false,
    });
  });

  it("puts one mark where a run of letters the font lacks stood, never another letter", () => {
    expect(printableText("日本語の商品 Tシャツ")).toEqual({
      text: `${MISSING_LETTER_MARK} T${MISSING_LETTER_MARK}`,
      replaced: true,
    });
    expect(printableText("منتج عربي").text).toBe(
      `${MISSING_LETTER_MARK} ${MISSING_LETTER_MARK}`,
    );
    expect(printableText("Cap 🧢 emoji").text).toBe(
      `Cap ${MISSING_LETTER_MARK} emoji`,
    );
  });

  it("keeps the readable part of a code that has one odd character", () => {
    expect(printableText("SKU-日本-7").text).toBe(
      `SKU-${MISSING_LETTER_MARK}-7`,
    );
  });

  it("prints a tab as a space and drops other control codes, with no mark and no notice", () => {
    expect(printableText("Line one\tcolumn\r\nnext\u0007\u0085")).toEqual({
      text: "Line one column\nnext",
      replaced: false,
    });
  });

  it("drops characters that draw nothing without marking the paper", () => {
    expect(printableText("a\u200Bb\u200Dc\uFE0F\uFEFF")).toEqual({
      text: "abc",
      replaced: false,
    });
  });

  it("says in one sentence what the mark means and what to use instead", () => {
    expect(MISSING_LETTERS_NOTICE).toBe(
      "Some names use letters this paper can't show. Use the SKU or barcode to identify those items.",
    );
  });

  it.each(["NotoSans_400Regular.ttf", "NotoSans_700Bold.ttf"])(
    "agrees with the letters in %s, for every code point it has or lacks",
    async (file) => {
      // @ts-expect-error fontkit ships no types here; only characterSet is used
      const { create } = (await import("fontkit")) as unknown as {
        create: (bytes: Buffer) => { characterSet: number[] };
      };
      const font = create(readFileSync(path.join(FONTS, file)));
      const has = new Set(font.characterSet);
      for (let codePoint = 0x20; codePoint <= 0x1ffff; codePoint++) {
        if (codePoint >= 0xd800 && codePoint <= 0xdfff) continue;
        const char = String.fromCodePoint(codePoint);
        if (drawsNothing(codePoint)) continue;
        if (codePoint >= 0x7f && codePoint <= 0x9f) continue;
        if (char.normalize("NFC") !== char) continue;
        expect(
          printableText(char).replaced,
          `U+${codePoint.toString(16)}`,
        ).toBe(!has.has(codePoint));
      }
    },
  );
});
