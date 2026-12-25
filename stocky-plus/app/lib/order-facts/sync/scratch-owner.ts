/**
 * Tells whether the process that reserved D scratch space still runs.
 *
 * A process that reserves space listens on a socket file in the scratch root,
 * and its reservation names that file. The operating system closes the socket
 * when the process ends, however it ends, so a connection that is refused
 * proves that the owner is gone. A process number proves nothing: a restarted
 * container hands out the same numbers again. Age proves nothing either.
 *
 * Every other answer (the file is missing, is not a socket, or belongs to
 * another user) is "unknown", and unknown space is never freed. The proof holds
 * on one machine only, so the scratch root must be on its own disk and not on
 * one that several machines share.
 */
import { randomBytes } from "node:crypto";
import { lstat, readdir, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import path from "node:path";

export type DScratchOwnerState = "alive" | "gone" | "unknown";

const OWNER_NAME = /^owner-[0-9a-f]{16}\.sock$/;
const PROBE_TIMEOUT_MS = 1_000;
/** macOS allows 103 bytes, Linux 107. A longer path is cut off, not refused. */
const MAX_SOCKET_PATH_BYTES = 103;

/** Socket names this process listens on, and the current one of each root. */
const ownNames = new Set<string>();
const ownNameByRoot = new Map<string, string>();

export function isDScratchOwnerName(value: unknown): value is string {
  return typeof value === "string" && OWNER_NAME.test(value);
}

async function isOwnSocket(file: string): Promise<boolean> {
  const st = await lstat(file).catch(() => null);
  return Boolean(
    st?.isSocket() &&
      (typeof process.getuid !== "function" || st.uid === process.getuid()),
  );
}

function warnUnowned(why: string): void {
  console.warn(
    `Order import scratch: cannot listen in the scratch folder (${why}); ` +
      "space left by a crash of this process will need an operator",
  );
}

/**
 * The name under which this process owns space in the root. Without one, a
 * reservation still works, but only an operator can free it after a crash.
 */
export async function claimDScratchOwnerName(
  root: string,
): Promise<string | undefined> {
  const current = ownNameByRoot.get(root);
  if (current && (await isOwnSocket(path.join(root, current)))) return current;
  const name = `owner-${randomBytes(8).toString("hex")}.sock`;
  const file = path.join(root, name);
  if (Buffer.byteLength(file) > MAX_SOCKET_PATH_BYTES) {
    warnUnowned("path too long");
    return undefined;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const server = createServer((connection) => connection.destroy());
      server.on("error", reject);
      server.listen(file, () => resolve());
      server.unref();
    });
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: string }).code)
        : "unknown";
    warnUnowned(code);
    return undefined;
  }
  ownNames.add(name);
  ownNameByRoot.set(root, name);
  return name;
}

function probe(file: string): Promise<DScratchOwnerState> {
  return new Promise((resolve) => {
    const socket = createConnection({ path: file });
    const finish = (state: DScratchOwnerState) => {
      socket.destroy();
      resolve(state);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish("unknown"));
    socket.once("connect", () => finish("alive"));
    socket.once("error", (error: NodeJS.ErrnoException) =>
      finish(error.code === "ECONNREFUSED" ? "gone" : "unknown"),
    );
  });
}

/** The state of every owner that has a socket file in the root. */
export async function readDScratchOwners(
  root: string,
): Promise<Map<string, DScratchOwnerState>> {
  const names = (await readdir(root)).filter(isDScratchOwnerName);
  return new Map(
    await Promise.all(
      names.map(async (name): Promise<[string, DScratchOwnerState]> => {
        if (ownNames.has(name)) return [name, "alive"];
        const file = path.join(root, name);
        // Linux also refuses a connection to a plain file.
        if (!(await isOwnSocket(file))) return [name, "unknown"];
        return [name, await probe(file)];
      }),
    ),
  );
}

export async function removeDScratchOwnerSocket(
  root: string,
  name: string,
): Promise<void> {
  await rm(path.join(root, name), { force: true });
}
