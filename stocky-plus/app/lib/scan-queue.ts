/**
 * Codes a scanner has sent that the page has not yet handed to the server.
 * First in, first out; each one is taken exactly once, so nothing typed while
 * an earlier code is being saved is lost or sent twice.
 */
export function createScanQueue<T>() {
  const waiting: T[] = [];
  return {
    push(item: T) {
      waiting.push(item);
    },
    take(): T | undefined {
      return waiting.shift();
    },
    get size() {
      return waiting.length;
    },
  };
}

export type ScanResult = {
  /** The code as scanned or typed. */
  code: string;
  ok: boolean;
  /** What the server said: what was counted, or why it was refused. */
  text: string;
};

/** Refusals listed one by one; any beyond this are counted in a closing line. */
export const MAX_LISTED_REFUSALS = 30;

/** Refusals kept at all, so a runaway scanner cannot grow the page without end. */
export const MAX_KEPT_REFUSALS = 500;

/**
 * Fold one scan's answer into what the page shows: refusals stay until the
 * merchant clears them, so a refusal is never covered by the scans after it,
 * and the latest success replaces the previous one.
 */
export function addScanResult(
  shown: { refused: ScanResult[]; last: ScanResult | null },
  result: ScanResult,
): { refused: ScanResult[]; last: ScanResult | null } {
  if (result.ok) return { refused: shown.refused, last: result };
  return {
    refused: [...shown.refused, result].slice(-MAX_KEPT_REFUSALS),
    last: shown.last,
  };
}

/** A scanned code that has not been answered yet, kept across a page reload. */
export type UnfinishedScan = {
  id: number;
  code: string;
  quantity: string;
  /** True once it was posted: whether it was counted is then unknown. */
  sent: boolean;
};

/**
 * Opens the storage. A browser that blocks site data refuses already when
 * `window.sessionStorage` is named, so it is only named inside a `try`.
 */
type OpenScanStorage = () => Pick<
  Storage,
  "getItem" | "setItem" | "removeItem"
>;

/**
 * One list per page. The path holds the count or transfer id, which belongs to
 * one shop, so two counts or two shops never share a list. The address query
 * is left out: it changes with a filter or an in-app link.
 */
export const scanStoreKey = (pathname: string) =>
  `propo-scan-queue:${pathname}`;

/** What a visit left unanswered, kept until the merchant dismisses it. */
export const leftOverKey = (pathname: string) =>
  `${scanStoreKey(pathname)}:left`;

export function readUnfinished(
  openStorage: OpenScanStorage,
  key: string,
): UnfinishedScan[] {
  try {
    const parsed: unknown = JSON.parse(openStorage().getItem(key) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is UnfinishedScan =>
        typeof entry?.code === "string" &&
        typeof entry?.quantity === "string" &&
        typeof entry?.sent === "boolean",
    );
  } catch {
    return [];
  }
}

export function writeUnfinished(
  openStorage: OpenScanStorage,
  key: string,
  scans: UnfinishedScan[],
): void {
  try {
    const storage = openStorage();
    if (scans.length === 0) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(scans));
  } catch {
    // Storage can be full or blocked; the queue still works without it.
  }
}

/** Scans of one code in one state, added up: thirty scans of an item are one line. */
export type UnfinishedGroup = {
  code: string;
  units: number;
  sent: boolean;
};

export function groupUnfinished(scans: UnfinishedScan[]): UnfinishedGroup[] {
  const groups = new Map<string, UnfinishedGroup>();
  for (const scan of scans) {
    const units = Number.parseInt(scan.quantity, 10);
    const key = `${scan.sent ? "sent" : "waiting"}\u0000${scan.code}`;
    const group = groups.get(key) ?? {
      code: scan.code,
      units: 0,
      sent: scan.sent,
    };
    group.units += Number.isFinite(units) ? units : 1;
    groups.set(key, group);
  }
  return [...groups.values()];
}

/**
 * What to do with a link the merchant clicked while scans were saving, once
 * saving has ended: go on to that page, unless a code was refused, in which
 * case stay so the refusal is seen before it is left behind.
 */
export function heldMoveAfterSaving(refusedCount: number): "go" | "stay" {
  return refusedCount === 0 ? "go" : "stay";
}

interface ScanFormLike {
  isConnected?: boolean;
  querySelector: (selector: string) => unknown;
  scrollIntoView?: (options?: { block?: "center" }) => void;
}

interface FocusableField {
  focus?: (options?: { preventScroll?: boolean }) => void;
}

/**
 * Puts the cursor back in the code field of the scan form and brings the form
 * into view, so the next scan lands there after the page was held or reset.
 * The form is scrolled, not the field: a Polaris field takes no box of its own
 * (`display: contents`), so scrolling it does nothing. Returns false when the
 * form or its field is not on the page.
 */
export function focusScanField(form: ScanFormLike | null): boolean {
  if (!form || form.isConnected === false) return false;
  const field = form.querySelector('[name="code"]') as FocusableField | null;
  if (!field) return false;
  form.scrollIntoView?.({ block: "center" });
  field.focus?.({ preventScroll: true });
  return true;
}
