/**
 * Login roles are created with a SCRAM-SHA-256 verifier computed here, so the
 * password itself is never part of a statement. Statement text reaches the
 * server log (log_statement, log_min_duration_statement, a failed statement)
 * and pg_stat_statements; a verifier there does not let anyone log in.
 */
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { quoteIdent } from "./sql";

const SCRAM_ITERATIONS = 4096;
const SCRAM_SALT_BYTES = 16;
const SCRAM_KEY_BYTES = 32;

/**
 * PostgreSQL and its clients run the password through SASLprep before hashing.
 * For printable ASCII that changes nothing, so the verifier built here matches
 * what every client derives. Anything else is refused instead of guessed at.
 */
const PRINTABLE_ASCII = /^[\x20-\x7e]+$/;

function hmacSha256(key: Buffer, message: string): Buffer {
  return createHmac("sha256", key).update(message).digest();
}

/** The value PostgreSQL stores in pg_authid.rolpassword for this password (RFC 5803 layout). */
export function scramSha256Verifier(
  password: string,
  salt: Buffer = randomBytes(SCRAM_SALT_BYTES),
): string {
  if (!PRINTABLE_ASCII.test(password)) {
    throw new Error(
      "role_password_not_printable_ascii: a role password must be 1 or more printable ASCII characters",
    );
  }
  const saltedPassword = pbkdf2Sync(
    password,
    salt,
    SCRAM_ITERATIONS,
    SCRAM_KEY_BYTES,
    "sha256",
  );
  const storedKey = createHash("sha256")
    .update(hmacSha256(saltedPassword, "Client Key"))
    .digest();
  const serverKey = hmacSha256(saltedPassword, "Server Key");
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

/** CREATE ROLE for an app login role: no privileged attribute, no inheritance, no plain password. */
export function createLoginRoleSql(role: string, password: string): string {
  // A verifier is base64 plus `$` and `:`, so it needs no quote escaping.
  return `CREATE ROLE ${quoteIdent(role)} LOGIN PASSWORD '${scramSha256Verifier(password)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`;
}
