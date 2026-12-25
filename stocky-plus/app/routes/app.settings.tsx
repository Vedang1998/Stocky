import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { isInventoryWriteEnabled } from "../lib/feature-flags.server";
import { HELP_CENTER_URL, SUPPORT_EMAIL } from "../lib/help-links";
import { legalLinks } from "../lib/help-links.server";
import { settingsSections } from "../lib/navigation";
import { requireAdminTenant } from "../tenant/require-admin-tenant.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await requireAdminTenant({ request });
  return {
    legal: legalLinks(),
    sections: settingsSections(isInventoryWriteEnabled("adjustmentWrites")),
  };
};

export default function Settings() {
  const { legal, sections } = useLoaderData<typeof loader>();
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
        <s-section heading="Help and policies">
          <s-stack direction="block" gap="small-200">
            <s-text color="subdued">
              Read the guides, or write to {SUPPORT_EMAIL}.
            </s-text>
            <s-stack direction="inline" gap="small-200">
              <s-button href={HELP_CENTER_URL} target="_blank">
                Help center
              </s-button>
              <s-button href={`mailto:${SUPPORT_EMAIL}`} target="_blank">
                Email support
              </s-button>
              {legal.map((link) => (
                <s-button key={link.href} href={link.href} target="_blank">
                  {link.label}
                </s-button>
              ))}
            </s-stack>
          </s-stack>
        </s-section>
      </s-stack>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
