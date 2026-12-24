/** The help, support and legal links a merchant finds in Settings. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({ require: vi.fn(async () => ({})) }));
vi.mock("../tenant/require-admin-tenant.server", () => ({
  requireAdminTenant: auth.require,
}));

import Settings, { loader } from "../routes/app.settings";
import { renderRoute } from "../test-utils/render-route";
import { describeRouteError } from "./route-error";

const PRIVACY = "https://propohq.com/privacy";
const TERMS = "https://propohq.com/terms";

async function settingsPage(): Promise<string> {
  const request = new Request("https://app.example.test/app/settings");
  return renderRoute(
    Settings,
    await loader({ request, params: {}, context: {} } as never),
  );
}

beforeEach(() => {
  vi.stubEnv("PRIVACY_POLICY_URL", "");
  vi.stubEnv("TERMS_OF_SERVICE_URL", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("Help and policies in Settings", () => {
  it("links to the help center and the support address", async () => {
    const html = await settingsPage();
    expect(html).toContain('href="https://propohq.com/help/"');
    expect(html).toContain('href="mailto:support@propohq.com"');
  });

  it("shows no legal page before its address is set", async () => {
    const html = await settingsPage();
    expect(html).not.toContain("Privacy policy");
    expect(html).not.toContain("Terms of service");
  });

  it("shows each legal page once its own address is set", async () => {
    vi.stubEnv("PRIVACY_POLICY_URL", PRIVACY);
    const first = await settingsPage();
    expect(first).toContain(`href="${PRIVACY}"`);
    expect(first).not.toContain("Terms of service");

    vi.stubEnv("TERMS_OF_SERVICE_URL", TERMS);
    expect(await settingsPage()).toContain(`href="${TERMS}"`);
  });

  it.each([
    "propohq.com/privacy",
    "http://propohq.com/privacy",
    "javascript:alert(1)",
  ])(
    "leaves out %s, which is not an https address, and logs it",
    async (value) => {
      const log = vi
        .spyOn(console, "error")
        .mockImplementation(() => undefined);
      vi.stubEnv("PRIVACY_POLICY_URL", value);
      expect(await settingsPage()).not.toContain("Privacy policy");
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining("PRIVACY_POLICY_URL"),
      );
    },
  );

  it("answers only a signed-in store", async () => {
    auth.require.mockRejectedValueOnce(new Response(null, { status: 401 }));
    await expect(settingsPage()).rejects.toMatchObject({ status: 401 });
  });
});

it("names the support address when a page cannot be loaded", () => {
  expect(describeRouteError(new Error("boom")).message).toContain(
    "support@propohq.com",
  );
});
