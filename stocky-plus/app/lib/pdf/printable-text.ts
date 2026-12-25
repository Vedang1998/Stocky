/**
 * What the printed papers can show, and what they show instead.
 *
 * The papers use Noto Sans (Latin with Vietnamese, Greek and Cyrillic). A name
 * in another script has no letters in that font. Left alone, the renderer
 * draws some other glyph in their place, which reads as a different word, so
 * every letter the font lacks is replaced here by one mark that cannot be
 * mistaken for a letter, and the paper says so.
 */

/** Pairs of first and last code point of each run the font covers. */
const COVERED: readonly number[] = [
  0x0, 0x0, 0xd, 0xd, 0x20, 0x7e, 0xa0, 0x377, 0x37a, 0x37f, 0x384, 0x38a,
  0x38c, 0x38c, 0x38e, 0x3a1, 0x3a3, 0x3e1, 0x3f0, 0x52f, 0x900, 0x97f, 0x10fb,
  0x10fb, 0x1ab0, 0x1ac0, 0x1ac5, 0x1ac5, 0x1ac7, 0x1ace, 0x1c80, 0x1c88,
  0x1d00, 0x1df9, 0x1dfb, 0x1f15, 0x1f18, 0x1f1d, 0x1f20, 0x1f45, 0x1f48,
  0x1f4d, 0x1f50, 0x1f57, 0x1f59, 0x1f59, 0x1f5b, 0x1f5b, 0x1f5d, 0x1f5d,
  0x1f5f, 0x1f7d, 0x1f80, 0x1fb4, 0x1fb6, 0x1fc4, 0x1fc6, 0x1fd3, 0x1fd6,
  0x1fdb, 0x1fdd, 0x1fef, 0x1ff2, 0x1ff4, 0x1ff6, 0x1ffe, 0x2000, 0x2064,
  0x2066, 0x2071, 0x2074, 0x208e, 0x2090, 0x209c, 0x20a0, 0x20c0, 0x20f0,
  0x20f0, 0x2100, 0x215f, 0x2183, 0x2184, 0x2189, 0x2189, 0x2212, 0x2212,
  0x25cc, 0x25cc, 0x2c60, 0x2c7f, 0x2de0, 0x2e5d, 0xa640, 0xa69f, 0xa700,
  0xa7ca, 0xa7d0, 0xa7d1, 0xa7d3, 0xa7d3, 0xa7d5, 0xa7d9, 0xa7f2, 0xa7ff,
  0xa8ff, 0xa8ff, 0xa92e, 0xa92e, 0xab30, 0xab6b, 0xfb00, 0xfb06, 0xfe00,
  0xfe00, 0xfe20, 0xfe2f, 0xfeff, 0xfeff, 0xfffc, 0xfffd, 0x10780, 0x10785,
  0x10787, 0x107b0, 0x107b2, 0x107ba, 0x1df00, 0x1df1e,
];

/** The mark printed in place of a letter the font lacks. */
export const MISSING_LETTER_MARK = "\uFFFD";

/** The line printed once on a paper that has any such mark. */
export const MISSING_LETTERS_NOTICE =
  "Some names use letters this paper can't show. Use the SKU or barcode to identify those items.";

/** Joiners, variation selectors, direction marks and the like draw nothing. */
export function drawsNothing(codePoint: number): boolean {
  return (
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2060 && codePoint <= 0x2064) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    codePoint === 0xfeff
  );
}

function isCovered(codePoint: number): boolean {
  let low = 0;
  let high = COVERED.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (codePoint < COVERED[middle * 2]) high = middle - 1;
    else if (codePoint > COVERED[middle * 2 + 1]) low = middle + 1;
    else return true;
  }
  return false;
}

/**
 * The text as the font can print it. Letters it lacks become one mark per
 * run, never another letter. `replaced` says whether any did.
 */
export function printableText(text: string): {
  text: string;
  replaced: boolean;
} {
  const composed = text.normalize("NFC");
  let out = "";
  let replaced = false;
  let inRun = false;
  for (const char of composed) {
    const codePoint = char.codePointAt(0)!;
    if (drawsNothing(codePoint)) continue;
    // A tab, as pasted from a spreadsheet, is a gap; other control codes draw nothing.
    if (codePoint < 0x20 && char !== "\n") {
      if (char === "\t") {
        out += " ";
        inRun = false;
      }
      continue;
    }
    if (codePoint >= 0x7f && codePoint <= 0x9f) continue;
    if (char === "\n" || isCovered(codePoint)) {
      out += char;
      inRun = false;
    } else {
      if (!inRun) out += MISSING_LETTER_MARK;
      replaced = inRun = true;
    }
  }
  return { text: out, replaced };
}
