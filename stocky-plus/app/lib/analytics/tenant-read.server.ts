/**
 * Whole-shop reads for reports.
 *
 * A report of a large shop reads every variant, stock level or order line it
 * has. Through the model delegates that is hundreds of queries, most of the
 * time spent turning rows into objects. These reads are one statement a page
 * instead. They run inside the same tenant transaction as every other read, so
 * row security applies, and each statement also names the shop itself.
 */
import type { TenantDb } from "../../tenant/tenant-db.server";

/** TenantDb exposes tagged `$queryRaw` only inside an open transaction. */
type TenantReader = {
  $queryRaw: <Row>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<Row[]>;
};

/** One page of a very large shop is about a second; this is the ceiling. */
const READ_OPTIONS = { timeout: 60_000, maxWait: 10_000 } as const;

/** Runs one read of `db`'s shop; `shopId` is that shop, for the statement. */
export function readShopRows<Row>(
  db: TenantDb,
  read: (reader: TenantReader, shopId: string) => Promise<Row[]>,
): Promise<Row[]> {
  return db.$transaction(
    (tx) => read(tx as unknown as TenantReader, db.authority.shopId),
    READ_OPTIONS,
  );
}
