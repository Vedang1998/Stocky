import { createElement, Fragment, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
  type LoaderFunctionArgs,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../shopify.server", () => ({
  authenticate: { admin: vi.fn(async () => ({})) },
}));
vi.mock("../../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: vi.fn(async () => ({})),
}));
vi.mock("@shopify/shopify-app-react-router/react", () => ({
  AppProvider: ({ children }: { children: ReactNode }) =>
    createElement(Fragment, null, children),
}));

import App, { loader as appLoader } from "../../routes/app";
import Settings, { loader as settingsLoader } from "../../routes/app.settings";

/** The menu and the Settings page as the browser receives them. */
async function menuAndSettings(): Promise<string> {
  const handler = createStaticHandler([
    {
      id: "routes/app",
      path: "/app",
      Component: App,
      loader: (args) => appLoader(args as unknown as LoaderFunctionArgs),
      children: [
        {
          id: "routes/app.settings",
          path: "settings",
          Component: Settings,
          loader: (args) =>
            settingsLoader(args as unknown as LoaderFunctionArgs),
        },
      ],
    },
  ]);
  const context = await handler.query(
    new Request("https://app.example.test/app/settings"),
  );
  if (context instanceof Response) throw new Error(`HTTP ${context.status}`);
  return renderToString(
    createElement(StaticRouterProvider, {
      router: createStaticRouter(handler.dataRoutes, context),
      context,
      hydrate: false,
    }),
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("adjustments in the menu and on the Settings page", () => {
  it("are left out while adjustments are switched off", async () => {
    vi.stubEnv("FEATURE_ADJUSTMENT_WRITES", "false");
    const html = await menuAndSettings();
    expect(html).not.toContain("/app/adjustments");
    expect(html).not.toContain("Stock changes");
    expect(html).toContain('href="/app/stocktakes"');
    expect(html).toContain("Plans and billing");
  });

  it("are both there once adjustments are switched on", async () => {
    vi.stubEnv("FEATURE_ADJUSTMENT_WRITES", "true");
    const html = await menuAndSettings();
    expect(html).toContain('href="/app/adjustments"');
    expect(html).toContain('href="/app/adjustments/reasons"');
  });
});
