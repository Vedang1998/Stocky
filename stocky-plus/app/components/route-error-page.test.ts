import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RouteErrorPage } from "./RouteErrorPage";

function html(status: number): string {
  return renderToStaticMarkup(
    createElement(RouteErrorPage, {
      view: { status, title: "Something went wrong", message: "Try again." },
    }),
  );
}

describe("the page shown when a screen fails", () => {
  it("offers a Reload button that is easy to see and to press on a server error", () => {
    const markup = html(500);
    expect(markup).toContain("Reload");
    const button = markup.match(/<button[^>]*>/)?.[0] ?? "";
    expect(button).toContain("background:#303030");
    expect(button).toContain("color:#ffffff");
    expect(button).toContain("min-height:2.75rem");
    expect(button).toContain("padding:0.75rem 1.25rem");
  });

  it("offers no Reload button when reloading cannot help", () => {
    expect(html(404)).not.toContain("<button");
  });
});
