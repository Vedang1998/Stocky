/**
 * D-owned validated-source staging. Scratch files are worker-local, per-shop,
 * disposable, and not source authority. Parent closure is indexed membership
 * after validated EOF — not quantity, next-root, or groupObjects:false order.
 *
 * Blank/whitespace-only physical lines are framing only: they do not occupy a
 * checkpoint ordinal. `lastPhysicalOrdinal` counts JSON objects in stream order.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  compareUnsignedCountToken,
  validateUnsignedCountToken,
} from "../../catalog-facts/ingest/counts";
import {
  ORDER_FACTS_D_API_VERSION,
  ORDER_FACTS_JSONL_ID_SORT_CHUNK,
  ORDER_FACTS_JSONL_MAX_LINE_BYTES,
  ORDER_FACTS_JSONL_MAX_LIVE_BYTES,
  ORDER_FACTS_JSONL_MAX_SCRATCH_ATTEMPTS,
  ORDER_FACTS_JSONL_MAX_SCRATCH_BYTES,
  ORDER_FACTS_SCRATCH_ATTEMPT_PREFIX,
  ORDER_FACTS_SCRATCH_MARKER,
  ORDER_FACTS_SCRATCH_METADATA_ALLOWANCE_BYTES,
  ORDER_FACTS_SCRATCH_PREFIX,
  ORDER_FACTS_SCRATCH_QUOTA_LOCK,
  ORDER_FACTS_SCRATCH_RESERVATION,
  ORDER_FACTS_SCRATCH_RESOURCE_REASON,
  ORDER_FACTS_SCRATCH_WAIT_LIMIT_MS,
  ORDER_FACTS_SOURCE_MANIFEST_VERSION,
  ORDER_GID_PREFIX,
} from "./constants";
import { OrderFactsJsonlError, OrderFactsScratchBusyError } from "./errors";
import {
  readDScratchOwners,
  removeDScratchOwnerSocket,
  type DScratchOwnerState,
} from "./scratch-owner";
import {
  decideReservedBytes,
  emptyDScratchLedger,
  isAttemptBasename,
  isReservationTempName,
  occupiedScratchBytes,
  quotaLockPath,
  readDScratchReservationFile,
  refuseIndeterminateScratchQuota,
  removeAttemptReservation,
  resolveDScratchLedger,
  saveDScratchReservations,
  snapshotDScratchOccupancy,
  withDScratchQuotaLock,
  writeAttemptReservation,
  type DScratchLedgerIntegrity,
  type DScratchOccupancySnapshot,
  type DScratchReservationLedger,
} from "./scratch-quota";
import {
  hashFileSha256,
  verifyValidatedSourceManifest,
  writeValidatedSourceManifest,
  type SourceEpochBinding,
  type ValidatedSourceManifest,
} from "./source-digest";
import { assertUniqueSortedFile, externalSortLines } from "./source-sort";
import type { JsonlAssemblyResult, JsonlByteSource, JsonlObject } from "./types";

export type { SourceEpochBinding, ValidatedSourceManifest };

export type JsonlIndexKind = "R" | "C";

export type JsonlIndexRow = {
  ordinal: number;
  offset: number;
  length: number;
  kind: JsonlIndexKind;
  id: string;
  parentId: string;
};

export type EmitSlice = {
  minOrdinal: number;
  offset: number;
  length: number;
};

export type ScratchOwnershipHandle = {
  readonly dir: string;
  readonly token: string;
  readonly shopId: string;
  readonly syncRunId: string;
  readonly createdPid: number;
  readonly createdAt: string;
  readonly reservedBytes: number;
};

export type { DScratchOccupancySnapshot };

const AUTHENTIC_SCRATCH_HANDLES = new WeakSet<ScratchOwnershipHandle>();
const LIVE_SCRATCH_BASENAMES: Record<string, true> = Object.create(null);

function rememberLiveScratchBasename(name: string): void {
  LIVE_SCRATCH_BASENAMES[name] = true;
}

function forgetLiveScratchBasename(name: string): void {
  delete LIVE_SCRATCH_BASENAMES[name];
}

function liveScratchBasenameList(): string[] {
  return Object.keys(LIVE_SCRATCH_BASENAMES);
}

function isLiveScratchBasename(name: string): boolean {
  return LIVE_SCRATCH_BASENAMES[name] === true;
}

export type ValidatedSourceStage = {
  status: "COMPLETE";
  dir: string;
  jsonlPath: string;
  indexPath: string;
  idsPath: string;
  groupedPath: string;
  emitPath: string;
  manifestPath: string;
  objectCount: number;
  rootCount: number;
  lastPhysicalOrdinal: number;
  owned: true;
  ownership: ScratchOwnershipHandle;
  manifest: ValidatedSourceManifest;
};

export type StageFail = Extract<
  JsonlAssemblyResult,
  { status: Exclude<JsonlAssemblyResult["status"], "COMPLETE"> }
>;

export type StageResult = ValidatedSourceStage | StageFail;

export type StageJsonlOptions = {
  shopId?: string;
  syncRunId?: string;
  maxLineBytes?: number;
  maxLiveBytes?: number;
  maxScratchBytes?: number;
  expectedObjectCount?: string | null;
  expectedRootObjectCount?: string | null;
  scratchRoot?: string;
  epoch?: SourceEpochBinding;
  maxScratchAttempts?: number;
  reservedBytes?: number;
};

function fail(
  status: StageFail["status"],
  reason: string,
  extras?: { objectCount?: number; rootCount?: number; lastPhysicalOrdinal?: number },
): StageFail {
  return {
    status,
    reason,
    rootGids: [],
    objectCount: extras?.objectCount ?? 0,
    rootCount: extras?.rootCount ?? 0,
    lastPhysicalOrdinal: extras?.lastPhysicalOrdinal ?? 0,
  };
}

function isEnospc(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: string }).code === "ENOSPC",
  );
}

function safeSegment(value: string, fallback: string): string {
  const trimmed = value.trim();
  const cleaned = trimmed.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  if (!cleaned || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

async function chunksOf(
  source: JsonlByteSource,
): Promise<AsyncGenerator<Uint8Array | string>> {
  async function* iterate() {
    if (Symbol.asyncIterator in Object(source)) {
      yield* source as AsyncIterable<Uint8Array | string>;
      return;
    }
    const reader = (source as ReadableStream<Uint8Array>).getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      reader.releaseLock();
    }
  }
  return iterate();
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function isRecord(value: unknown): value is JsonlObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function markerPath(dir: string): string {
  return path.join(dir, ORDER_FACTS_SCRATCH_MARKER);
}

async function assertOwnedDirectory(dir: string): Promise<void> {
  const st = await lstat(dir);
  if (st.isSymbolicLink()) {
    throw new OrderFactsJsonlError(
      "scratch_symlink_refused",
      `refusing to use symlink scratch ${dir}`,
    );
  }
  if (!st.isDirectory()) {
    throw new OrderFactsJsonlError(
      "scratch_not_directory",
      `scratch path is not a directory ${dir}`,
    );
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new OrderFactsJsonlError(
      "scratch_unowned",
      `refusing unowned scratch ${dir}`,
    );
  }
}

export async function measureDScratchTreeBytes(dir: string): Promise<number> {
  const st = await lstat(dir).catch(() => null);
  if (!st) return 0;
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  const entries = await readdir(dir);
  let total = 0;
  for (const name of entries) {
    total += await measureDScratchTreeBytes(path.join(dir, name));
  }
  return total;
}

export type DScratchNamespaceInspection = {
  root: string;
  leftoverAttemptCount: number;
  leftoverBytes: number;
  orphanMetadataPresent: boolean;
  attemptDirs: Array<{
    dir: string;
    bytes: number;
    hasMarker: boolean;
    symlink: boolean;
  }>;
};

export function defaultDScratchRoot(): string {
  return path.join(os.tmpdir(), ORDER_FACTS_SCRATCH_PREFIX);
}

export async function inspectDScratchNamespace(
  scratchRoot: string,
): Promise<DScratchNamespaceInspection> {
  const attemptDirs: DScratchNamespaceInspection["attemptDirs"] = [];
  const st = await lstat(scratchRoot).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return {
      root: scratchRoot,
      leftoverAttemptCount: 0,
      leftoverBytes: 0,
      orphanMetadataPresent: false,
      attemptDirs,
    };
  }
  const entries = await readdir(scratchRoot);
  let leftoverBytes = 0;
  let orphanMetadataPresent = false;
  for (const name of entries) {
    if (
      name === ORDER_FACTS_SCRATCH_QUOTA_LOCK ||
      name === ORDER_FACTS_SCRATCH_RESERVATION ||
      name === ORDER_FACTS_SCRATCH_MARKER
    ) {
      continue;
    }
    const full = path.join(scratchRoot, name);
    const child = await lstat(full).catch(() => null);
    if (!child) continue;
    if (child.isSymbolicLink()) {
      attemptDirs.push({
        dir: full,
        bytes: 0,
        hasMarker: false,
        symlink: true,
      });
      continue;
    }
    if (!child.isDirectory() || !name.startsWith(ORDER_FACTS_SCRATCH_ATTEMPT_PREFIX)) {
      leftoverBytes += child.isFile() ? child.size : await measureDScratchTreeBytes(full);
      if (child.isFile() && isReservationTempName(name)) {
        orphanMetadataPresent = true;
      }
      continue;
    }
    const bytes = await measureDScratchTreeBytes(full);
    leftoverBytes += bytes;
    attemptDirs.push({
      dir: full,
      bytes,
      hasMarker: await lstat(markerPath(full))
        .then((marker) => marker.isFile() && !marker.isSymbolicLink())
        .catch(() => false),
      symlink: false,
    });
  }
  return {
    root: scratchRoot,
    leftoverAttemptCount: attemptDirs.filter((row) => !row.symlink).length,
    leftoverBytes,
    orphanMetadataPresent,
    attemptDirs,
  };
}

export async function inspectDScratchOccupancy(input: {
  scratchRoot: string;
  maxScratchBytes?: number;
  maxScratchAttempts?: number;
}): Promise<DScratchOccupancySnapshot> {
  const inspection = await inspectDScratchNamespace(input.scratchRoot);
  const file = await readDScratchReservationFile(input.scratchRoot);
  const marker = await readScratchMarker(input.scratchRoot);
  const namespaceMarkerPresent =
    marker?.owned === true && marker.prefix === ORDER_FACTS_SCRATCH_PREFIX;
  let integrity: DScratchLedgerIntegrity;
  let ledger = emptyDScratchLedger();
  if (file.kind === "ok") {
    integrity = "ok";
    ledger = file.ledger;
  } else if (file.kind === "integrity_failed") {
    integrity = file.integrity;
  } else if (namespaceMarkerPresent || inspection.leftoverAttemptCount > 0) {
    integrity = "missing";
  } else {
    integrity = "uninitialized";
  }
  const lock = await lstat(quotaLockPath(input.scratchRoot)).catch(() => null);
  return snapshotDScratchOccupancy({
    inspection,
    ledger,
    ledgerIntegrity: integrity,
    maxScratchBytes: input.maxScratchBytes,
    maxScratchAttempts: input.maxScratchAttempts,
    staleLockPresent: Boolean(lock?.isDirectory()),
    liveAttemptBasenames: liveScratchBasenameList(),
  });
}

export function sanitizeDScratchOccupancy(
  occupancy: DScratchOccupancySnapshot,
): {
  leftoverAttemptCount: number;
  unknownAttemptCount: number;
  observedBytes: number;
  reservedBytes: number;
  oldestAgeMs: number | null;
  maxScratchAttempts: number;
  maxScratchBytes: number;
  operatorInterventionRequired: boolean;
  ledgerIntegrity: DScratchLedgerIntegrity;
  orphanMetadataPresent: boolean;
  reasonCode: typeof ORDER_FACTS_SCRATCH_RESOURCE_REASON;
} {
  return {
    leftoverAttemptCount:
      occupancy.activeAttemptCount + occupancy.unknownAttemptCount,
    unknownAttemptCount: occupancy.unknownAttemptCount,
    observedBytes: occupancy.observedBytes,
    reservedBytes: occupancy.reservedBytes,
    oldestAgeMs: occupancy.oldestAgeMs,
    maxScratchAttempts: occupancy.attemptCap,
    maxScratchBytes: occupancy.byteCap,
    operatorInterventionRequired: occupancy.operatorInterventionRequired,
    ledgerIntegrity: occupancy.ledgerIntegrity,
    orphanMetadataPresent: occupancy.orphanMetadataPresent,
    reasonCode: ORDER_FACTS_SCRATCH_RESOURCE_REASON,
  };
}

async function readScratchMarker(
  dir: string,
): Promise<{
  token?: unknown;
  owned?: unknown;
  prefix?: unknown;
  createdAt?: unknown;
} | null> {
  try {
    const st = await lstat(markerPath(dir));
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const parsed: unknown = JSON.parse(await readFile(markerPath(dir), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as {
      token?: unknown;
      owned?: unknown;
      prefix?: unknown;
      createdAt?: unknown;
    };
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function writeNamespaceMarker(
  root: string,
): Promise<"created" | "existing"> {
  try {
    await writeFile(
      markerPath(root),
      `${JSON.stringify({
        owned: true,
        prefix: ORDER_FACTS_SCRATCH_PREFIX,
        kind: "namespace",
        pid: process.pid,
        createdAt: new Date().toISOString(),
      })}\n`,
      { mode: 0o600, flag: "wx" },
    );
    return "created";
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: string }).code)
        : "";
    if (code !== "EEXIST") throw error;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const existing = await readScratchMarker(root);
      if (
        existing &&
        existing.owned === true &&
        existing.prefix === ORDER_FACTS_SCRATCH_PREFIX
      ) {
        return "existing";
      }
      await sleep(20);
    }
    throw new OrderFactsJsonlError(
      "scratch_unowned",
      `refusing foreign D scratch namespace ${root}`,
    );
  }
}

/**
 * Frees what a process that is proven gone left behind: its attempt
 * directories, their reservations and its socket file. A directory that is not
 * a marked D directory, or whose owner may still run, is left alone, and so
 * keeps its space reserved. The caller holds the quota lock. Returns the state
 * of every owner it found.
 */
async function releaseScratchOfGoneProcesses(
  root: string,
): Promise<Map<string, DScratchOwnerState>> {
  const owners = await readDScratchOwners(root);
  const gone = new Set(
    [...owners.keys()].filter((name) => owners.get(name) === "gone"),
  );
  const file = await readDScratchReservationFile(root);
  if (gone.size === 0 || file.kind !== "ok") return owners;
  const { reservations } = file.ledger;
  let released = 0;
  for (const [name, { owner }] of Object.entries(reservations)) {
    if (!owner || !gone.has(owner)) continue;
    const dir = path.join(root, name);
    if (!(await isMarkedAttemptOrAbsent(dir))) continue;
    await rm(dir, { recursive: true, force: true });
    delete reservations[name];
    released += 1;
  }
  if (released > 0) {
    await saveDScratchReservations(root, file.ledger);
    console.warn(
      `Order import scratch: freed ${released} reservation(s) of a stopped process`,
    );
  }
  const stillNamed = new Set(Object.values(reservations).map((row) => row.owner));
  for (const name of gone) {
    if (!stillNamed.has(name)) await removeDScratchOwnerSocket(root, name);
  }
  return owners;
}

/** Whether every reservation belongs to a process that is known to run. */
function heldByRunningImports(
  ledger: DScratchReservationLedger,
  owners: Map<string, DScratchOwnerState>,
): boolean {
  const rows = Object.values(ledger.reservations);
  const oldestAllowed = Date.now() - ORDER_FACTS_SCRATCH_WAIT_LIMIT_MS;
  return (
    rows.length > 0 &&
    rows.every(
      ({ owner, createdAt }) =>
        owner !== undefined &&
        owners.get(owner) === "alive" &&
        Date.parse(createdAt) > oldestAllowed,
    )
  );
}

async function isMarkedAttemptOrAbsent(dir: string): Promise<boolean> {
  try {
    await assertOwnedDirectory(dir);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  const marker = await readScratchMarker(dir);
  return marker?.owned === true && marker.prefix === ORDER_FACTS_SCRATCH_PREFIX;
}

export async function createOwnedScratchDir(input: {
  shopId?: string;
  syncRunId?: string;
  scratchRoot?: string;
  maxScratchBytes?: number;
  maxScratchAttempts?: number;
  reservedBytes?: number;
}): Promise<ScratchOwnershipHandle> {
  const root = input.scratchRoot ?? defaultDScratchRoot();
  const shop = safeSegment(input.shopId ?? "local", "local");
  const run = safeSegment(
    input.syncRunId ?? `run-${process.pid}-${Date.now()}`,
    `run-${process.pid}`,
  );
  const maxScratchBytes = input.maxScratchBytes ?? ORDER_FACTS_JSONL_MAX_SCRATCH_BYTES;
  const maxScratchAttempts =
    input.maxScratchAttempts ?? ORDER_FACTS_JSONL_MAX_SCRATCH_ATTEMPTS;
  await mkdir(root, { recursive: true, mode: 0o700 });
  await assertOwnedDirectory(root);
  return withDScratchQuotaLock(root, async () => {
    const markerState = await writeNamespaceMarker(root);
    const owners = await releaseScratchOfGoneProcesses(root);
    const inspection = await inspectDScratchNamespace(root);
    if (inspection.leftoverAttemptCount >= maxScratchAttempts) {
      throw new OrderFactsJsonlError(
        "scratch_resource_exhausted",
        `D scratch attempt count ${inspection.leftoverAttemptCount} reached ${maxScratchAttempts}`,
      );
    }
    const resolved = resolveDScratchLedger({
      file: await readDScratchReservationFile(root),
      namespaceMarkerCreated: markerState === "created",
      attemptDirCount: inspection.leftoverAttemptCount,
    });
    if (resolved.status !== "ok") {
      throw new OrderFactsJsonlError(
        "scratch_resource_exhausted",
        `D scratch reservation ledger integrity ${resolved.integrity}; refusing admission`,
      );
    }
    const ledger: DScratchReservationLedger = resolved.ledger;
    const reservationCount = Object.keys(ledger.reservations).length;
    if (reservationCount >= maxScratchAttempts) {
      throw new OrderFactsJsonlError(
        "scratch_resource_exhausted",
        `D scratch reservation count ${reservationCount} reached ${maxScratchAttempts}`,
      );
    }
    const stats = occupiedScratchBytes(inspection, ledger);
    refuseIndeterminateScratchQuota(
      resolved.integrity,
      stats.unknownAttemptCount,
      inspection.orphanMetadataPresent,
    );
    let reservedBytes: number;
    try {
      reservedBytes = decideReservedBytes({
        occupied: stats.occupied,
        maxScratchBytes,
        requested: input.reservedBytes,
      });
    } catch (error) {
      if (
        error instanceof OrderFactsJsonlError &&
        heldByRunningImports(ledger, owners)
      ) {
        throw new OrderFactsScratchBusyError(error.message);
      }
      throw error;
    }
    const dir = await mkdtemp(
      path.join(root, `${ORDER_FACTS_SCRATCH_ATTEMPT_PREFIX}${shop}-${run}-`),
    );
    let persisted = false;
    try {
      const created = await lstat(dir);
      if (created.isSymbolicLink()) {
        throw new OrderFactsJsonlError(
          "scratch_symlink_refused",
          `refusing to use symlink scratch ${dir}`,
        );
      }
      await assertOwnedDirectory(dir);
      const token = randomBytes(32).toString("hex");
      const createdAt = new Date().toISOString();
      await writeAttemptReservation({
        root,
        ledger,
        attemptBasename: path.basename(dir),
        reservedBytes,
      });
      persisted = true;
      await writeFile(
        markerPath(dir),
        `${JSON.stringify({
          owned: true,
          prefix: ORDER_FACTS_SCRATCH_PREFIX,
          kind: "attempt",
          token,
          shopId: input.shopId ?? null,
          syncRunId: input.syncRunId ?? null,
          pid: process.pid,
          createdAt,
        })}\n`,
        { mode: 0o600, flag: "wx" },
      );
      const marker = await lstat(markerPath(dir));
      if (marker.isSymbolicLink()) {
        throw new OrderFactsJsonlError(
          "scratch_symlink_refused",
          `refusing symlink ownership marker ${dir}`,
        );
      }
      const resolvedPath = await realpath(dir);
      const handle: ScratchOwnershipHandle = Object.freeze({
        dir: resolvedPath,
        token,
        shopId: input.shopId ?? "local",
        syncRunId: input.syncRunId ?? run,
        createdPid: process.pid,
        createdAt,
        reservedBytes,
      });
      AUTHENTIC_SCRATCH_HANDLES.add(handle);
      rememberLiveScratchBasename(path.basename(resolvedPath));
      return handle;
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      if (persisted) {
        await removeAttemptReservation({
          root,
          ledger,
          attemptBasename: path.basename(dir),
        }).catch(() => undefined);
      }
      throw error;
    }
  });
}

async function releaseReservationAndDir(
  handle: ScratchOwnershipHandle,
  scratchRoot?: string,
): Promise<void> {
  const prefix = scratchRoot ?? defaultDScratchRoot();
  await withDScratchQuotaLock(prefix, async () => {
    const liveStat = await lstat(handle.dir).catch(() => null);
    if (liveStat?.isSymbolicLink()) {
      throw new OrderFactsJsonlError(
        "scratch_symlink_refused",
        `refusing to follow symlink scratch ${handle.dir}`,
      );
    }
    if (liveStat) {
      const resolvedPrefix = await realpath(prefix).catch(() => path.resolve(prefix));
      const resolved = await realpath(handle.dir);
      if (!resolved.startsWith(resolvedPrefix + path.sep) && resolved !== resolvedPrefix) {
        throw new OrderFactsJsonlError(
          "scratch_unowned",
          "refusing to delete scratch outside the D prefix",
        );
      }
      if (resolved !== handle.dir && path.resolve(handle.dir) !== resolved) {
        throw new OrderFactsJsonlError(
          "scratch_symlink_refused",
          `refusing path-substituted scratch ${handle.dir}`,
        );
      }
      await assertOwnedDirectory(handle.dir);
      const marker = await readScratchMarker(handle.dir);
      if (
        !marker ||
        marker.owned !== true ||
        marker.prefix !== ORDER_FACTS_SCRATCH_PREFIX ||
        marker.token !== handle.token
      ) {
        throw new OrderFactsJsonlError(
          "scratch_unowned",
          `refusing scratch without matching ownership token ${handle.dir}`,
        );
      }
      await rm(resolved, { recursive: true, force: false });
    }
    const file = await readDScratchReservationFile(prefix);
    if (file.kind !== "ok") {
      throw new OrderFactsJsonlError(
        "scratch_resource_exhausted",
        "D scratch reservation ledger is indeterminate after owned files were removed; capacity stays reserved",
      );
    }
    await removeAttemptReservation({
      root: prefix,
      ledger: file.ledger,
      attemptBasename: path.basename(handle.dir),
    });
  });
}

export async function disposeOwnedScratch(
  handle: ScratchOwnershipHandle | string | null | undefined,
  scratchRoot?: string,
): Promise<void> {
  if (!handle) return;
  if (typeof handle === "string") {
    throw new OrderFactsJsonlError(
      "scratch_unowned",
      "refusing path-only scratch disposal",
    );
  }
  if (!AUTHENTIC_SCRATCH_HANDLES.has(handle)) {
    throw new OrderFactsJsonlError(
      "scratch_unowned",
      "refusing scratch disposal without an authentic ownership handle",
    );
  }
  await releaseReservationAndDir(handle, scratchRoot);
  forgetLiveScratchBasename(path.basename(handle.dir));
}

export async function reclaimOperatorSelectedDScratch(input: {
  scratchRoot: string;
  attemptBasenames: string[];
  quiescenceConfirmed: true;
}): Promise<{
  reclaimed: string[];
  skipped: Array<{ name: string; reason: string }>;
}> {
  if (input.quiescenceConfirmed !== true) {
    throw new OrderFactsJsonlError(
      "scratch_unowned",
      "refusing reclaim without operator quiescence confirmation",
    );
  }
  const root = input.scratchRoot;
  await assertOwnedDirectory(root);
  const resolvedRoot = await realpath(root);
  const reclaimed: string[] = [];
  const skipped: Array<{ name: string; reason: string }> = [];
  if (input.attemptBasenames.includes(ORDER_FACTS_SCRATCH_QUOTA_LOCK)) {
    await rm(quotaLockPath(root), { recursive: true, force: true }).catch(
      () => undefined,
    );
    reclaimed.push(ORDER_FACTS_SCRATCH_QUOTA_LOCK);
  }
  await withDScratchQuotaLock(root, async () => {
    for (const name of input.attemptBasenames) {
      if (name === ORDER_FACTS_SCRATCH_QUOTA_LOCK) {
        continue;
      }
      if (!isAttemptBasename(name) || name.includes("/") || name.includes("..")) {
        skipped.push({ name, reason: "not_an_attempt_basename" });
        continue;
      }
      const full = path.join(root, name);
      const st = await lstat(full).catch(() => null);
      if (!st) {
        reclaimed.push(name);
        continue;
      }
      if (st.isSymbolicLink()) {
        skipped.push({ name, reason: "symlink_refused" });
        continue;
      }
      const resolved = await realpath(full).catch(() => null);
      if (!resolved || !resolved.startsWith(resolvedRoot + path.sep)) {
        skipped.push({ name, reason: "outside_namespace" });
        continue;
      }
      const marker = await readScratchMarker(full);
      if (
        !marker ||
        marker.owned !== true ||
        marker.prefix !== ORDER_FACTS_SCRATCH_PREFIX
      ) {
        skipped.push({ name, reason: "not_verified_d_resource" });
        continue;
      }
      if (
        isLiveScratchBasename(name) ||
        (typeof (marker as { pid?: unknown }).pid === "number" &&
          (marker as { pid: number }).pid === process.pid)
      ) {
        skipped.push({ name, reason: "live_writer" });
        continue;
      }
      await rm(resolved, { recursive: true, force: false });
      reclaimed.push(name);
    }
    const remaining = await inspectDScratchNamespace(root);
    const file = await readDScratchReservationFile(root);
    if (file.kind === "ok") {
      let changed = false;
      for (const name of reclaimed) {
        if (name in file.ledger.reservations) {
          delete file.ledger.reservations[name];
          changed = true;
        }
      }
      if (changed) {
        await saveDScratchReservations(root, file.ledger);
      }
    } else if (remaining.leftoverAttemptCount === 0) {
      await saveDScratchReservations(root, emptyDScratchLedger());
    }
  });
  return { reclaimed, skipped };
}

export async function reinitializeDScratchReservationLedgerAfterQuiescence(input: {
  scratchRoot: string;
  quiescenceConfirmed: true;
}): Promise<{ ledgerIntegrity: "ok" }> {
  if (input.quiescenceConfirmed !== true) {
    throw new OrderFactsJsonlError(
      "scratch_unowned",
      "refusing ledger reinitialization without operator quiescence confirmation",
    );
  }
  const root = input.scratchRoot;
  await assertOwnedDirectory(root);
  await withDScratchQuotaLock(root, async () => {
    const inspection = await inspectDScratchNamespace(root);
    if (inspection.leftoverAttemptCount > 0) {
      throw new OrderFactsJsonlError(
        "scratch_resource_exhausted",
        "refusing ledger reinitialization while attempt directories remain",
      );
    }
    const entries = await readdir(root);
    for (const name of entries) {
      if (!isReservationTempName(name)) continue;
      const full = path.join(root, name);
      const st = await lstat(full).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      await rm(full, { force: true });
    }
    await saveDScratchReservations(root, emptyDScratchLedger());
  });
  return { ledgerIntegrity: "ok" };
}

function tsvEscape(value: string): string {
  if (/[\t\n\r]/.test(value)) {
    throw new OrderFactsJsonlError(
      "jsonl_id_invalid",
      "JSONL id contains a delimiter",
    );
  }
  return value;
}

export async function writeStreamChunk(
  stream: NodeJS.WritableStream,
  chunk: string | Buffer,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      stream.off("drain", onDrain);
      stream.off("error", onError);
      if (error) reject(error);
      else resolve();
    };
    const onDrain = () => finish();
    const onError = (error: Error) => finish(error);
    stream.once("error", onError);
    try {
      const ok = stream.write(chunk);
      if (ok) finish();
      else stream.once("drain", onDrain);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function parseGroupedLine(line: string): JsonlIndexRow {
  const cols = line.split("\t");
  const groupKey = cols[0] ?? "";
  const kind: JsonlIndexKind = cols[1] === "C" ? "C" : "R";
  return {
    ordinal: Number.parseInt(cols[2] ?? "", 10),
    offset: Number.parseInt(cols[3] ?? "", 10),
    length: Number.parseInt(cols[4] ?? "", 10),
    kind,
    id: cols[5] ?? "",
    parentId: kind === "C" ? groupKey : "",
  };
}

async function* iterateFileLines(
  filePath: string,
): AsyncGenerator<{ line: string; offset: number; length: number }> {
  const stream = createReadStream(filePath);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let leftover = "";
  let offset = 0;
  try {
    for await (const chunk of stream) {
      leftover +=
        typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      let newline = leftover.indexOf("\n");
      while (newline >= 0) {
        const rawLine = leftover.slice(0, newline);
        leftover = leftover.slice(newline + 1);
        const consumed = newline + 1;
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line !== "") {
          yield { line, offset, length: consumed };
        }
        offset += consumed;
        newline = leftover.indexOf("\n");
      }
    }
    leftover += decoder.decode();
    if (leftover !== "") {
      yield { line: leftover, offset, length: utf8Bytes(leftover) };
    }
  } finally {
    stream.destroy();
  }
}

async function validateGroupedAndWriteEmit(input: {
  groupedPath: string;
  emitPath: string;
  maxLiveBytes: number;
  objectCount: number;
  rootCount: number;
  lastPhysicalOrdinal: number;
}): Promise<StageFail | null> {
  const emitOut = createWriteStream(input.emitPath, { mode: 0o600 });
  try {
    let currentKey: string | null = null;
    let hasRoot = false;
    let liveBytes = 0;
    let minOrdinal = Number.POSITIVE_INFINITY;
    let groupStart = 0;
    let groupEnd = 0;

    const flush = async (): Promise<StageFail | null> => {
      if (currentKey == null) return null;
      if (!hasRoot) {
        return fail(
          "MIS_PARENTED",
          `JSONL children referenced missing parent ${currentKey}`,
          {
            objectCount: input.objectCount,
            rootCount: input.rootCount,
            lastPhysicalOrdinal: input.lastPhysicalOrdinal,
          },
        );
      }
      if (liveBytes > input.maxLiveBytes) {
        return fail(
          "OPEN_PARENT_BOUND",
          `live JSONL assembly bytes exceeded ${input.maxLiveBytes}`,
          {
            objectCount: input.objectCount,
            rootCount: input.rootCount,
            lastPhysicalOrdinal: input.lastPhysicalOrdinal,
          },
        );
      }
      const padded = String(minOrdinal).padStart(20, "0");
      await writeStreamChunk(
        emitOut,
        `${padded}\t${groupStart}\t${groupEnd - groupStart}\n`,
      );
      return null;
    };

    for await (const row of iterateFileLines(input.groupedPath)) {
      const cols = row.line.split("\t");
      const groupKey = cols[0] ?? "";
      const kind = cols[1] === "C" ? "C" : "R";
      const ordinal = Number.parseInt(cols[2] ?? "", 10);
      const length = Number.parseInt(cols[4] ?? "", 10);
      if (currentKey != null && groupKey !== currentKey) {
        const flushed = await flush();
        if (flushed) return flushed;
        hasRoot = false;
        liveBytes = 0;
        minOrdinal = Number.POSITIVE_INFINITY;
        groupStart = row.offset;
      }
      if (currentKey == null) groupStart = row.offset;
      currentKey = groupKey;
      if (kind === "R") hasRoot = true;
      liveBytes += Number.isFinite(length) ? length : 0;
      if (Number.isFinite(ordinal)) {
        minOrdinal = Math.min(minOrdinal, ordinal);
      }
      groupEnd = row.offset + row.length;
    }
    const flushed = await flush();
    if (flushed) return flushed;
  } finally {
    await new Promise<void>((resolve) => {
      if (emitOut.destroyed) {
        resolve();
        return;
      }
      emitOut.end(() => resolve());
      emitOut.once("error", () => resolve());
    });
  }
  return null;
}

export async function stageOrderFactsJsonl(
  source: JsonlByteSource,
  options?: StageJsonlOptions,
): Promise<StageResult> {
  const maxLineBytes = options?.maxLineBytes ?? ORDER_FACTS_JSONL_MAX_LINE_BYTES;
  const maxLiveBytes = options?.maxLiveBytes ?? ORDER_FACTS_JSONL_MAX_LIVE_BYTES;
  const maxScratchBytes =
    options?.maxScratchBytes ?? ORDER_FACTS_JSONL_MAX_SCRATCH_BYTES;
  let dir: string | null = null;
  let ownership: ScratchOwnershipHandle | null = null;
  let keepScratch = false;
  const streams: ReturnType<typeof createWriteStream>[] = [];
  let streamsEnded = false;
  const endStreams = async (): Promise<void> => {
    if (streamsEnded) return;
    streamsEnded = true;
    await Promise.all(
      streams.map(
        (stream) =>
          new Promise<void>((resolve) => {
            if (stream.destroyed) {
              resolve();
              return;
            }
            stream.end(() => resolve());
            stream.once("error", () => resolve());
          }),
      ),
    );
  };
  try {
    ownership = await createOwnedScratchDir({
      shopId: options?.shopId,
      syncRunId: options?.syncRunId,
      scratchRoot: options?.scratchRoot,
      maxScratchBytes,
      maxScratchAttempts: options?.maxScratchAttempts,
      reservedBytes: options?.reservedBytes,
    });
    dir = ownership.dir;
    const reservedBytes = ownership.reservedBytes;
    const jsonlPath = path.join(dir, "source.jsonl");
    const indexPath = path.join(dir, "index.tsv");
    const idsPath = path.join(dir, "ids.tsv");
    const groupedPath = path.join(dir, "grouped.tsv");
    const emitPath = path.join(dir, "emit.tsv");
    const jsonlOut = createWriteStream(jsonlPath, { mode: 0o600 });
    const indexOut = createWriteStream(indexPath, { mode: 0o600 });
    const idsOut = createWriteStream(idsPath, { mode: 0o600 });
    const groupedOut = createWriteStream(groupedPath, { mode: 0o600 });
    streams.push(jsonlOut, indexOut, idsOut, groupedOut);
    let writeError: Error | null = null;
    for (const stream of streams) {
      stream.on("error", (error: Error) => {
        writeError = error;
      });
    }
    const sourceHash = createHash("sha256");
    let scratchBytes = ORDER_FACTS_SCRATCH_METADATA_ALLOWANCE_BYTES;
    const account = (n: number): StageFail | null => {
      scratchBytes += n;
      if (scratchBytes > reservedBytes) {
        return fail(
          "SCRATCH_RESOURCE",
          `${ORDER_FACTS_SCRATCH_RESOURCE_REASON}: scratch JSONL bytes exceeded ${maxScratchBytes}`,
        );
      }
      return null;
    };
    const assertTreeWithinReservation = async (): Promise<StageFail | null> => {
      if (!dir) return null;
      const tree = await measureDScratchTreeBytes(dir);
      if (tree > reservedBytes) {
        return fail(
          "SCRATCH_RESOURCE",
          `${ORDER_FACTS_SCRATCH_RESOURCE_REASON}: scratch tree bytes exceeded ${maxScratchBytes}`,
        );
      }
      return null;
    };
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let leftover = "";
    let objectCount = 0;
    let rootCount = 0;
    let lastPhysicalOrdinal = 0;
    let fileOffset = 0;

    const ingestLine = async (line: string): Promise<StageFail | null> => {
      if (line.trim() === "") return null;
      lastPhysicalOrdinal += 1;
      const encoded = Buffer.from(line, "utf8");
      if (encoded.length > maxLineBytes) {
        return fail("TRUNCATED", "JSONL line exceeded max line bytes", {
          objectCount,
          rootCount,
          lastPhysicalOrdinal,
        });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return fail("TRUNCATED", "JSONL line is not complete JSON", {
          objectCount,
          rootCount,
          lastPhysicalOrdinal,
        });
      }
      if (!isRecord(parsed)) {
        return fail("MALFORMED", "JSONL line is not an object", {
          objectCount,
          rootCount,
          lastPhysicalOrdinal,
        });
      }
      const id = typeof parsed.id === "string" ? parsed.id : null;
      if (!id) {
        return fail("MALFORMED", "JSONL object missing string id", {
          objectCount,
          rootCount,
          lastPhysicalOrdinal,
        });
      }
      const parentId =
        typeof parsed.__parentId === "string" ? parsed.__parentId : "";
      const kind: JsonlIndexKind = parentId ? "C" : "R";
      if (kind === "R") {
        if (!id.startsWith(ORDER_GID_PREFIX) || id === ORDER_GID_PREFIX) {
          return fail("MALFORMED", `JSONL root is not an Order GID: ${id}`, {
            objectCount,
            rootCount,
            lastPhysicalOrdinal,
          });
        }
        rootCount += 1;
      }
      objectCount += 1;
      const record = `${line}\n`;
      const bound = account(utf8Bytes(record) + 160);
      if (bound) return bound;
      sourceHash.update(record);
      await writeStreamChunk(jsonlOut, record);
      if (writeError) throw writeError;
      const indexRow = `${lastPhysicalOrdinal}\t${fileOffset}\t${encoded.length}\t${kind}\t${tsvEscape(id)}\t${tsvEscape(parentId)}\n`;
      await writeStreamChunk(indexOut, indexRow);
      await writeStreamChunk(idsOut, `${tsvEscape(id)}\n`);
      const groupKey = parentId || id;
      await writeStreamChunk(
        groupedOut,
        `${tsvEscape(groupKey)}\t${kind}\t${lastPhysicalOrdinal}\t${fileOffset}\t${encoded.length}\t${tsvEscape(id)}\n`,
      );
      if (writeError) throw writeError;
      fileOffset += Buffer.byteLength(record, "utf8");
      return null;
    };

    try {
      for await (const chunk of await chunksOf(source)) {
        leftover +=
          typeof chunk === "string"
            ? chunk
            : decoder.decode(chunk, { stream: true });
        let newline = leftover.indexOf("\n");
        while (newline >= 0) {
          const rawLine = leftover.slice(0, newline);
          leftover = leftover.slice(newline + 1);
          newline = leftover.indexOf("\n");
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          const result = await ingestLine(line);
          if (result) {
            await endStreams();
            return result;
          }
        }
        if (utf8Bytes(leftover) > maxLineBytes) {
          await endStreams();
          return fail("TRUNCATED", "JSONL leftover exceeded max line bytes", {
            objectCount,
            rootCount,
            lastPhysicalOrdinal,
          });
        }
      }
      leftover += decoder.decode();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (isEnospc(error)) {
        await endStreams();
        return fail(
          "SCRATCH_RESOURCE",
          `${ORDER_FACTS_SCRATCH_RESOURCE_REASON}: scratch disk full`,
          {
            objectCount,
            rootCount,
            lastPhysicalOrdinal,
          },
        );
      }
      if (/invalid|malformed|unexpected|utf/i.test(message)) {
        await endStreams();
        return fail("MALFORMED", `JSONL UTF-8 decode failed: ${message}`, {
          objectCount,
          rootCount,
          lastPhysicalOrdinal,
        });
      }
      if (error instanceof OrderFactsJsonlError) {
        await endStreams();
        return fail(
          error.code === "scratch_resource_exhausted"
            ? "SCRATCH_RESOURCE"
            : "OPEN_PARENT_BOUND",
          error.code === "scratch_resource_exhausted"
            ? `${ORDER_FACTS_SCRATCH_RESOURCE_REASON}: ${error.message}`
            : error.message,
          {
            objectCount,
            rootCount,
            lastPhysicalOrdinal,
          },
        );
      }
      throw error;
    }

    if (leftover.trim() !== "") {
      await endStreams();
      return fail("TRUNCATED", "JSONL stream ended with a partial line", {
        objectCount,
        rootCount,
        lastPhysicalOrdinal,
      });
    }

    await endStreams();
    const spoolBound = await assertTreeWithinReservation();
    if (spoolBound) return spoolBound;

    const objectToken = validateUnsignedCountToken(options?.expectedObjectCount);
    const rootToken = validateUnsignedCountToken(options?.expectedRootObjectCount);
    if (!objectToken.ok || !rootToken.ok) {
      return fail(
        "TRUNCATED",
        "Bulk objectCount/rootObjectCount must both match ^[0-9]+$",
        { objectCount, rootCount, lastPhysicalOrdinal },
      );
    }
    const objectComparison = compareUnsignedCountToken(
      objectToken.token,
      BigInt(objectCount),
    );
    if (!objectComparison.ok) {
      return fail(
        "TRUNCATED",
        `Streamed ${objectComparison.observed} objects; BulkOperation reported ${objectComparison.expected}`,
        { objectCount, rootCount, lastPhysicalOrdinal },
      );
    }
    const rootComparison = compareUnsignedCountToken(
      rootToken.token,
      BigInt(rootCount),
    );
    if (!rootComparison.ok) {
      return fail(
        "TRUNCATED",
        `Streamed ${rootComparison.observed} roots; BulkOperation reported ${rootComparison.expected}`,
        { objectCount, rootCount, lastPhysicalOrdinal },
      );
    }

    await externalSortLines(idsPath, ORDER_FACTS_JSONL_ID_SORT_CHUNK);
    const afterIds = await assertTreeWithinReservation();
    if (afterIds) return afterIds;
    const duplicateId = await assertUniqueSortedFile(idsPath);
    if (duplicateId) {
      return fail("DUPLICATE", `duplicate JSONL id ${duplicateId}`, {
        objectCount,
        rootCount,
        lastPhysicalOrdinal,
      });
    }
    await externalSortLines(groupedPath, ORDER_FACTS_JSONL_ID_SORT_CHUNK);
    const afterGrouped = await assertTreeWithinReservation();
    if (afterGrouped) return afterGrouped;
    const groupedFail = await validateGroupedAndWriteEmit({
      groupedPath,
      emitPath,
      maxLiveBytes,
      objectCount,
      rootCount,
      lastPhysicalOrdinal,
    });
    if (groupedFail) return groupedFail;
    await externalSortLines(emitPath, ORDER_FACTS_JSONL_ID_SORT_CHUNK);
    const afterEmit = await assertTreeWithinReservation();
    if (afterEmit) return afterEmit;

    const epoch = options?.epoch;
    const manifest: ValidatedSourceManifest = {
      version: ORDER_FACTS_SOURCE_MANIFEST_VERSION,
      shopId: epoch?.shopId ?? options?.shopId ?? "local",
      syncRunId: epoch?.syncRunId ?? options?.syncRunId ?? path.basename(dir),
      bulkOperationGid: epoch?.bulkOperationGid ?? null,
      queryFingerprint: epoch?.queryFingerprint ?? null,
      apiVersion: epoch?.apiVersion ?? ORDER_FACTS_D_API_VERSION,
      fenceGeneration: epoch?.fenceGeneration ?? null,
      objectCount,
      rootCount,
      lastPhysicalOrdinal,
      digests: {
        sourceJsonl: sourceHash.digest("hex"),
        indexTsv: await hashFileSha256(indexPath),
        idsTsv: await hashFileSha256(idsPath),
        groupedTsv: await hashFileSha256(groupedPath),
        emitTsv: await hashFileSha256(emitPath),
      },
    };
    const observedSource = await hashFileSha256(jsonlPath);
    if (observedSource !== manifest.digests.sourceJsonl) {
      return fail("MALFORMED", "scratch source.jsonl digest mismatch", {
        objectCount,
        rootCount,
        lastPhysicalOrdinal,
      });
    }
    const manifestPath = await writeValidatedSourceManifest(dir, manifest);
    await verifyValidatedSourceManifest({
      dir,
      jsonlPath,
      indexPath,
      idsPath,
      groupedPath,
      emitPath,
      manifestPath,
      epoch,
    });

    keepScratch = true;
    if (!dir || !ownership) {
      throw new OrderFactsJsonlError(
        "scratch_unowned",
        "validated source is missing an ownership handle",
      );
    }
    return {
      status: "COMPLETE",
      dir,
      jsonlPath,
      indexPath,
      idsPath,
      groupedPath,
      emitPath,
      manifestPath,
      objectCount,
      rootCount,
      lastPhysicalOrdinal,
      owned: true,
      ownership,
      manifest,
    };
  } catch (error) {
    if (isEnospc(error)) {
      return fail(
        "SCRATCH_RESOURCE",
        `${ORDER_FACTS_SCRATCH_RESOURCE_REASON}: scratch disk full`,
      );
    }
    if (
      error instanceof OrderFactsJsonlError &&
      error.code === "scratch_resource_exhausted"
    ) {
      return {
        ...fail(
          "SCRATCH_RESOURCE",
          `${ORDER_FACTS_SCRATCH_RESOURCE_REASON}: ${error.message}`,
        ),
        ...(error instanceof OrderFactsScratchBusyError
          ? { waitsForScratch: true as const }
          : {}),
      };
    }
    if (
      error instanceof OrderFactsJsonlError &&
      (error.code === "scratch_unowned" ||
        error.code === "scratch_symlink_refused")
    ) {
      return fail("OPEN_PARENT_BOUND", error.message);
    }
    throw error;
  } finally {
    await endStreams().catch(() => undefined);
    if (ownership && !keepScratch) {
      await disposeOwnedScratch(ownership, options?.scratchRoot).catch(
        () => undefined,
      );
    }
  }
}

export async function readJsonlObjectAt(
  jsonlPath: string,
  offset: number,
  length: number,
): Promise<JsonlObject> {
  const handle = await open(jsonlPath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    if (bytesRead !== length) {
      throw new OrderFactsJsonlError(
        "jsonl_short_read",
        `expected ${length} bytes at ${offset}, read ${bytesRead}`,
      );
    }
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    if (!isRecord(parsed)) {
      throw new OrderFactsJsonlError(
        "jsonl_materialize_malformed",
        "materialized JSONL row is not an object",
      );
    }
    return parsed;
  } finally {
    await handle.close();
  }
}

export async function readGroupedSlice(
  groupedPath: string,
  offset: number,
  length: number,
): Promise<JsonlIndexRow[]> {
  if (length === 0) return [];
  const handle = await open(groupedPath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, offset);
    if (bytesRead !== length) {
      throw new OrderFactsJsonlError(
        "jsonl_short_read",
        `expected ${length} grouped bytes at ${offset}, read ${bytesRead}`,
      );
    }
    const text = buf.toString("utf8");
    const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
    return lines.filter((line) => line !== "").map(parseGroupedLine);
  } finally {
    await handle.close();
  }
}

export async function* iterateEmitOrder(
  emitPath: string,
): AsyncGenerator<EmitSlice> {
  for await (const row of iterateFileLines(emitPath)) {
    const cols = row.line.split("\t");
    yield {
      minOrdinal: Number.parseInt(cols[0] ?? "", 10),
      offset: Number.parseInt(cols[1] ?? "", 10),
      length: Number.parseInt(cols[2] ?? "", 10),
    };
  }
}

export async function* iterateGroupedIndex(
  groupedPath: string,
): AsyncGenerator<{ groupKey: string; rows: JsonlIndexRow[] }> {
  let currentKey: string | null = null;
  let rows: JsonlIndexRow[] = [];
  for await (const leftover of iterateFileLines(groupedPath)) {
    const parsed = parseGroupedLine(leftover.line);
    const groupKey = parsed.parentId || parsed.id;
    if (currentKey != null && groupKey !== currentKey) {
      yield { groupKey: currentKey, rows };
      rows = [];
    }
    currentKey = groupKey;
    rows.push(parsed);
  }
  if (currentKey != null && rows.length > 0) {
    yield { groupKey: currentKey, rows };
  }
}
