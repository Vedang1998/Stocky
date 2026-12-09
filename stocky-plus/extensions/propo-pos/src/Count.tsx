import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { CountableStocktake, CountSheet } from "./api-types";
import { createActionQueue, failureOutcome, type ActionOutcome } from "./action-queue";
import {
  loadCountSheet,
  loadStocktakes,
  noteCounted,
  progressText,
  removeCounted,
  sendCount,
  sendScan,
  type CountedItem,
} from "./counting";
import { formatQuantity } from "./format";
import { parseCount } from "./receiving";
import { useScanner } from "./use-scanner";

export function Count({ onBack }: { onBack: () => void }) {
  const locationId = shopify.session.currentSession.locationId ?? null;
  const [stocktakeId, setStocktakeId] = useState<string | null>(null);

  if (stocktakeId !== null) {
    return (
      <CountSheetScreen
        stocktakeId={stocktakeId}
        locationId={locationId}
        onBack={() => setStocktakeId(null)}
      />
    );
  }
  return <StocktakeList locationId={locationId} onBack={onBack} onPick={setStocktakeId} />;
}

type ListState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; stocktakes: CountableStocktake[]; hasMore: boolean };

function StocktakeList({
  locationId,
  onBack,
  onPick,
}: {
  locationId: number | null;
  onBack: () => void;
  onPick: (id: string) => void;
}) {
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    setState({ kind: "loading" });
    void loadStocktakes(fetch, locationId, controller?.signal).then((result) => {
      if (result === null) return;
      setState(
        result.ok
          ? { kind: "ready", stocktakes: result.value.stocktakes, hasMore: result.value.hasMore }
          : { kind: "error", message: result.message },
      );
    });
    return () => controller?.abort();
  }, [locationId, attempt]);

  return (
    <s-page heading="Count stock">
      <s-scroll-box>
        <s-box padding="base">
          <s-stack direction="block" gap="base">
            <s-button variant="secondary" onClick={onBack}>
              Back to ProPo
            </s-button>
            {state.kind === "loading" && (
              <s-stack direction="inline" gap="small">
                <s-spinner />
                <s-text>Loading stocktakes…</s-text>
              </s-stack>
            )}
            {state.kind === "error" && (
              <s-banner heading="Couldn’t load stocktakes" tone="critical">
                <s-text>{state.message}</s-text>
                <s-button slot="primary-action" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </s-button>
              </s-banner>
            )}
            {state.kind === "ready" &&
              (state.stocktakes.length === 0 ? (
                <s-section heading="Nothing to count here">
                  <s-text color="subdued">
                    No stocktake is being counted at this location. Start one in ProPo on the
                    web, then it appears here.
                  </s-text>
                </s-section>
              ) : (
                <s-stack direction="block" gap="small">
                  {state.stocktakes.map((stocktake) => (
                    <s-clickable key={stocktake.id} onClick={() => onPick(stocktake.id)}>
                      <s-box padding="small">
                        <s-stack direction="block">
                          <s-text type="strong">{stocktake.name}</s-text>
                          <s-text color="subdued">
                            {progressText(stocktake.countedCount, stocktake.lineCount)}
                            {stocktake.blind ? " · Blind count" : ""}
                          </s-text>
                        </s-stack>
                      </s-box>
                    </s-clickable>
                  ))}
                  {state.hasMore && (
                    <s-text color="subdued">
                      More stocktakes are open. Finish or cancel some in ProPo on the web.
                    </s-text>
                  )}
                </s-stack>
              ))}
          </s-stack>
        </s-box>
      </s-scroll-box>
    </s-page>
  );
}

type SheetState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; sheet: CountSheet };

type Notice = { tone: "success" | "warning" | "critical"; heading: string; detail?: string };

function CountSheetScreen({
  stocktakeId,
  locationId,
  onBack,
}: {
  stocktakeId: string;
  locationId: number | null;
  onBack: () => void;
}) {
  const [state, setState] = useState<SheetState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [items, setItems] = useState<CountedItem[]>([]);
  const [progress, setProgress] = useState({ lineCount: 0, countedCount: 0 });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [fieldKey, setFieldKey] = useState(0);

  useEffect(() => {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    setState({ kind: "loading" });
    void loadCountSheet(fetch, locationId, stocktakeId, controller?.signal).then((result) => {
      if (result === null) return;
      if (!result.ok) {
        setState({ kind: "error", message: result.message });
        return;
      }
      const sheet = result.value;
      setItems(
        sheet.counted.flatMap((line) =>
          line.countedQty === null
            ? []
            : [{ lineId: line.lineId, title: line.title, countedQty: line.countedQty }],
        ),
      );
      setProgress({ lineCount: sheet.stocktake.lineCount, countedCount: sheet.stocktake.countedCount });
      setState({ kind: "ready", sheet });
    });
    return () => controller?.abort();
  }, [locationId, stocktakeId, attempt]);

  // Scans are counted one at a time, in order, and only while the count is
  // on screen: nothing is recorded that staff cannot see confirmed.
  const scanOpenRef = useRef(false);
  useEffect(() => {
    scanOpenRef.current = state.kind === "ready";
  }, [state.kind]);

  // One queue for scans and count edits, so none overlaps and each goes in
  // the order it was asked for.
  const [queue] = useState(() =>
    createActionQueue({
      onIdle: (dropped) => {
        setBusy(false);
        if (dropped > 0) {
          const more = `${dropped} later ${dropped === 1 ? "action was" : "actions were"} not sent. Check the counts shown, then try again.`;
          setNotice((current) =>
            current
              ? { ...current, detail: current.detail ? `${current.detail} ${more}` : more }
              : { tone: "critical", heading: "Not confirmed", detail: more },
          );
        }
      },
    }),
  );
  const enqueue = useCallback(
    (action: () => Promise<ActionOutcome>) => {
      setBusy(true);
      queue.push(action);
    },
    [queue],
  );

  /** Turn a failed answer into the notice and the outcome the queue acts on. */
  const failed = useCallback(
    (heading: string, failure: { status?: number; message: string }): ActionOutcome => {
      setNotice({ tone: "critical", heading, detail: failure.message });
      return failureOutcome(failure);
    },
    [],
  );

  const runScan = useCallback(
    async (code: string): Promise<ActionOutcome> => {
      setNotice(null);
      const result = await sendScan(fetch, locationId, stocktakeId, code);
      if (!result.ok) return failed("Scan not confirmed", result);
      setProgress(result.value.progress);
      if (!result.value.ok) {
        setNotice({ tone: "warning", heading: `“${code}” wasn’t counted`, detail: result.value.message });
        return "refused";
      }
      const { line } = result.value;
      const counted = line.countedQty;
      if (counted !== null) {
        setItems((current) =>
          noteCounted(current, { lineId: line.lineId, title: line.title, countedQty: counted }),
        );
      }
      setNotice({
        tone: "success",
        heading: `${line.title}: ${formatQuantity(line.countedQty ?? 0)} counted`,
        detail: line.recounted
          ? "Recount started: the count began again from this scan."
          : line.added
            ? "Added to this count."
            : undefined,
      });
      return "ok";
    },
    [locationId, stocktakeId, failed],
  );

  const scan = useCallback(
    (raw: string) => {
      const code = raw.trim();
      if (!code || !scanOpenRef.current) return;
      enqueue(() => runScan(code));
    },
    [enqueue, runScan],
  );
  const { cameraAvailable, showCamera } = useScanner(scan);

  const setLine = (item: CountedItem, value: number | null) => {
    if (!scanOpenRef.current) return;
    enqueue(async () => {
      setNotice(null);
      const result = await sendCount(fetch, locationId, stocktakeId, item.lineId, value);
      if (!result.ok) return failed("Count not saved", result);
      setProgress(result.value.progress);
      if (!result.value.ok) {
        setNotice({ tone: "warning", heading: "Count not saved", detail: result.value.message });
        return "refused";
      }
      setItems((current) =>
        value === null
          ? removeCounted(current, item.lineId)
          : noteCounted(current, { ...item, countedQty: value }),
      );
      return "ok";
    });
  };

  return (
    <s-page heading={state.kind === "ready" ? state.sheet.stocktake.name : "Count stock"}>
      <s-scroll-box>
        <s-box padding="base">
          <s-stack direction="block" gap="base">
            <s-button variant="secondary" onClick={onBack}>
              Back to stocktakes
            </s-button>
            {state.kind === "loading" && (
              <s-stack direction="inline" gap="small">
                <s-spinner />
                <s-text>Loading the count…</s-text>
              </s-stack>
            )}
            {state.kind === "error" && (
              <s-banner heading="Couldn’t load this count" tone="critical">
                <s-text>{state.message}</s-text>
                <s-button slot="primary-action" onClick={() => setAttempt((n) => n + 1)}>
                  Try again
                </s-button>
              </s-banner>
            )}
            {state.kind === "ready" && (
              <s-stack direction="block" gap="base">
                <s-text color="subdued">
                  {progressText(progress.countedCount, progress.lineCount)}
                  {state.sheet.stocktake.blind ? " · Blind count: expected quantities stay hidden" : ""}
                </s-text>
                <s-search-field
                  key={fieldKey}
                  placeholder="Scan or enter a barcode or SKU"
                  onChange={(event) => {
                    scan(event.currentTarget.value ?? "");
                    // Empty the field so the same code can be scanned again.
                    setFieldKey((n) => n + 1);
                  }}
                />
                {cameraAvailable && (
                  <s-button onClick={showCamera}>
                    Scan with camera
                  </s-button>
                )}
                {notice && (
                  <s-banner heading={notice.heading} tone={notice.tone}>
                    {notice.detail && <s-text>{notice.detail}</s-text>}
                  </s-banner>
                )}
                {items.length === 0 ? (
                  <s-text color="subdued">
                    Scan items to count them. Each scan adds one unit.
                  </s-text>
                ) : (
                  items.map((item) => (
                    <CountedRow
                      key={item.lineId}
                      item={item}
                      disabled={busy}
                      onSet={(value) => setLine(item, value)}
                    />
                  ))
                )}
                {state.sheet.hasMoreCounted && (
                  <s-text color="subdued">
                    Only some counted items are listed. Scan an item to see its count.
                  </s-text>
                )}
              </s-stack>
            )}
          </s-stack>
        </s-box>
      </s-scroll-box>
    </s-page>
  );
}

function CountedRow({
  item,
  disabled,
  onSet,
}: {
  item: CountedItem;
  disabled: boolean;
  onSet: (value: number | null) => void;
}) {
  // Bumped when typed text is not saved, so the field shows the saved count again.
  const [fieldKey, setFieldKey] = useState(0);
  return (
    <s-section heading={item.title}>
      <s-stack direction="inline" gap="small">
        <s-button disabled={disabled || item.countedQty <= 0} onClick={() => onSet(item.countedQty - 1)}>
          −
        </s-button>
        <s-number-field
          key={`${item.countedQty}-${fieldKey}`}
          label="Counted"
          value={String(item.countedQty)}
          inputMode="numeric"
          disabled={disabled}
          onChange={(event) => {
            // Empty or invalid text never becomes a count of 0: completing the
            // stocktake would zero the item in Shopify.
            const typed = parseCount(event.currentTarget.value);
            if (typed === null || typed === item.countedQty) {
              setFieldKey((n) => n + 1);
              return;
            }
            onSet(typed);
          }}
        />
        <s-button disabled={disabled} onClick={() => onSet(item.countedQty + 1)}>
          +
        </s-button>
        <s-button tone="critical" disabled={disabled} onClick={() => onSet(null)}>
          Clear
        </s-button>
      </s-stack>
    </s-section>
  );
}
