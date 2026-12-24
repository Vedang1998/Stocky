import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isValidElement, type ReactElement } from "react";
import * as reactPdf from "@react-pdf/renderer";
import type { DocumentProps } from "@react-pdf/renderer";
import { describe, expect, it } from "vitest";
import { runtimeImagePaths } from "../../../scripts/release/runtime-files";
import {
  PDF_STYLES,
  buildPrintable,
  pageFooter,
  renderPdf,
} from "./document.server";
import { MISSING_LETTERS_NOTICE } from "./printable-text";

const ROOT = process.cwd();
const FONTS = "app/assets/fonts/noto-sans";

function texts(node: unknown): string[] {
  if (typeof node === "string") return [node];
  if (Array.isArray(node)) return node.flatMap(texts);
  if (isValidElement(node)) {
    return texts((node.props as { children?: unknown }).children);
  }
  return [];
}

function paper(...names: string[]): ReactElement<DocumentProps> {
  const { Document, Page, Text } = reactPdf;
  return (
    <Document>
      <Page style={PDF_STYLES.page}>
        {names.map((name) => (
          <Text key={name}>{name}</Text>
        ))}
        {pageFooter(reactPdf, "Purchase order PO-1")}
      </Page>
    </Document>
  );
}

describe("the fonts of the printed papers", () => {
  it("ship in the repository with their license next to them", () => {
    for (const file of [
      "NotoSans_400Regular.ttf",
      "NotoSans_700Bold.ttf",
      "OFL.txt",
    ]) {
      expect(existsSync(path.join(ROOT, FONTS, file)), file).toBe(true);
    }
    expect(readFileSync(path.join(ROOT, FONTS, "OFL.txt"), "utf8")).toContain(
      "SIL Open Font License, Version 1.1",
    );
  });

  it("are inside a folder the runtime image copies, so the deployed app has them", () => {
    const copied = runtimeImagePaths(
      readFileSync(path.join(ROOT, "Dockerfile"), "utf8"),
    );
    expect(
      copied.some((included) => `${FONTS}/x`.startsWith(`${included}/`)),
    ).toBe(true);
  });

  it("are the only fonts the papers use, not the built-in Helvetica", async () => {
    const bytes = await renderPdf(() => paper("Café"));
    const pdf = Buffer.from(bytes).toString("latin1");
    expect(pdf).toMatch(/\+NotoSans-Regular/);
    expect(pdf).toMatch(/\+NotoSans-Bold/);
    expect(pdf).not.toContain("Helvetica");
  });

  it("print an ordinary paper exactly as built, with no extra line", () => {
    const built = paper("Café crème", "Łódź żółć");
    const text = texts(buildPrintable(reactPdf, () => built));
    expect(text).toContain("Łódź żółć");
    expect(text).not.toContain(MISSING_LETTERS_NOTICE);
  });

  it("mark letters they lack and say so once, at the end of the last page", () => {
    const built = buildPrintable(reactPdf, () => paper("日本語", "Cap 🧢"));
    const text = texts(built);
    expect(text).toContain("\uFFFD");
    expect(text).toContain("Cap \uFFFD");
    expect(
      text.filter((piece) => piece === MISSING_LETTERS_NOTICE),
    ).toHaveLength(1);
    expect(text.indexOf(MISSING_LETTERS_NOTICE)).toBeGreaterThan(
      text.indexOf("Cap \uFFFD"),
    );
  });

  it("mark letters they lack in the page footer too", () => {
    const { Document, Page } = reactPdf;
    const built = buildPrintable(reactPdf, () => (
      <Document>
        <Page>{pageFooter(reactPdf, "Purchase order 日本")}</Page>
      </Document>
    ));
    expect(texts(built)).toContain(MISSING_LETTERS_NOTICE);
    const page = (
      built.props as { children: ReactElement<{ children: unknown }> }
    ).children;
    const footer = page.props.children as ReactElement<{
      render: (page: { pageNumber: number; totalPages: number }) => string;
    }>;
    expect(footer.props.render({ pageNumber: 1, totalPages: 2 })).toBe(
      "Purchase order \uFFFD · Page 1 of 2",
    );
  });

  it("lay out a name with marks without failing", async () => {
    const bytes = await renderPdf(() => paper("日本語 منتج 🧢", "Łódź"));
    expect(Buffer.from(bytes).subarray(0, 5).toString()).toBe("%PDF-");
  });
});
