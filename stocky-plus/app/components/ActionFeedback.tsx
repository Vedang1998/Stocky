import { useEffect, useRef } from "react";
import { whenSized } from "../lib/when-sized";

export interface ActionProblem {
  title: string;
  message: string;
}

export interface ActionFeedbackData {
  error?: string;
  notice?: string;
  problems?: ActionProblem[];
  /** Plain explanations, one per item, e.g. the input lines that could not be read. */
  details?: string[];
  /** The plan rule refused it: the message links to Billing. */
  needsPlan?: boolean;
}

/** A long paste can be wrong on every line; the first screenful is enough to act on. */
const MAX_DETAILS_SHOWN = 20;

/** The outcome of a route action, read defensively from whatever the action returned. */
export function readActionFeedback(data: unknown): ActionFeedbackData {
  if (!data || typeof data !== "object") return {};
  const { error, notice, problems, details, needsPlan } = data as Record<
    string,
    unknown
  >;
  return {
    error: typeof error === "string" && error ? error : undefined,
    notice: typeof notice === "string" && notice ? notice : undefined,
    problems: Array.isArray(problems) ? (problems as ActionProblem[]) : [],
    details: Array.isArray(details)
      ? details.filter((detail): detail is string => typeof detail === "string")
      : [],
    needsPlan: needsPlan === true || undefined,
  };
}

interface Revealable {
  scrollIntoView: (options: ScrollIntoViewOptions) => void;
  focus: (options: FocusOptions) => void;
}

/**
 * Bring a refusal into view and hand it keyboard focus, so a merchant who
 * pressed a button far down the page, or uses a screen reader, learns that it
 * was refused. Smooth scrolling is skipped for people who ask for less motion.
 * A scan form keeps focus (`moveFocus` false): the next code from the scanner
 * must land in its field, not on the message.
 */
export function revealFeedback(
  element: Revealable,
  reducedMotion: boolean,
  moveFocus = true,
): void {
  element.scrollIntoView({
    block: "start",
    behavior: reducedMotion ? "auto" : "smooth",
  });
  if (moveFocus) element.focus({ preventScroll: true });
}

/** `revealFeedback` as soon as the element is laid out; returns how to call it off. */
export function revealWhenSized(
  element: HTMLElement,
  moveFocus = true,
): () => void {
  return whenSized(element, () =>
    revealFeedback(
      element,
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      moveFocus,
    ),
  );
}

/**
 * Banner for the result of the last action on a page: what went wrong, with
 * the lines Shopify refused when there are any, or a short confirmation.
 */
export function ActionFeedback({
  data,
  errorHeading,
}: {
  data: unknown;
  errorHeading: string;
}) {
  const {
    error,
    notice,
    problems = [],
    details = [],
    needsPlan,
  } = readActionFeedback(data);
  const errorBox = useRef<HTMLDivElement>(null);

  // Every action response is a new object, so the same refusal twice in a row
  // is revealed twice. A success, or the first load of the page, never is.
  useEffect(() => {
    const box = errorBox.current;
    if (!error || !box) return;
    // An answer to a scan carries `scannedAt`; its page focuses the scan field.
    const fromScan =
      typeof data === "object" && data !== null && "scannedAt" in data;
    return revealWhenSized(box, !fromScan);
    // Keyed on the response object, not the message, so a repeat refusal counts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  if (error) {
    const hidden = details.length - MAX_DETAILS_SHOWN;
    return (
      <div
        ref={errorBox}
        tabIndex={-1}
        style={{ outline: "none", paddingBlockEnd: "16px" }}
      >
        <s-banner tone="critical" heading={errorHeading}>
          <s-paragraph>
            {error}
            {needsPlan && (
              <>
                {" "}
                <s-link href="/app/billing">Open Billing</s-link>
              </>
            )}
          </s-paragraph>
          {(problems.length > 0 || details.length > 0) && (
            <s-unordered-list>
              {problems.map((problem, index) => (
                <s-list-item key={`${problem.title}-${index}`}>
                  {problem.title}: {problem.message}
                </s-list-item>
              ))}
              {details.slice(0, MAX_DETAILS_SHOWN).map((detail, index) => (
                <s-list-item key={`detail-${index}`}>{detail}</s-list-item>
              ))}
              {hidden > 0 && (
                <s-list-item>
                  …and {hidden} more. Fix these first, then submit again.
                </s-list-item>
              )}
            </s-unordered-list>
          )}
        </s-banner>
      </div>
    );
  }
  if (notice) {
    return <s-banner tone="success" heading={notice} />;
  }
  return null;
}
