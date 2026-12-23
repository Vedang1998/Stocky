/**
 * A login role is created from a SCRAM-SHA-256 verifier computed in the
 * tooling, so its password never appears in statement text (R315-N1).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";
import { provisionControlPlaneRole } from "../../sync-control-plane/roles";
import { getBootstrapClient, resolveBootstrapDatabaseUrl } from "../connection";
import { createLoginRoleSql, scramSha256Verifier } from "../role-password";
import { provisionRoles } from "../roles";

const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const SERVER_HASHED_ROLE = `stocky_pw_server_${suffix}`;
const TOOLING_ROLE = `stocky_pw_tooling_${suffix}`;
const PASSWORD = `pw-${suffix}-it's "quoted" \\ and $pecial`;

function urlFor(role: string, password: string): string {
  const url = new URL(resolveBootstrapDatabaseUrl());
  url.username = role;
  url.password = password;
  return url.toString();
}

async function loginAs(role: string, password: string): Promise<string> {
  const client = new Client({ connectionString: urlFor(role, password) });
  await client.connect();
  try {
    const who = await client.query<{ current_user: string }>(
      "SELECT current_user",
    );
    return who.rows[0].current_user;
  } finally {
    await client.end();
  }
}

/** Stands in for a database with no roles yet and stops at the first CREATE ROLE. */
function clientThatStopsAtCreateRole(): { client: Client; created: string[] } {
  const created: string[] = [];
  const client = {
    query: async (text: string) => {
      if (/^\s*CREATE ROLE/i.test(text)) {
        created.push(text);
        throw new Error("stopped_at_create_role");
      }
      return { rowCount: 0, rows: [] };
    },
  } as unknown as Client;
  return { client, created };
}

describe.sequential("login role passwords", () => {
  let bootstrap: Client;

  beforeAll(async () => {
    bootstrap = await getBootstrapClient();
  });

  afterAll(async () => {
    for (const role of [SERVER_HASHED_ROLE, TOOLING_ROLE]) {
      await bootstrap.query(`DROP ROLE IF EXISTS ${role}`);
    }
    await bootstrap.end();
  });

  async function storedPassword(role: string): Promise<string> {
    const stored = await bootstrap.query<{ rolpassword: string }>(
      "SELECT rolpassword FROM pg_authid WHERE rolname = $1",
      [role],
    );
    return stored.rows[0].rolpassword;
  }

  it("builds the value PostgreSQL itself stores for the same password and salt", async () => {
    await bootstrap.query("SET password_encryption = 'scram-sha-256'");
    await bootstrap.query(
      `CREATE ROLE ${SERVER_HASHED_ROLE} LOGIN PASSWORD '${PASSWORD.replace(/'/g, "''")}'`,
    );
    const serverHashed = await storedPassword(SERVER_HASHED_ROLE);
    const salt = /^SCRAM-SHA-256\$4096:([^$]+)\$/.exec(serverHashed)?.[1];
    expect(salt).toBeTruthy();

    expect(scramSha256Verifier(PASSWORD, Buffer.from(salt!, "base64"))).toBe(
      serverHashed,
    );
  });

  it("creates a role that accepts the password and refuses another", async () => {
    const statement = createLoginRoleSql(TOOLING_ROLE, PASSWORD);
    await bootstrap.query(statement);

    expect(statement).toContain(`'${await storedPassword(TOOLING_ROLE)}'`);
    expect(await loginAs(TOOLING_ROLE, PASSWORD)).toBe(TOOLING_ROLE);
    await expect(loginAs(TOOLING_ROLE, `${PASSWORD}x`)).rejects.toMatchObject({
      code: "28P01",
    });
  });

  it("keeps the password out of the statement and the role without privileges", () => {
    const statement = createLoginRoleSql("stocky_runtime", PASSWORD);

    expect(statement).not.toContain(PASSWORD);
    expect(statement).not.toContain("quoted");
    expect(statement).toMatch(
      /^CREATE ROLE "stocky_runtime" LOGIN PASSWORD 'SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS$/,
    );
  });

  it("uses a new salt for every role", () => {
    expect(scramSha256Verifier(PASSWORD)).not.toBe(
      scramSha256Verifier(PASSWORD),
    );
  });

  it.each([
    ["an empty password", ""],
    ["a password with a letter outside ASCII", "pässword-secret"],
    ["a password with a control character", "pass\tword-secret"],
  ])("refuses %s without repeating it", (_label, password) => {
    let message = "";
    try {
      createLoginRoleSql("stocky_runtime", password);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toMatch(/^role_password_not_printable_ascii:/);
    expect(message).not.toContain("secret");
  });

  it("creates the runtime role without sending its password", async () => {
    const { client, created } = clientThatStopsAtCreateRole();

    await expect(
      provisionRoles(client, {
        apply: true,
        phase: "prepare",
        runtimePassword: PASSWORD,
      }),
    ).rejects.toThrow("stopped_at_create_role");

    expect(created).toHaveLength(1);
    expect(created[0]).not.toContain(PASSWORD);
    expect(created[0]).toContain("LOGIN PASSWORD 'SCRAM-SHA-256$4096:");
  });

  it("creates the control-plane role without sending its password", async () => {
    const { client, created } = clientThatStopsAtCreateRole();

    await expect(
      provisionControlPlaneRole(client, { apply: true, password: PASSWORD }),
    ).rejects.toThrow("stopped_at_create_role");

    expect(created).toHaveLength(1);
    expect(created[0]).not.toContain(PASSWORD);
    expect(created[0]).toContain("LOGIN PASSWORD 'SCRAM-SHA-256$4096:");
  });
});
