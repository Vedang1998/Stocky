import { TenantAccessError } from "./errors";
import type { TenantDb } from "./tenant-db.server";

/** A value JSON tells apart: rows with the same text get the same statement. */
type Value =
  | string
  | number
  | boolean
  | null
  | { toJSON(): string }
  | { increment: number };

/** The records of a tenant's database; a plain database client has no `authority` and is refused. */
type TenantModel = Exclude<keyof TenantDb, "authority" | "$transaction">;

/** Most rows one statement names. */
const IDS_PER_STATEMENT = 2_000;

/**
 * Gives each row its own values with one statement for every set of values
 * instead of one `update` for every row. A document can have a thousand lines,
 * and updating them one at a time takes longer than a transaction may.
 *
 * Like `update`, it throws when a row is not the tenant's or is gone, so call
 * it in a transaction. Name each row once.
 */
export async function updateTogether(
  tx: TenantDb,
  model: TenantModel,
  rows: ReadonlyArray<{ id: string; data: Record<string, Value> }>,
): Promise<void> {
  const sets = new Map<string, { data: Record<string, Value>; ids: string[] }>();
  for (const { id, data } of rows) {
    const key = JSON.stringify(data);
    const set = sets.get(key) ?? { data, ids: [] };
    set.ids.push(id);
    sets.set(key, set);
  }
  for (const { data, ids } of sets.values()) {
    for (let start = 0; start < ids.length; start += IDS_PER_STATEMENT) {
      const part = ids.slice(start, start + IDS_PER_STATEMENT);
      const updated: { count: number } = await tx[model].updateMany({
        where: { id: { in: part } },
        data,
      });
      if (updated.count !== part.length) {
        throw new TenantAccessError("not_found", "A row to update was not found for tenant");
      }
    }
  }
}
