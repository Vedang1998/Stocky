import { useEffect, useRef, type ReactNode } from "react";
import { controlName, giveFocusBack } from "../lib/keep-focus";
import { revealWhenSized } from "./ActionFeedback";

/** Returns what to do when the panel closes. */
export function showPanel(panel: HTMLElement, openerId: string): () => void {
  const stop = revealWhenSized(panel);
  return () => {
    stop();
    const opener = document.getElementById(openerId);
    if (opener) giveFocusBack(opener, controlName(opener), document);
  };
}

/**
 * Something a button elsewhere on the page opened: an editor or a question to
 * confirm. It is brought into view with keyboard focus, and closing it gives
 * focus back to the button.
 */
export function OpenedPanel({
  openerId,
  children,
}: {
  /** The id of the button that opened it, looked up again when it closes. */
  openerId: string;
  children: ReactNode;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(
    () => (panel.current ? showPanel(panel.current, openerId) : undefined),
    [openerId],
  );
  return (
    <div ref={panel} tabIndex={-1} style={{ outline: "none" }}>
      {children}
    </div>
  );
}
