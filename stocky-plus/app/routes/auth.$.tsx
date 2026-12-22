
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { ShopifyError } from "@shopify/shopify-api";
import { authenticate } from "../shopify.server";
import { boundary } from "@shopify/shopify-app-react-router/server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  try {
    await authenticate.admin(request);
  } catch (error) {
    // The library refuses an untrusted exit-iframe destination by throwing a
    // ShopifyError; that is a bad request, not a server fault.
    if (
      error instanceof ShopifyError &&
      new URL(request.url).pathname.endsWith("/auth/exit-iframe")
    ) {
      throw new Response("Invalid redirect destination", { status: 400 });
    }
    throw error;
  }

  return null;
};

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
