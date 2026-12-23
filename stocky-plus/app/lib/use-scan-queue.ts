import { useEffect, useRef, useState, type FormEvent } from "react";
import { useBlocker, useFetcher, useLocation, useNavigate } from "react-router";
import { readActionFeedback } from "../components/ActionFeedback";
import {
  addScanResult,
  createScanQueue,
  focusScanField,
  heldMoveAfterSaving,
  leftOverKey,
  readUnfinished,
  scanStoreKey,
  writeUnfinished,
  type ScanResult,
  type UnfinishedScan,
} from "./scan-queue";

type Shown = { refused: ScanResult[]; last: ScanResult | null };
type Queued = { scan: UnfinishedScan; data: FormData };

/**
 * Sends the codes of a scan form one at a time, in the order they were
 * scanned, without rebuilding the field. The field is emptied and keeps its
 * focus the moment Enter is pressed, so the next code of a scanner that sends
 * them faster than the server answers is typed into the same field.
 *
 * A code is posted once and never again by itself. Codes that were waiting, or
 * posted without an answer, when the page was left or broke are remembered in
 * this browser tab and listed when the page comes back, for the merchant to
 * check; they are not sent on their own.
 */
export function useScanQueue() {
  const fetcher = useFetcher<unknown>();
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  const key = scanStoreKey(pathname);
  const leftKey = leftOverKey(pathname);

  const queue = useRef(createScanQueue<Queued>());
  const unanswered = useRef<UnfinishedScan[]>([]);
  const nextId = useRef(1);
  // The form the codes were scanned into, to put the cursor back in its field.
  const scanForm = useRef<HTMLFormElement | null>(null);
  const inFlight = useRef<UnfinishedScan | null>(null);
  const started = useRef(false);
  const [waiting, setWaiting] = useState(0);
  const [shown, setShown] = useState<Shown>({ refused: [], last: null });
  const [sending, setSending] = useState(false);
  const [leftOver, setLeftOver] = useState<UnfinishedScan[]>([]);

  const remember = () =>
    writeUnfinished(window.sessionStorage, key, unanswered.current);

  // What earlier visits to this page left unanswered. It stays in this tab's
  // storage, past further reloads, until the merchant dismisses it.
  useEffect(() => {
    const earlier = readUnfinished(window.sessionStorage, key);
    const kept = [
      ...readUnfinished(window.sessionStorage, leftKey),
      ...earlier,
    ];
    if (earlier.length > 0) {
      writeUnfinished(window.sessionStorage, leftKey, kept);
      writeUnfinished(window.sessionStorage, key, []);
    }
    // Browser storage cannot be read while rendering on the server, so it is
    // read once the page is on screen.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLeftOver(kept);
  }, [key, leftKey]);

  // One answer per submitted code. This runs before the effect below, which
  // clears the code that was in flight once the fetcher is idle again.
  const answered = useRef<unknown>(undefined);
  useEffect(() => {
    if (fetcher.data === undefined || fetcher.data === answered.current) return;
    answered.current = fetcher.data;
    const { error, notice } = readActionFeedback(fetcher.data);
    const text = error ?? notice ?? "";
    if (text === "") return;
    const code = inFlight.current?.code ?? "";
    setShown((now) => addScanResult(now, { code, ok: !error, text }));
  }, [fetcher.data]);

  useEffect(() => {
    if (fetcher.state !== "idle") {
      started.current = true;
      return;
    }
    if (started.current) {
      started.current = false;
      if (inFlight.current) {
        const done = inFlight.current;
        unanswered.current = unanswered.current.filter((s) => s.id !== done.id);
        remember();
      }
      inFlight.current = null;
      setSending(false);
    }
    if (inFlight.current !== null) return;
    const next = queue.current.take();
    if (!next) return;
    inFlight.current = next.scan;
    next.scan.sent = true;
    remember();
    setSending(true);
    setWaiting(queue.current.size);
    void fetcher.submit(next.data, { method: "post" });
    // `remember` only reads refs and the key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetcher, fetcher.state, waiting, key]);

  const busy = fetcher.state !== "idle" || waiting > 0 || sending;
  // A link inside the app that changes the page would drop the waiting codes;
  // filters and tabs on the same page are not stopped.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) =>
      busy && currentLocation.pathname !== nextLocation.pathname,
  );
  const stay = () => {
    if (blocker.state === "blocked") blocker.reset();
    // The admin's address already names the page that was refused. The page
    // is back at the top afterwards, so the cursor goes back to the scan
    // field, where the next code is scanned.
    void Promise.resolve(
      navigate(`${pathname}${search}${hash}`, { replace: true }),
    ).then(() => requestAnimationFrame(() => focusScanField(scanForm.current)));
  };
  // When the saving ends the merchant's move goes ahead, unless a code was
  // refused: then the page stays so the refusal is seen. The admin's address
  // and menu already name the page they asked for.
  useEffect(() => {
    if (busy || blocker.state !== "blocked") return;
    if (heldMoveAfterSaving(shown.refused.length) === "go") blocker.proceed();
    else stay();
    // `stay` only reads the location and the blocker.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, blocker, shown.refused.length]);

  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    scanForm.current = form;
    const data = new FormData(form);
    const scan: UnfinishedScan = {
      id: nextId.current++,
      code: String(data.get("code") ?? ""),
      quantity: String(data.get("quantity") ?? ""),
      sent: false,
    };
    unanswered.current = [...unanswered.current, scan];
    remember();
    queue.current.push({ scan, data });
    setWaiting(queue.current.size);
    for (const [name, empty] of [
      ["code", ""],
      ["quantity", "1"],
    ] as const) {
      const field = form.querySelector<HTMLElement & { value: string }>(
        `[name="${name}"]`,
      );
      if (field) field.value = empty;
    }
  }

  return {
    onSubmit,
    /** A code is being saved or more are waiting. */
    busy,
    /** Codes scanned but not yet saved, the one being saved included. */
    pending: waiting + (fetcher.state !== "idle" || sending ? 1 : 0),
    shown,
    clearRefused: () => setShown((now) => ({ ...now, refused: [] })),
    /** Codes the last visit to this page left unanswered. */
    leftOver,
    clearLeftOver: () => {
      writeUnfinished(window.sessionStorage, leftKey, []);
      setLeftOver([]);
    },
    /** Set while a link away from the page waits for the merchant to choose. */
    leaving:
      blocker.state === "blocked"
        ? {
            stay,
            leave: () => blocker.proceed(),
          }
        : null,
  };
}
