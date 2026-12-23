import { useEffect, useRef, type ReactNode } from "react";

/**
 * A rarely used form folded under a summary. It opens by itself each time the
 * server refuses it: `refusal` is the action's result for this form, or null,
 * and a new result opens the fold again even if it was closed after the last
 * refusal.
 */
export function FoldedSection({
  summary,
  refusal,
  children,
}: {
  summary: string;
  refusal: object | null;
  children: ReactNode;
}) {
  const fold = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (refusal && fold.current) fold.current.open = true;
  }, [refusal]);

  return (
    <details ref={fold} open={refusal !== null}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}
