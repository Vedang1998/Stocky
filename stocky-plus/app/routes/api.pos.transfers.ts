import type { LoaderFunctionArgs } from "react-router";
import {
  handlePosApiRequest,
  parsePosLocation,
  posJson,
} from "../lib/pos/pos-api.server";
import {
  listReceivableTransfers,
  requireTransferLocation,
} from "../lib/pos/transfer-receiving-api.server";
import { parseTransferListLimit } from "../lib/pos/transfer-receiving-body";

/**
 * GET /api/pos/transfers?location=<POS location ID>
 *
 * Transfers in transit to the POS location, ready to be received. An
 * optional `limit` (20 to 100) asks for more than the first page.
 */
export const loader = async ({ request }: LoaderFunctionArgs) =>
  handlePosApiRequest(request, async ({ db }) => {
    const params = new URL(request.url).searchParams;
    const locationGid = requireTransferLocation(parsePosLocation(params.get("location")));
    return posJson(
      await listReceivableTransfers(db, locationGid, {}, parseTransferListLimit(params.get("limit"))),
    );
  });
