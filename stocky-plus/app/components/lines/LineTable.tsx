import { useEffect, useRef, useState, type ReactNode } from "react";

/** Where a column shows on a phone: in the compact row, or behind the tap. */
export type PhonePlacement = "key" | "more";

/** A header that sorts the table: the caller owns the link and the state. */
export type ColumnSort = {
  href: string;
  /** How the table is sorted by this column now, or null when it is not. */
  state: "asc" | "desc" | null;
  accessibilityLabel: string;
};

export type LineColumn<Row> = {
  key: string;
  label: string;
  /** Makes the computer header a sort link. Phones sort with `phoneToolbar`. */
  sort?: ColumnSort;
  format?: "base" | "numeric" | "currency";
  render: (row: Row) => ReactNode;
  /** Defaults to "more". Keep "key" to four or five columns. */
  phone?: PhonePlacement;
};

export type LineProduct = {
  name: string;
  /** Variant title, SKU or other codes under the name. */
  subtitle?: string | null;
  /** Under the name on a phone row only, such as a variant and SKU the computer table has as columns. */
  phoneSubtitle?: string | null;
  imageUrl?: string | null;
  /** Badges or warnings shown beside the name. */
  badges?: ReactNode;
};

/** Ticked rows are the caller's state: the boxes always show `isSelected`. */
export type LineSelection<Row> = {
  /** Form field name; each ticked row submits its key under it. */
  name: string;
  isSelected: (row: Row) => boolean;
  /** Accessible label, such as "Select Trail Shoe - 9". */
  label: (row: Row) => string;
  onChange: (key: string, selected: boolean) => void;
};

export type LineTableProps<Row> = {
  rows: readonly Row[];
  rowKey: (row: Row) => string;
  product: (row: Row) => LineProduct;
  columns: readonly LineColumn<Row>[];
  /**
   * What can be done with a row. On a computer they follow the product, so a
   * table wider than the window never hides them; on a phone they are last.
   */
  actions?: (row: Row) => ReactNode;
  /**
   * Adds a tick-box column on a computer and a tick box on each phone row.
   * Read the submitted keys as a set: until the width is measured both layouts
   * are in the form, so a row that starts ticked is in it twice.
   */
  selection?: LineSelection<Row>;
  /**
   * What a phone tap does. Without it the tap shows the row's "more" columns
   * in place; with it the caller opens its own detail view, which must not
   * repeat the name of a field in a "more" column: that field is still sent.
   */
  onOpen?: (row: Row) => void;
  /** Below this width (in pixels) of the surrounding container, rows become phone rows. */
  phoneBelow?: number;
  /** Shown instead of the table when there are no rows. */
  empty?: ReactNode;
  /** Heading of the name column on a computer. Defaults to "Product". */
  productLabel?: string;
  /** Makes the name column's computer header a sort link. */
  productSort?: ColumnSort;
  /** Least width of the name column on a computer. Defaults to 240px. */
  productMinWidth?: `${number}px`;
  /** False leaves out the photo, for lines that are not products. Defaults to true. */
  showPhoto?: boolean;
  /** Shown above the phone rows, such as a sort control. Not on a computer. */
  phoneToolbar?: ReactNode;
};

const PRODUCT_MIN_WIDTH = "240px";

/**
 * Full-width line table on a computer; on a phone, one compact row per line
 * with photo, name, badges and the "key" columns, and a tap for the rest.
 * The server renders both layouts and the container width shows one, so the
 * first paint already fits the screen; once the width is measured only the
 * fitting layout stays, so a field inside a column is in the form once, on a
 * phone also while its row is closed.
 *
 * Crossing `phoneBelow` (turning a phone sideways) swaps the layouts, which
 * drops text typed into a column's field and not kept in the caller's state.
 */
export function LineTable<Row>({
  rows,
  rowKey,
  product,
  columns,
  actions,
  selection,
  onOpen,
  phoneBelow = 600,
  empty,
  productLabel = "Product",
  productSort,
  showPhoto = true,
  productMinWidth = PRODUCT_MIN_WIDTH,
  phoneToolbar,
}: LineTableProps<Row>) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const layout = useMeasuredLayout(container, phoneBelow);
  if (rows.length === 0 && empty) return <>{empty}</>;
  return (
    <s-query-container ref={setContainer}>
      {layout !== "phone" && (
        <s-box
          display={`@container (inline-size >= ${phoneBelow}px) auto, none`}
        >
          <DesktopTable
            rows={rows}
            rowKey={rowKey}
            product={product}
            columns={columns}
            actions={actions}
            selection={selection}
            productLabel={productLabel}
            productSort={productSort}
            showPhoto={showPhoto}
            productMinWidth={productMinWidth}
          />
        </s-box>
      )}
      {layout !== "table" && (
        <s-box
          display={`@container (inline-size >= ${phoneBelow}px) none, auto`}
        >
          <s-stack direction="block" gap="small-200">
            {phoneToolbar}
            {rows.map((row) => (
              <PhoneLineRow
                key={rowKey(row)}
                row={row}
                rowKey={rowKey(row)}
                product={product(row)}
                columns={columns}
                actions={actions}
                selection={selection}
                onOpen={onOpen}
                showPhoto={showPhoto}
              />
            ))}
          </s-stack>
        </s-box>
      )}
    </s-query-container>
  );
}

type Layout = "table" | "phone";

/**
 * Reports which layout fits the container, now and whenever its width changes.
 * Stopping reports null: a later container has to be measured afresh.
 */
export function watchLayout(
  container: Element,
  phoneBelow: number,
  report: (layout: Layout | null) => void,
): () => void {
  const measure = (width: number) => {
    // No width means not on the screen, such as inside a closed tab.
    if (width > 0) report(width >= phoneBelow ? "table" : "phone");
  };
  measure(container.getBoundingClientRect().width);
  const observer = new ResizeObserver(([entry]) =>
    measure(entry.contentRect.width),
  );
  observer.observe(container);
  return () => {
    observer.disconnect();
    report(null);
  };
}

/** Null until measured, and while the table is empty and has no container. */
function useMeasuredLayout(
  container: HTMLElement | null,
  phoneBelow: number,
): Layout | null {
  const [layout, setLayout] = useState<Layout | null>(null);
  useEffect(
    () =>
      container ? watchLayout(container, phoneBelow, setLayout) : undefined,
    [container, phoneBelow],
  );
  return layout;
}

function DesktopTable<Row>({
  rows,
  rowKey,
  product,
  columns,
  actions,
  selection,
  productLabel,
  productSort,
  showPhoto,
  productMinWidth,
}: Pick<
  LineTableProps<Row>,
  "rows" | "rowKey" | "product" | "columns" | "actions" | "selection"
> & {
  productLabel: string;
  productSort?: ColumnSort;
  showPhoto: boolean;
  productMinWidth: `${number}px`;
}) {
  return (
    <s-table>
      <s-table-header-row>
        {selection && (
          <s-table-header>
            <s-text accessibilityVisibility="exclusive">Select</s-text>
          </s-table-header>
        )}
        <s-table-header listSlot="primary">
          <HeaderLabel label={productLabel} sort={productSort} />
        </s-table-header>
        {actions && <s-table-header>Actions</s-table-header>}
        {columns.map((column) => (
          <s-table-header key={column.key} format={column.format ?? "base"}>
            <HeaderLabel label={column.label} sort={column.sort} />
          </s-table-header>
        ))}
      </s-table-header-row>
      <s-table-body>
        {rows.map((row) => {
          const key = rowKey(row);
          return (
            <s-table-row key={key}>
              {selection && (
                <s-table-cell>
                  <SelectBox rowKey={key} row={row} selection={selection} />
                </s-table-cell>
              )}
              <s-table-cell>
                <s-box minInlineSize={productMinWidth}>
                  <ProductCell product={product(row)} showPhoto={showPhoto} />
                </s-box>
              </s-table-cell>
              {actions && <s-table-cell>{actions(row)}</s-table-cell>}
              {columns.map((column) => (
                <s-table-cell key={column.key}>
                  {column.render(row)}
                </s-table-cell>
              ))}
            </s-table-row>
          );
        })}
      </s-table-body>
    </s-table>
  );
}

function HeaderLabel({ label, sort }: { label: string; sort?: ColumnSort }) {
  if (!sort) return <>{label}</>;
  const arrow = sort.state === "asc" ? " ↑" : sort.state === "desc" ? " ↓" : "";
  return (
    <s-link href={sort.href} accessibilityLabel={sort.accessibilityLabel}>
      {label}
      {arrow}
    </s-link>
  );
}

export function ProductThumb({ imageUrl }: { imageUrl?: string | null }) {
  return <s-thumbnail size="small" src={imageUrl ?? undefined} alt="" />;
}

function ProductCell({
  product,
  showPhoto = true,
  phone = false,
}: {
  product: LineProduct;
  showPhoto?: boolean;
  phone?: boolean;
}) {
  const subtitle = [product.subtitle, phone ? product.phoneSubtitle : null]
    .filter(Boolean)
    .join(" · ");
  return (
    <s-grid
      gridTemplateColumns={showPhoto ? "auto 1fr" : "1fr"}
      gap="small-200"
      alignItems="center"
    >
      {showPhoto && <ProductThumb imageUrl={product.imageUrl} />}
      <s-stack direction="block" gap="small-400">
        <s-text type="strong">{product.name}</s-text>
        {subtitle && <s-text color="subdued">{subtitle}</s-text>}
        {product.badges}
      </s-stack>
    </s-grid>
  );
}

function SelectBox<Row>({
  row,
  rowKey,
  selection,
}: {
  row: Row;
  rowKey: string;
  selection: LineSelection<Row>;
}) {
  const ref = useRef<HTMLElementTagNameMap["s-checkbox"]>(null);
  const { onChange } = selection;
  const selected = selection.isSelected(row);
  useEffect(() => {
    // Once clicked, the element keeps its own state and ignores the attribute.
    if (ref.current) ref.current.checked = selected;
  });
  useEffect(() => {
    // React 18 does not pass a Polaris element's change event to onChange.
    const box = ref.current;
    if (!box) return;
    const changed = () => onChange(rowKey, Boolean(box.checked));
    box.addEventListener("change", changed);
    return () => box.removeEventListener("change", changed);
  }, [onChange, rowKey]);
  return (
    <s-checkbox
      ref={ref}
      name={selection.name}
      value={rowKey}
      accessibilityLabel={selection.label(row)}
      {...(selected ? { checked: true } : {})}
    />
  );
}

function NumberTile({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}) {
  return (
    <s-stack direction="block" gap="none">
      <s-text color="subdued">{label}</s-text>
      <s-text type="strong">{children}</s-text>
    </s-stack>
  );
}

function PhoneLineRow<Row>({
  row,
  rowKey,
  product,
  columns,
  actions,
  selection,
  onOpen,
  showPhoto,
}: {
  row: Row;
  rowKey: string;
  product: LineProduct;
  columns: readonly LineColumn<Row>[];
  actions?: (row: Row) => ReactNode;
  selection?: LineSelection<Row>;
  onOpen?: (row: Row) => void;
  showPhoto: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const keyColumns = columns.filter((column) => column.phone === "key");
  const moreColumns = columns.filter(
    (column) => (column.phone ?? "more") === "more",
  );
  const canExpand = !onOpen && moreColumns.length > 0;
  const tapLabel = onOpen
    ? "Details"
    : expanded
      ? "Fewer details"
      : "More details";
  return (
    <s-box border="base" borderRadius="base" padding="small-200">
      <s-stack direction="block" gap="small-200">
        <s-grid
          gridTemplateColumns={selection ? "auto 1fr" : "1fr"}
          gap="small-200"
          alignItems="center"
        >
          {selection && (
            <SelectBox rowKey={rowKey} row={row} selection={selection} />
          )}
          <ProductCell product={product} showPhoto={showPhoto} phone />
        </s-grid>
        {keyColumns.length > 0 && (
          <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="small-200">
            {keyColumns.map((column) => (
              <NumberTile key={column.key} label={column.label}>
                {column.render(row)}
              </NumberTile>
            ))}
          </s-grid>
        )}
        {moreColumns.length > 0 && (
          // Hidden, not removed, so a field in one of these columns is
          // submitted and keeps its text while the row is closed.
          <s-box display={expanded ? "auto" : "none"}>
            <s-stack direction="block" gap="small-200">
              <s-divider />
              <s-grid gridTemplateColumns="1fr 1fr 1fr" gap="small-200">
                {moreColumns.map((column) => (
                  <NumberTile key={column.key} label={column.label}>
                    {column.render(row)}
                  </NumberTile>
                ))}
              </s-grid>
            </s-stack>
          </s-box>
        )}
        {(onOpen || canExpand || actions) && (
          <s-stack direction="inline" gap="small-200">
            {(onOpen || canExpand) && (
              <s-button
                variant="tertiary"
                accessibilityLabel={`${tapLabel} for ${product.name}`}
                onClick={() => (onOpen ? onOpen(row) : setExpanded(!expanded))}
              >
                {tapLabel}
              </s-button>
            )}
            {actions?.(row)}
          </s-stack>
        )}
      </s-stack>
    </s-box>
  );
}
