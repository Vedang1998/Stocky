/**
 * Function-owner roles when the migration owner is not a superuser.
 *
 * On PostgreSQL 16 and later, a role with CREATEROLE that creates another role
 * is given membership in it WITH ADMIN OPTION only: it may grant the role, but
 * it neither holds the role's privileges nor may SET ROLE to it. Handing a
 * function to such a role, and later changing that function or the role's
 * default privileges, needs both. The owner therefore grants itself the role
 * WITH INHERIT, SET for the length of one piece of work and takes the grant
 * back afterwards, so the membership at rest stays ADMIN only: the owner role's
 * row-security policies never apply to the migration owner between runs.
 *
 * A superuser needs none of this and runs the work directly.
 */
import type { Client } from "pg";
import { defaultMigrationRoleName } from "../tenant-enforcement/connection";
import { quoteIdent } from "../tenant-enforcement/sql";

const OWNER_ROLE_ATTRIBUTES =
  "NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS NOREPLICATION";

/** pg_roles column, and the clause that puts it back to the value above. */
const ATTRIBUTE_REPAIRS = [
  ["rolcanlogin", "NOLOGIN"],
  ["rolsuper", "NOSUPERUSER"],
  ["rolcreatedb", "NOCREATEDB"],
  ["rolcreaterole", "NOCREATEROLE"],
  ["rolinherit", "NOINHERIT"],
  ["rolbypassrls", "NOBYPASSRLS"],
  ["rolreplication", "NOREPLICATION"],
] as const;

/**
 * Create the role with no attribute, or put back the attributes that differ.
 *
 * PostgreSQL refuses a non-superuser's ALTER ROLE that names SUPERUSER,
 * CREATEDB, BYPASSRLS or REPLICATION even when it would change nothing, so
 * only an attribute that differs is named. One of those four that differs
 * still fails for such an owner, which is the wanted outcome: it needs a
 * superuser to repair.
 */
export async function ensureFunctionOwnerRole(
  client: Client,
  role: string,
): Promise<void> {
  const found = await client.query<Record<string, boolean>>(
    `SELECT ${ATTRIBUTE_REPAIRS.map(([column]) => column).join(", ")}
       FROM pg_roles WHERE rolname = $1`,
    [role],
  );
  const attributes = found.rows[0];
  if (!attributes) {
    await client.query(
      `CREATE ROLE ${quoteIdent(role)} ${OWNER_ROLE_ATTRIBUTES}`,
    );
    return;
  }
  const repairs = ATTRIBUTE_REPAIRS.filter(
    ([column]) => attributes[column],
  ).map(([, clause]) => clause);
  if (repairs.length > 0) {
    await client.query(`ALTER ROLE ${quoteIdent(role)} ${repairs.join(" ")}`);
  }
}

/**
 * A role reaches nothing in schema public without USAGE on it. PUBLIC holds
 * that by default, but a database prepared with PUBLIC removed from the schema
 * does not, so each role that works there is granted it by name.
 */
export async function grantSchemaUsage(
  client: Client,
  role: string,
): Promise<void> {
  await client.query(`GRANT USAGE ON SCHEMA public TO ${quoteIdent(role)}`);
}

/**
 * A function-owner role holds CREATE on schema public only inside
 * `transferFunctionOwnership`. A run that died there leaves it behind, so every
 * provisioning run takes it away and the verifiers report it.
 */
export async function revokeSchemaCreate(
  client: Client,
  role: string,
): Promise<void> {
  await client.query(`REVOKE CREATE ON SCHEMA public FROM ${quoteIdent(role)}`);
}

export async function holdsSchemaCreate(
  client: Client,
  role: string,
): Promise<boolean> {
  const schema = await client.query<{ create: boolean }>(
    `SELECT has_schema_privilege($1, 'public', 'CREATE') AS create`,
    [role],
  );
  return schema.rows[0]?.create === true;
}

export async function lacksSchemaUsage(
  client: Client,
  role: string,
): Promise<boolean> {
  const schema = await client.query<{ usage: boolean }>(
    `SELECT has_schema_privilege($1, 'public', 'USAGE') AS usage`,
    [role],
  );
  return schema.rows[0]?.usage !== true;
}

async function sessionIsSuperuser(client: Client): Promise<boolean> {
  const session = await client.query<{ superuser: boolean }>(
    `SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user`,
  );
  return session.rows[0]?.superuser === true;
}

/**
 * Run `work` holding the privileges of `role` and the right to SET ROLE to it.
 *
 * A session that holds ADMIN OPTION on the role grants itself the role for the
 * work and revokes that grant afterwards, whether the work succeeds or not. A
 * grant left open by an interrupted run is closed the same way by the next.
 */
export async function withPrivilegesOfRole<T>(
  client: Client,
  role: string,
  work: () => Promise<T>,
): Promise<T> {
  if (await sessionIsSuperuser(client)) return work();

  const access = await client.query<{
    own: boolean;
    admin: boolean;
    acts: boolean;
  }>(
    `SELECT current_user = $1 AS own,
            pg_has_role(current_user, $1, 'MEMBER WITH ADMIN OPTION') AS admin,
            pg_has_role(current_user, $1, 'USAGE')
              AND pg_has_role(current_user, $1, 'SET') AS acts`,
    [role],
  );
  const { own, admin, acts } = access.rows[0];
  if (own) return work();
  if (!admin) {
    // Membership someone else granted is theirs to keep or remove.
    if (acts) return work();
    throw new Error(
      `cannot_act_for_role:${role}:the session role holds no ADMIN OPTION on it; ` +
        `a superuser must run GRANT ${quoteIdent(role)} TO <migration owner> WITH ADMIN OPTION once`,
    );
  }

  const member = quoteIdent(role);
  await client.query(
    `GRANT ${member} TO CURRENT_USER WITH INHERIT TRUE, SET TRUE`,
  );
  let result: T;
  try {
    result = await work();
  } catch (error) {
    // Inside a failed transaction the revoke fails too, and the rollback
    // removes the grant with everything else. Report the first failure.
    await client.query(`REVOKE ${member} FROM CURRENT_USER`).catch(() => {});
    throw error;
  }
  await client.query(`REVOKE ${member} FROM CURRENT_USER`);
  return result;
}

/**
 * Make `owner` the owner of a function in schema public. Call it inside
 * `withPrivilegesOfRole(client, owner, ...)`.
 *
 * PostgreSQL lets a non-superuser give a function away only to a role that
 * holds CREATE on the function's schema. The owner role must not keep that
 * privilege, so it holds it only for this one statement.
 */
export async function transferFunctionOwnership(
  client: Client,
  signature: string,
  owner: string,
): Promise<void> {
  const state = await client.query<{ current: string; may_create: boolean }>(
    `SELECT r.rolname AS current,
            has_schema_privilege($2, 'public', 'CREATE') AS may_create
       FROM pg_proc p
       JOIN pg_roles r ON r.oid = p.proowner
      WHERE p.oid = to_regprocedure($1)`,
    [signature, owner],
  );
  const row = state.rows[0];
  if (!row) throw new Error(`function_missing:${signature}`);
  if (row.current === owner) return;

  const transfer = `ALTER FUNCTION ${signature} OWNER TO ${quoteIdent(owner)}`;
  if (row.may_create || (await sessionIsSuperuser(client))) {
    await client.query(transfer);
    return;
  }
  const schemaCreate = `CREATE ON SCHEMA public`;
  await client.query(`GRANT ${schemaCreate} TO ${quoteIdent(owner)}`);
  try {
    await client.query(transfer);
  } finally {
    await client
      .query(`REVOKE ${schemaCreate} FROM ${quoteIdent(owner)}`)
      .catch(() => {});
  }
  if (await holdsSchemaCreate(client, owner)) {
    throw new Error(`owner_role_kept_schema_create:${owner}`);
  }
}

/**
 * Memberships that involve `role`, in either direction, other than the one a
 * non-superuser migration owner cannot avoid: its own ADMIN-only membership in
 * a role it created. Each is returned as `<granted>:<member>`, with the
 * options when the member is the migration owner.
 */
export async function unapprovedMemberships(
  client: Client,
  role: string,
): Promise<string[]> {
  const shopOwner = await client.query<{ owner: string }>(
    `SELECT r.rolname AS owner
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_roles r ON r.oid = c.relowner
      WHERE n.nspname = 'public' AND c.relname = 'Shop'`,
  );
  const creators = new Set([
    defaultMigrationRoleName(),
    ...shopOwner.rows.map((row) => row.owner),
  ]);
  const memberships = await client.query<{
    granted: string;
    member: string;
    admin_option: boolean;
    inherit_option: boolean;
    set_option: boolean;
  }>(
    `SELECT r.rolname AS granted, m.rolname AS member,
            am.admin_option, am.inherit_option, am.set_option
       FROM pg_auth_members am
       JOIN pg_roles r ON r.oid = am.roleid
       JOIN pg_roles m ON m.oid = am.member
      WHERE r.rolname = $1 OR m.rolname = $1
      ORDER BY 1, 2, 3, 4, 5`,
    [role],
  );
  const unapproved: string[] = [];
  for (const row of memberships.rows) {
    const creatorEdge = row.granted === role && creators.has(row.member);
    if (!creatorEdge) {
      unapproved.push(`${row.granted}:${row.member}`);
    } else if (!row.admin_option || row.inherit_option || row.set_option) {
      unapproved.push(
        `${row.granted}:${row.member}:admin=${row.admin_option}:inherit=${row.inherit_option}:set=${row.set_option}`,
      );
    }
  }
  return unapproved;
}
