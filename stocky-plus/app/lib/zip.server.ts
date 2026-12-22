/**
 * Reads named files out of a ZIP archive held in memory, for uploads such as
 * a Stocky data export. Only what such exports use is supported: stored or
 * deflated entries, no encryption, and ZIP64 size fields on entries (Stocky
 * writes them even for small files) but not a ZIP64 end record. Sizes are
 * checked against the caller's limits before and while inflating, so a
 * crafted archive cannot make the server hold more than those limits.
 */
import { inflateRawSync } from "node:zlib";

export class ZipReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ZipReadError";
  }
}

export type ZipLimits = {
  /** Most entries the archive may list. */
  maxEntries: number;
  /** Largest unpacked size of one wanted entry, in bytes. */
  maxEntryBytes: number;
};

const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const LOCAL_FILE_HEADER = 0x04034b50;
const END_RECORD_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;
const STORED = 0;
const DEFLATED = 8;
const ENCRYPTED_FLAG = 0x1;
const ZIP64_EXTRA = 0x0001;
const ZIP64_MARKER = 0xffffffff;

/**
 * The entry's sizes and offset, taking each one marked 0xFFFFFFFF from the
 * ZIP64 extra field, where they follow in this order.
 */
function zip64Values(
  data: Buffer,
  extraStart: number,
  extraEnd: number,
  values: number[],
): number[] {
  let at = extraStart;
  while (at + 4 <= extraEnd) {
    const id = data.readUInt16LE(at);
    const size = data.readUInt16LE(at + 2);
    if (id === ZIP64_EXTRA) {
      let field = at + 4;
      return values.map((value) => {
        if (value !== ZIP64_MARKER) return value;
        if (field + 8 > at + 4 + size) fail();
        const wide = data.readBigUInt64LE(field);
        field += 8;
        if (wide > BigInt(Number.MAX_SAFE_INTEGER)) fail();
        return Number(wide);
      });
    }
    at += 4 + size;
  }
  if (values.includes(ZIP64_MARKER)) fail();
  return values;
}

function fail(): never {
  throw new ZipReadError("The file is not a ZIP archive this app can read.");
}

function findEndRecord(data: Buffer): number {
  const earliest = Math.max(0, data.length - END_RECORD_SIZE - MAX_COMMENT_SIZE);
  for (let offset = data.length - END_RECORD_SIZE; offset >= earliest; offset--) {
    if (data.readUInt32LE(offset) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  return fail();
}

/**
 * The unpacked contents of the wanted entries that the archive holds, by
 * name. Entries in folders are matched by their full path.
 */
export function readZipEntries(
  data: Buffer,
  wanted: ReadonlySet<string>,
  limits: ZipLimits,
): Map<string, Buffer> {
  if (data.length < END_RECORD_SIZE) fail();
  const end = findEndRecord(data);
  const entryCount = data.readUInt16LE(end + 10);
  const directorySize = data.readUInt32LE(end + 12);
  const directoryOffset = data.readUInt32LE(end + 16);
  if (entryCount > limits.maxEntries) {
    throw new ZipReadError("The archive has more files than an export has.");
  }
  if (directoryOffset + directorySize > end) fail();

  const found = new Map<string, Buffer>();
  let offset = directoryOffset;
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== CENTRAL_DIRECTORY_HEADER) fail();
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const nameLength = data.readUInt16LE(offset + 28);
    const extraLength = data.readUInt16LE(offset + 30);
    const commentLength = data.readUInt16LE(offset + 32);
    const name = data.toString("utf8", offset + 46, offset + 46 + nameLength);
    const extraStart = offset + 46 + nameLength;
    if (extraStart + extraLength > end) fail();
    const [size, compressedSize, localOffset] = zip64Values(data, extraStart, extraStart + extraLength, [
      data.readUInt32LE(offset + 24),
      data.readUInt32LE(offset + 20),
      data.readUInt32LE(offset + 42),
    ]) as [number, number, number];
    offset = extraStart + extraLength + commentLength;

    if (!wanted.has(name) || found.has(name)) continue;
    if (flags & ENCRYPTED_FLAG) {
      throw new ZipReadError("The archive is password protected.");
    }
    if (size > limits.maxEntryBytes) {
      throw new ZipReadError(`${name} is larger than this app accepts.`);
    }
    if (localOffset + 30 > data.length || data.readUInt32LE(localOffset) !== LOCAL_FILE_HEADER) {
      fail();
    }
    const start =
      localOffset + 30 + data.readUInt16LE(localOffset + 26) + data.readUInt16LE(localOffset + 28);
    if (start + compressedSize > data.length) fail();
    const packed = data.subarray(start, start + compressedSize);

    let contents: Buffer;
    if (method === STORED) {
      contents = Buffer.from(packed);
    } else if (method === DEFLATED) {
      try {
        contents = inflateRawSync(packed, { maxOutputLength: limits.maxEntryBytes });
      } catch {
        return fail();
      }
    } else {
      return fail();
    }
    if (contents.length !== size) fail();
    found.set(name, contents);
  }
  return found;
}
