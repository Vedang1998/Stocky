/**
 * The shared line table renders a computer table and phone rows on the
 * server, so the first paint fits either screen.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LineTable, type LineColumn } from "./lines/LineTable";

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
  { key: "margin", label: "Margin", render: (r) => r.margin, phone: "hidden" },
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
    expect(phone).not.toContain(">Unit cost<");
    expect(phone).not.toContain(">Margin<");
    expect(count(phone, "More details</s-button>")).toBe(2);
  });

  it("offers no tap when every other column is hidden on a phone", () => {
    const html = render({
      columns: columns.filter((c) => c.phone !== undefined),
    });
    expect(html).not.toContain("More details");
  });

  it("hands the tap to the caller's detail view when given one", () => {
    const html = render({ onOpen: () => {} });
    expect(count(html, ">Details</s-button>")).toBe(2);
    expect(html).not.toContain("More details");
  });

  it("adds a tick box per row that submits the row key", () => {
    const html = render({
      selection: {
        name: "variant",
        isSelected: (row) => row.id === "b",
        label: (row) => `Select ${row.name}`,
      },
    });
    expect(html).toContain('accessibilityLabel="Select Trail Shoe - 9"');
    expect(html).toContain('name="variant" value="a"');
    expect(count(html, 'value="b"')).toBe(2);
    expect(count(html, 'checked="true"')).toBe(2);
  });

  it("shows the empty state instead of an empty table", () => {
    const html = render({
      rows: [],
      empty: createElement("s-paragraph", null, "No products yet."),
    });
    expect(html).toBe("<s-paragraph>No products yet.</s-paragraph>");
  });
});
