import type { BulkOperationSnapshot } from "../admin-read";

/**
 * Shopify will not give this export, and trying again soon cannot change that.
 * The job that wanted it stops at once, so the merchant can start a new one as
 * soon as the cause is gone.
 */
export class ExportUnavailableError extends Error {
  constructor(
    readonly code: "export_access_denied" | "export_failed_repeatedly",
    message: string,
  ) {
    super(message);
    this.name = "ExportUnavailableError";
  }
}

type ShopifyError = {
  code?: unknown;
  message?: unknown;
  extensions?: { code?: unknown } | null;
};

/**
 * Throws when one of Shopify's errors says that the app may not run exports.
 * Shopify asks for access to be switched on per app, and takes it away again
 * after 31 days without an export:
 * https://shopify.dev/docs/apps/build/apis/graphql-admin/bulk-operations/queries#enabling-access-to-bulk-operations
 * It does not document a code for that answer, so its opening words count too.
 */
export function assertExportAllowed(errors: readonly ShopifyError[]): void {
  const denied = errors.find(
    (error) =>
      error.extensions?.code === "ACCESS_DENIED" ||
      error.code === "ACCESS_DENIED" ||
      /^access denied\b/i.test(String(error.message ?? "")),
  );
  if (denied) {
    throw new ExportUnavailableError(
      "export_access_denied",
      `Shopify refused the export: ${String(denied.message ?? "access denied")}`,
    );
  }
}

/** The errors in what the app's Shopify client throws, which is not typed. */
export function shopifyErrorsOf(thrown: unknown): ShopifyError[] {
  const { body, message } = (thrown ?? {}) as {
    body?: { errors?: { graphQLErrors?: unknown } };
    message?: unknown;
  };
  const errors = body?.errors?.graphQLErrors;
  return Array.isArray(errors) && errors.length > 0 ? errors : [{ message }];
}

/** An export that ended without a file, with Shopify's reason when it gave one. */
export function describeExport(
  snapshot: Pick<BulkOperationSnapshot, "status" | "errorCode">,
): string {
  return snapshot.errorCode
    ? `${snapshot.status} ${snapshot.errorCode}`
    : snapshot.status;
}
