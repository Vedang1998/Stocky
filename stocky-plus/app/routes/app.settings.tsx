import type { HeadersFunction } from "react-router";
import { useRouteLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { SETTINGS_SECTIONS, isLinked } from "../lib/navigation";
import type { loader as appLoader } from "./app";

export default function Settings() {
  const adjustmentsOn =
    useRouteLoaderData<typeof appLoader>("routes/app")?.adjustmentsOn ?? false;
  const sections = SETTINGS_SECTIONS.filter((section) =>
    section.links.every((link) => isLinked(link, adjustmentsOn)),
  );
  return (
    <s-page heading="Settings">
      <s-stack direction="block" gap="base">
        {sections.map((section) => (
          <s-section key={section.heading} heading={section.heading}>
            <s-stack direction="block" gap="small-200">
              <s-text color="subdued">{section.description}</s-text>
              <s-stack direction="inline" gap="small-200">
                {section.links.map((link) => (
                  <s-button key={link.href} href={link.href}>
                    {link.label}
                  </s-button>
                ))}
              </s-stack>
            </s-stack>
          </s-section>
        ))}
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
