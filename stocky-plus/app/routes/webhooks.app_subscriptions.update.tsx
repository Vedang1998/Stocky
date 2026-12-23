import type { ActionFunctionArgs } from "react-router";
import { describeFailure } from "../billing/entitlements.server";
import { refreshPlanForSubscriptionWebhook } from "../billing/subscription-webhook.server";
import { authenticate, unauthenticated } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);

  try {
    const outcome = await refreshPlanForSubscriptionWebhook({
      verifiedShop: shop,
      adminFor: async (shopDomain) =>
        (await unauthenticated.admin(shopDomain, { whileRequestWaits: true })).admin,
    });
    console.log(`Received ${topic} webhook for ${shop}: ${outcome}`);
    return new Response();
  } catch (error) {
    // Shopify delivers again when the answer is not 2xx, so a failed or slow
    // read of the plan is retried rather than lost.
    console.error(
      `[billing] ${topic} webhook for ${shop}: plan refresh failed:`,
      describeFailure(error),
    );
    return new Response(null, { status: 500 });
  }
};
