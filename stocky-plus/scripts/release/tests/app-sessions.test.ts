/**
 * The stopped-app check against a real PostgreSQL: it must count the app's
 * sessions, ignore everyone else's, and work for a reader with no privileges
 * (the migration owner is not meant to be a superuser).
 */
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getBootstrapClient,
  resolveBootstrapDatabaseUrl,
} from "../../tenant-enforcement/connection";
import { readAppSessions } from "../drain";

const suffix = `${process.pid}_${Date.now().toString(36)}`;
const appRole = `release_app_${suffix}`;
const otherRole = `release_other_${suffix}`;
const readerRole = `release_reader_${suffix}`;
const password = `pw_${suffix}`;

async function open(role: string, database?: string): Promise<Client> {
  const url = new URL(resolveBootstrapDatabaseUrl());
  url.username = role;
  url.password = password;
  if (database) url.pathname = `/${database}`;
  const client = new Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

describe("readAppSessions", () => {
  let bootstrap: Client;
  const opened: Client[] = [];

  beforeAll(async () => {
    bootstrap = await getBootstrapClient();
    for (const role of [appRole, otherRole, readerRole]) {
      await bootstrap.query(
        `CREATE ROLE ${role} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`,
      );
      await bootstrap.query(
        `GRANT CONNECT ON DATABASE ${bootstrap.escapeIdentifier(bootstrap.database!)} TO ${role}`,
      );
    }
  });

  afterAll(async () => {
    await Promise.all(opened.map((client) => client.end().catch(() => {})));
    for (const role of [appRole, otherRole, readerRole]) {
      await bootstrap.query(`DROP OWNED BY ${role}`);
      await bootstrap.query(`DROP ROLE ${role}`);
    }
    await bootstrap.end();
  });

  it("counts the app's sessions, sees them without privileges, and reports none once they close", async () => {
    const reader = await open(readerRole);
    opened.push(reader);
    expect(await readAppSessions(reader, [appRole])).toEqual([]);

    const first = await open(appRole);
    const second = await open(appRole);
    const unrelated = await open(otherRole);
    opened.push(first, second, unrelated);

    expect(await readAppSessions(reader, [appRole])).toEqual([
      { role: appRole, sessions: 2 },
    ]);

    await first.end();
    await second.end();
    // The server drops a closed session from the view a moment after the
    // client returns.
    await expect
      .poll(() => readAppSessions(reader, [appRole]), { timeout: 10_000 })
      .toEqual([]);
  });

  it("does not count sessions of the same role in another database", async () => {
    await bootstrap.query(`GRANT CONNECT ON DATABASE postgres TO ${appRole}`);
    opened.push(await open(appRole, "postgres"));

    expect(await readAppSessions(bootstrap, [appRole])).toEqual([]);
  });
});
