/**
 * Who from the app is still connected to the database. The release refuses
 * to run its interrupting steps until this comes back empty.
 */
import type { Client } from "pg";
import { defaultRuntimeRoleName } from "../../app/db/runtime-identity.server";
import { defaultControlPlaneRoleName } from "../sync-control-plane/roles";

export type AppSessions = { role: string; sessions: number };

/** The roles web and worker connect as. */
function appDatabaseRoles(): string[] {
  return [defaultRuntimeRoleName(), defaultControlPlaneRoleName()];
}

/**
 * Sessions of the given roles in this database. `usename` and `datname` are
 * readable for every session without extra privileges, so this works for a
 * migration owner that is not a superuser.
 */
export async function readAppSessions(
  client: Pick<Client, "query">,
  roles: string[] = appDatabaseRoles(),
): Promise<AppSessions[]> {
  const result = await client.query<AppSessions>(
    `SELECT usename::text AS role, count(*)::int AS sessions
       FROM pg_catalog.pg_stat_activity
      WHERE datname = current_database()
        AND usename = ANY($1::text[])
      GROUP BY usename
      ORDER BY usename`,
    [roles],
  );
  return result.rows;
}

export type DrainWait = {
  attempts: number;
  delayMs: number;
  sleep?: (ms: number) => Promise<void>;
};

/** A stopped container's connections can take a few seconds to close. */
const DEFAULT_DRAIN_WAIT: DrainWait = { attempts: 15, delayMs: 2_000 };

/**
 * Polls until no app session is left or the attempts run out, and resolves
 * with whatever is still connected (empty when the app is stopped).
 */
export async function waitForStoppedApp(
  read: () => Promise<AppSessions[]>,
  wait: Partial<DrainWait> = {},
): Promise<AppSessions[]> {
  const { attempts, delayMs } = { ...DEFAULT_DRAIN_WAIT, ...wait };
  const sleep =
    wait.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    const connected = await read();
    if (connected.length === 0 || attempt >= attempts) return connected;
    await sleep(delayMs);
  }
}
