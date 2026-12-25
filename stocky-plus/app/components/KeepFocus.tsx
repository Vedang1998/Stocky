import { useEffect, useRef } from "react";
import { useFetchers, useLocation, useNavigation } from "react-router";
import { controlName, giveFocusBack } from "../lib/keep-focus";

/**
 * Keeps keyboard focus where the merchant was working when a form is sent and
 * the same page comes back; see `giveFocusBack`. Rendered once, after the page.
 */
export function KeepFocus() {
  const navigation = useNavigation();
  const fetchers = useFetchers();
  const { pathname } = useLocation();
  const sending = [navigation, ...fetchers].some(
    ({ state, formMethod }) => state !== "idle" && formMethod !== undefined,
  );

  const last = useRef<{ control: HTMLElement; name: string } | null>(null);
  useEffect(() => {
    const remember = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement)) return;
      last.current = { control: target, name: controlName(target) };
    };
    document.addEventListener("focusin", remember);
    return () => document.removeEventListener("focusin", remember);
  }, []);

  const sentFrom = useRef<string | null>(null);
  useEffect(() => {
    if (sending) {
      sentFrom.current = pathname;
      return;
    }
    const samePage = sentFrom.current === pathname;
    sentFrom.current = null;
    if (!samePage || !last.current) return;
    return giveFocusBack(last.current.control, last.current.name, document);
    // Only the end of a save counts, not a later move to another page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sending]);

  return null;
}
