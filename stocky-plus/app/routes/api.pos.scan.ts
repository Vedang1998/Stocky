import type { LoaderFunctionArgs } from "react-router";
import {
  PosApiError,
  handlePosApiRequest,
  parsePosLocation,
  posJson,
} from "../lib/pos/pos-api.server";
import { requirePosPlanFor } from "../lib/pos/pos-plan.server";
import { resolveScannedCode } from "../services/barcode-lookup.server";
import { getVariantStock } from "../services/stock-lookup.server";

/** Raw input bound; normalization enforces the real code length limit. */
const MAX_RAW_CODE_LENGTH = 1024;

/**
 * GET /api/pos/scan?code=<scanned>&location=<POS location ID>
 *
 * Resolves a scanned or typed code to a variant and, when it is a single
 * match, returns its stock by location with the POS location first.
 *
 * Only the stock lookup asks this, and no document needs it to be finished,
 * so it needs an active plan (R349-1). A shop over its plan's limits can
 * still look up stock.
 */
export const loader = async ({ request }: LoaderFunctionArgs) =>
  handlePosApiRequest(request, async ({ db }) => {
    await requirePosPlanFor("start", db, undefined, { limits: false });
    const url = new URL(request.url);
    const code = url.searchParams.get("code");
    if (code === null) {
      throw new PosApiError(400, "bad_request", "code is required");
    }
    if (code.length > MAX_RAW_CODE_LENGTH) {
      throw new PosApiError(400, "bad_request", "code is too long");
    }
    const preferredLocationGid = parsePosLocation(url.searchParams.get("location"));

    const resolution = await resolveScannedCode(db, code);
    const stock =
      resolution.status === "matched"
        ? await getVariantStock(db, resolution.variant.variantGid, {
            preferredLocationGid,
          })
        : null;

    return posJson({ resolution, stock });
  });
