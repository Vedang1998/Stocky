/**
 * The shared line table renders a computer table and phone rows on the
 * server, so the first paint fits either screen.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LineTable, watchLayout, type LineColumn } from "./lines/LineTable";

type Row = {
  id: string;
  name: string;
  ordered: number;
  sold30: number;
  cost: string;
  margin: string;
};

const rows: Row[] = [
  {
    id: "a",
    name: "Trail Shoe - 9",
    ordered: 24,
    sold30: 18,
    cost: "$32.00",
    margin: "54.3%",
  },
  {
    id: "b",
    name: "Wool Sock - M",
    ordered: 60,
    sold30: 9,
    cost: "$4.10",
    margin: "71.0%",
  },
];

const columns: LineColumn<Row>[] = [
  {
    key: "ordered",
    label: "Ordered",
    format: "numeric",
    render: (r) => r.ordered,
    phone: "key",
  },
  {
    key: "sold30",
    label: "Sold 30 days",
    format: "numeric",
    render: (r) => r.sold30,
    phone: "key",
  },
  {
    key: "cost",
    label: "Unit cost",
    format: "currency",
    render: (r) => r.cost,
  },
  { key: "margin", label: "Margin", render: (r) => r.margin },
];

function render(
  props: Partial<Parameters<typeof LineTable<Row>>[0]> = {},
): string {
  return renderToStaticMarkup(
    createElement(LineTable<Row>, {
      rows,
      rowKey: (row) => row.id,
      product: (row) => ({
        name: row.name,
        subtitle: `SKU ${row.id}`,
        imageUrl: null,
      }),
      columns,
      ...props,
    }),
  );
}

const count = (html: string, text: string) => html.split(text).length - 1;

describe("LineTable", () => {
  it("renders the table for wide containers and phone rows for narrow ones", () => {
    const html = render();
    expect(html).toContain(
      'display="@container (inline-size &gt;= 600px) auto, none"',
    );
    expect(html).toContain(
      'display="@container (inline-size &gt;= 600px) none, auto"',
    );
    expect(count(html, "<s-table-row")).toBe(2);
    expect(html).toContain(">Unit cost</s-table-header>");
    expect(html).toContain(">Margin</s-table-header>");
  });

  it("shows key columns on each phone row and keeps the rest behind a tap", () => {
    const html = render();
    const phone = html.slice(html.indexOf("none, auto"));
    expect(count(phone, ">Sold 30 days<")).toBe(2);
    expect(count(phone, "More details</s-button>")).toBe(2);
    const [row] = phone.split("More details</s-button>");
    const closed = row.slice(row.indexOf('<s-box display="none">'));
    expect(closed).toContain(">Unit cost<");
    expect(closed).toContain(">Margin<");
    expect(closed).not.toContain(">Sold 30 days<");
  });

  it("keeps a field in a column behind the tap in the form (R322-4)", () => {
    const html = render({
      columns: [
        {
          key: "cost",
          label: "Unit cost",
          render: (r) => createElement("input", { name: `cost-${r.id}` }),
        },
      ],
    });
    const phone = html.slice(html.indexOf("none, auto"));
    expect(count(phone, 'name="cost-a"')).toBe(1);
  });

  it("offers no tap when every column is in the compact row", () => {
    const html = render({ columns: columns.filter((c) => c.phone === "key") });
    expect(html).not.toContain("More details");
  });

  it("hands the tap to the caller's detail view when given one", () => {
    const html = render({ onOpen: () => {} });
    expect(count(html, ">Details</s-button>")).toBe(2);
    expect(html).not.toContain("More details");
  });

  it("puts what can be done with a row beside the product, where a wide table never hides it, and last on a phone", () => {
    const html = render({
      actions: (row) => createElement("s-button", null, `Edit ${row.id}`),
    });
    const [table, phone] = html.split("none, auto");
    expect(table).toMatch(
      />Product<\/s-table-header><s-table-header>Actions<\/s-table-header><s-table-header[^>]*>Ordered</,
    );
    expect(table).toContain("<s-table-cell><s-button>Edit a</s-button>");
    expect(phone.indexOf("Edit a")).toBeGreaterThan(
      phone.indexOf("More details"),
    );
    expect(phone.indexOf("Edit a")).toBeLessThan(phone.indexOf("Wool Sock"));
  });

  it("adds a tick box per row that submits the row key", () => {
    const html = render({
      selection: {
        name: "variant",
        isSelected: (row) => row.id === "b",
        label: (row) => `Select ${row.name}`,
        onChange: () => {},
      },
    });
    expect(html).toContain('accessibilityLabel="Select Trail Shoe - 9"');
    expect(html).toContain('name="variant" value="a"');
    expect(count(html, 'value="b"')).toBe(2);
    expect(count(html, 'checked="true"')).toBe(2);
  });

  it("leaves the computer headers plain, with a Product heading and a photo, by default", () => {
    const html = render();
    expect(html).toContain(">Product</s-table-header>");
    expect(html).not.toContain("<s-link");
    expect(html).toContain("<s-thumbnail");
  });

  it("makes headers sort links when given one, with the current direction", () => {
    const sort = (state: "asc" | "desc" | null) => ({
      href: "/sorted",
      state,
      accessibilityLabel: "Sort by Ordered",
    });
    const html = render({
      productLabel: "Item",
      productSort: sort(null),
      columns: [{ ...columns[0], sort: sort("desc") }, columns[1]],
    });
    expect(html).toContain(
      '<s-link href="/sorted" accessibilityLabel="Sort by Ordered">Item</s-link>',
    );
    expect(html).toContain(">Ordered ↓</s-link>");
    expect(html).not.toContain(">Sold 30 days</s-link>");
  });

  it("leaves out the photo when asked, and shows a toolbar only on a phone", () => {
    const html = render({
      showPhoto: false,
      phoneToolbar: createElement("s-select", { label: "Sort rows by" }),
    });
    expect(html).not.toContain("<s-thumbnail");
    expect(count(html, 'label="Sort rows by"')).toBe(1);
    expect(html.indexOf('label="Sort rows by"')).toBeGreaterThan(
      html.indexOf("none, auto"),
    );
  });

  it("keeps the name column at least 240px wide unless told otherwise", () => {
    expect(render()).toContain('minInlineSize="240px"');
    expect(render({ productMinWidth: "120px" })).toContain(
      'minInlineSize="120px"',
    );
  });

  it("shows the empty state instead of an empty table", () => {
    const html = render({
      rows: [],
      empty: createElement("s-paragraph", null, "No products yet."),
    });
    expect(html).toBe("<s-paragraph>No products yet.</s-paragraph>");
  });
});

describe("watchLayout (R322-1)", () => {
  let resize: (width: number) => void = () => {};
  const disconnect = vi.fn();

  function containerOf(width: number): Element {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(
          notify: (entries: Array<{ contentRect: { width: number } }>) => void,
        ) {
          resize = (next) => notify([{ contentRect: { width: next } }]);
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    return { getBoundingClientRect: () => ({ width }) } as Element;
  }

  afterEach(() => vi.unstubAllGlobals());

  it("follows the width and ignores the zero width of a removed container", () => {
    const report = vi.fn();
    watchLayout(containerOf(1264), 600, report);
    resize(390);
    resize(0);
    resize(600);
    expect(report.mock.calls).toEqual([["table"], ["phone"], ["table"]]);
  });

  it("forgets the layout when it stops, so the next container is measured", () => {
    const report = vi.fn();
    const stop = watchLayout(containerOf(390), 600, report);
    stop();
    expect(disconnect).toHaveBeenCalled();
    expect(report.mock.calls).toEqual([["phone"], [null]]);
  });
});
