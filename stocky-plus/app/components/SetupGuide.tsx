import { Form } from "react-router";
import type {
  SetupAction,
  SetupGuide as SetupGuideData,
  SetupStep,
} from "../lib/setup-guide";

function StepAction({
  action,
  syncing,
  inProgress,
  locked,
}: {
  action: SetupAction;
  syncing: boolean;
  inProgress: boolean;
  locked: boolean;
}) {
  if (action.kind === "link") {
    return <s-link href={action.href}>{action.label}</s-link>;
  }
  return (
    <Form method="post">
      <input type="hidden" name="intent" value="syncCatalog" />
      <s-button
        type="submit"
        {...(syncing ? { loading: true } : {})}
        {...(locked || inProgress ? { disabled: true } : {})}
      >
        {inProgress ? "Sync in progress" : action.label}
      </s-button>
    </Form>
  );
}

function Step({
  step,
  syncing,
  inProgress,
  locked,
}: {
  step: SetupStep;
  syncing: boolean;
  inProgress: boolean;
  locked: boolean;
}) {
  return (
    <s-grid gridTemplateColumns="auto 1fr" gap="small" alignItems="start">
      {step.done ? (
        <s-icon type="check-circle-filled" tone="success" />
      ) : (
        <s-icon type="circle-dashed" tone="neutral" />
      )}
      <s-stack gap="small-300">
        <s-text type="strong">
          {step.title}
          <s-text accessibilityVisibility="exclusive">
            {step.done ? " (done)" : " (to do)"}
          </s-text>
        </s-text>
        <s-text color="subdued">{step.detail}</s-text>
        {step.action ? (
          <StepAction
            action={step.action}
            syncing={syncing}
            inProgress={inProgress}
            locked={locked}
          />
        ) : null}
      </s-stack>
    </s-grid>
  );
}

/**
 * A sync that finished with nothing to copy cannot be fixed by syncing again:
 * the products have to be added in Shopify, and they arrive by themselves.
 */
function withNoProducts(step: SetupStep): SetupStep {
  if (step.id !== "catalog" || step.done) return step;
  return {
    ...step,
    detail:
      "Your store has no products yet. Add them in Shopify, and they appear here by themselves.",
    action: {
      kind: "link",
      label: "Add products in Shopify",
      href: "shopify://admin/products/new",
    },
  };
}

/** Home page checklist. Hidden by the caller once every step is done. */
export function SetupGuide({
  guide,
  syncing,
  inProgress = false,
  emptyStore = false,
  locked,
}: {
  guide: SetupGuideData;
  syncing: boolean;
  /** A catalog sync is queued or running, so a second one is not offered. */
  inProgress?: boolean;
  /** The catalog sync finished and the store has no products to copy. */
  emptyStore?: boolean;
  /** No active plan: the server refuses a sync started from here (SEC-18). */
  locked: boolean;
}) {
  return (
    <s-section heading="Set up ProPo">
      <s-stack gap="base">
        <s-text color="subdued">
          {guide.doneCount} of {guide.steps.length} steps done
        </s-text>
        {guide.steps.map((step) => (
          <Step
            key={step.id}
            step={emptyStore ? withNoProducts(step) : step}
            syncing={syncing}
            inProgress={inProgress}
            locked={locked}
          />
        ))}
      </s-stack>
    </s-section>
  );
}
