const TABLE_ELEMENTS = ["s-table-header", "s-table-header-row", "s-table-row"];

/**
 * Polaris reads a column's heading text when the table element is upgraded.
 * In a page the server rendered, the browser can upgrade the last heading
 * before its text has been parsed, so at phone width, where a table becomes a
 * list of labelled values, the last column loses its label. Announcing a
 * heading change after everything is in place makes Polaris read them again.
 */
export function refreshTableHeaders(root: ParentNode = document): void {
  root.querySelectorAll("s-table-header").forEach((header) => {
    header.dispatchEvent(
      new Event("table-header-attribute-change", { bubbles: true }),
    );
  });
}

/** Runs {@link refreshTableHeaders} once the table elements are defined. Returns a cancel function. */
export function refreshTableHeadersWhenReady(): () => void {
  let cancelled = false;
  const defined = TABLE_ELEMENTS.map((name) => customElements.whenDefined(name));
  void Promise.all(defined).then(() => {
    if (cancelled) return;
    requestAnimationFrame(() => {
      if (!cancelled) refreshTableHeaders();
    });
  });
  return () => {
    cancelled = true;
  };
}
