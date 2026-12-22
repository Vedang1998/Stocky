import type { ReactNode } from "react";

type EmptyStateAction = { label: string; href: string };

type EmptyStateProps = {
  heading: string;
  children: ReactNode;
  primary?: EmptyStateAction;
  secondary?: EmptyStateAction;
};

/**
 * What a list shows before it has any rows: one heading, one sentence and one
 * main button. Filtered lists that merely match nothing keep a plain
 * sentence instead; this is for a page the merchant has not used yet.
 */
export function EmptyState({
  heading,
  children,
  primary,
  secondary,
}: EmptyStateProps) {
  return (
    <s-box padding="large">
      <s-stack direction="block" gap="base" alignItems="center">
        <s-heading>{heading}</s-heading>
        <s-paragraph>{children}</s-paragraph>
        {(primary || secondary) && (
          <s-stack direction="inline" gap="small-200">
            {primary && (
              <s-button variant="primary" href={primary.href}>
                {primary.label}
              </s-button>
            )}
            {secondary && (
              <s-button href={secondary.href}>{secondary.label}</s-button>
            )}
          </s-stack>
        )}
      </s-stack>
    </s-box>
  );
}
