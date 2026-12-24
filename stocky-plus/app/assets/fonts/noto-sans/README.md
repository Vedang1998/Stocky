# Noto Sans for the printed papers

`NotoSans_400Regular.ttf` and `NotoSans_700Bold.ttf` are Noto Sans 2022
(npm `@expo-google-fonts/noto-sans@0.4.2`), licensed under the SIL Open Font
License 1.1 (`OFL.txt`, no reserved font name). They cover Latin (with
Vietnamese), Greek and Cyrillic. The papers read them from disk; nothing is
fetched when a paper is printed.

The license header names no Reserved Font Name, so a changed file may keep the name.

One change was made to both files (checked against the originals: every
letter outline, width and the character map are byte-for-byte the same; only the
vertical metrics, and the `head` modified date and checksum that saving
rewrites, differ): the vertical metrics (hhea, OS/2 typo and
win ascent and descent) are set to ascent 840, descent 250, line gap 0, so a
line is about as tall as the Helvetica the papers used before and ordinary
papers keep their page breaks. The letters themselves are untouched. To redo
it from a fresh download:

```python
from fontTools.ttLib import TTFont
f = TTFont("NotoSans_400Regular.ttf")
f["hhea"].ascent, f["hhea"].descent, f["hhea"].lineGap = 840, -250, 0
o = f["OS/2"]
o.sTypoAscender, o.sTypoDescender, o.sTypoLineGap = 840, -250, 0
o.usWinAscent, o.usWinDescent = 840, 250
f.save("NotoSans_400Regular.ttf")
```

Letters outside these scripts (Japanese, Chinese, Korean, Arabic, Hebrew, Thai,
emoji) are not in the font. `app/lib/pdf/printable-text.ts` prints one mark in
their place; its list of covered code points is checked against these files by
`printable-text.test.ts`.
