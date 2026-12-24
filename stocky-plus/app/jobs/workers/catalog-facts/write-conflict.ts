import { Prisma } from "@prisma/client";
import { sqlStateOf } from "../../../lib/catalog-facts/compatibility-projection/errors";

const WRITE_CONFLICT_TRIES = 3;

/**
 * Two transactions that lock the same facts in a different order can deadlock.
 * PostgreSQL cancels one and nothing of it is kept, so running it again is safe.
 */
export async function retryOnWriteConflict<T>(
  run: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (attempt >= WRITE_CONFLICT_TRIES || !isWriteConflict(error)) {
        throw error;
      }
    }
  }
}

function isWriteConflict(error: unknown): boolean {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (error.code === "P2034") return true;
  const sqlState = sqlStateOf(error);
  return sqlState === "40P01" || sqlState === "40001";
}
