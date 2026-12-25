import { SaveBar } from "@shopify/app-bridge-react";
import {
  useEffect,
  useReducer,
  useRef,
  type ComponentProps,
  type ReactNode,
} from "react";
import { Form, useNavigation } from "react-router";
import {
  createSubmitGuard,
  initialSaveBarState,
  saveBarReducer,
} from "../lib/save-bar-state";

/**
 * A POST form that shows the admin's contextual save bar while it holds
 * unsaved edits (Built for Shopify 4.1.5). Save submits the form like its own
 * submit button; Discard puts the loaded values back and calls `onDiscard`.
 * The bar stays up when the server refuses the save, so pass `failed` for this
 * form's refusal.
 *
 * The bar is driven from the page instead of `data-save-bar`, which would
 * treat a refused save as saved. Fields edited by code rather than by the
 * merchant do not raise it.
 */
export function SaveBarForm({
  id,
  failed,
  saveDisabled = false,
  onDiscard,
  onKeyDown,
  children,
}: {
  id: string;
  failed: boolean;
  saveDisabled?: boolean;
  onDiscard?: () => void;
  onKeyDown?: ComponentProps<typeof Form>["onKeyDown"];
  children: ReactNode;
}) {
  const [state, dispatch] = useReducer(saveBarReducer, initialSaveBarState);
  const formRef = useRef<HTMLFormElement>(null);
  const guard = useRef(createSubmitGuard());
  const navigation = useNavigation();
  const busy = navigation.state !== "idle";
  const busyRef = useRef(busy);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    // Capture: Polaris fields raise these on the field element itself.
    const edited = () => dispatch({ type: "edited" });
    const submitted = (event: Event) => {
      if (!guard.current.allow()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      dispatch({ type: "submitted", busy: busyRef.current });
    };
    form.addEventListener("input", edited, true);
    form.addEventListener("change", edited, true);
    form.addEventListener("submit", submitted, true);
    return () => {
      form.removeEventListener("input", edited, true);
      form.removeEventListener("change", edited, true);
      form.removeEventListener("submit", submitted, true);
    };
  }, [state.generation]);

  useEffect(() => {
    if (!state.saving) guard.current.release();
  }, [state.saving]);

  useEffect(() => {
    dispatch({ type: "navigation", busy, failed });
  }, [busy, failed]);

  return (
    <>
      <SaveBar id={id} open={state.dirty}>
        <button
          variant="primary"
          disabled={saveDisabled}
          loading={state.saving ? "" : undefined}
          onClick={() => formRef.current?.requestSubmit()}
        >
          Save
        </button>
        <button
          disabled={state.saving}
          onClick={() => {
            dispatch({ type: "discarded" });
            onDiscard?.();
          }}
        >
          Discard
        </button>
      </SaveBar>
      <Form
        key={state.generation}
        ref={formRef}
        method="post"
        onKeyDown={onKeyDown}
      >
        {children}
      </Form>
    </>
  );
}
