import type { LoaderFunctionArgs } from "react-router";
import { handlePosApiRequest, posJson } from "../lib/pos/pos-api.server";

/**
 * ProPo's POS menu asks this when it opens, so staff learn at once that the
 * store's plan leaves POS out. The refusal itself is `handlePosApiRequest`'s.
 */
export const loader = ({ request }: LoaderFunctionArgs) =>
  handlePosApiRequest(request, async () => posJson({ included: true }));
