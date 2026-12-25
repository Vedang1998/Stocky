import { useEffect } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, useLoaderData, useFetchers, useNavigation, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { RouteErrorPage } from "../components/RouteErrorPage";
import { isInventoryWriteEnabled } from "../lib/feature-flags.server";
import { APP_HOME, menuItems } from "../lib/navigation";
import { POLARIS_URL } from "../lib/polaris";
import { refreshTableHeadersWhenReady } from "../lib/refresh-table-headers";
import { describeRouteError, isShopifyAuthFlowResponse } from "../lib/route-error";
import {
  allIdle,
  markSaveEnded,
  markSaveStarted,
  savingNow,
  wasSaving,
} from "../lib/save-in-flight";
import { readAmountsAsTyped } from "../lib/typed-amount";
import { readDatesAsTyped } from "../lib/typed-date";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return {
    apiKey: process.env.SHOPIFY_API_KEY || "",
    menu: menuItems(isInventoryWriteEnabled("adjustmentWrites")),
  };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();
  useEffect(refreshTableHeadersWhenReady, []);
  useEffect(readAmountsAsTyped, []);
  useEffect(readDatesAsTyped, []);
  const navigation = useNavigation();

  const fetchers = useFetchers();

  // The error page says "check before saving again" only if a save was sent.
  const saving = savingNow(navigation, fetchers);
  const idle = allIdle(navigation, fetchers);
  useEffect(() => {
    if (saving) markSaveStarted();
    else if (idle) markSaveEnded();
  }, [saving, idle]);

  return (
    <AppProvider apiKey={apiKey} polarisUrl={POLARIS_URL}>
      <s-app-nav>
        {/* rel="home" points the app name at this link and keeps it out of
            the menu. polaris-types does not declare the attribute. */}
        <s-link href={APP_HOME.href} {...{ rel: "home" }}>
          {APP_HOME.label}
        </s-link>
        <MenuItems />
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

function MenuItems() {
  const { menu } = useLoaderData<typeof loader>();
  return menu.map((item) => (
    <s-link key={item.href} href={item.href}>
      {item.label}
    </s-link>
  ));
}

export function ErrorBoundary() {
  const error = useRouteError();

  // Auth-flow responses (session-token bounce, exit-iframe, retry) must keep
  // reaching the Shopify library's boundary; anything else is an app error.
  if (isShopifyAuthFlowResponse(error)) {
    return boundary.error(error);
  }
  return <RouteErrorPage view={describeRouteError(error, wasSaving())} />;
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
