import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { FileEntry, FileEntryMetadataValue, StorageCommit } from './types';

export const OBJECT_TYPE_BLOB = 1;
export const OBJECT_TYPE_SNAPSHOT = 2;
export const OBJECT_TYPE_COMMIT = 3;

export const MAX_BLOB_SIZE = 104_857_600; // 100 MiB
export const MAX_SNAPSHOT_SIZE = 10_000;
export const BINARY_FILE_LIMIT = 1_048_576; // 1 MiB

export const META_TAG_FALSE = 0;
export const META_TAG_TRUE = 1;
export const META_TAG_STRING = 2;
export const META_TAG_LONG = 3;

export interface ReadCursor {
  offset: number;
}

/**
 * Encodes a 32-bit integer using JetBrains FrameworkStorageUtils recursive 6-bit varint.
 * NOT LEB128 and NOT DataInputOutputUtilRt (6+7 bit).
 */
export function writeVarInt(out: number[], value: number): void {
  let v = value | 0;
  while (v < 0 || v >= 192) {
    out.push(192 + (v & 63));
    v = v >>> 6;
  }
  out.push(v);
}

/**
 * Decodes a 32-bit integer written by FrameworkStorageUtils.writeINT.
 */
export function readVarInt(buf: Uint8Array, state: ReadCursor): number {
  const b = buf[state.offset++];
  if (b === undefined) {
    throw new Error('Unexpected EOF reading varInt');
  }
  return b < 192 ? b : (b - 192) + (readVarInt(buf, state) << 6);
}

/**
 * Encodes a 64-bit integer using JetBrains FrameworkStorageUtils recursive 6-bit varlong.
 */
export function writeVarLong(out: number[], value: bigint): void {
  let v = BigInt.asIntN(64, value);
  while (v < 0n || v >= 192n) {
    out.push(192 + Number(v & 63n));
    v = BigInt.asUintN(64, v) >> 6n;
  }
  out.push(Number(v));
}

/**
 * Decodes a 64-bit integer written by FrameworkStorageUtils.writeLONG.
 */
export function readVarLong(buf: Uint8Array, state: ReadCursor): bigint {
  const b = buf[state.offset++];
  if (b === undefined) {
    throw new Error('Unexpected EOF reading varLong');
  }
  return b < 192 ? BigInt(b) : BigInt(b - 192) + (readVarLong(buf, state) << 6n);
}

/**
 * Java DataOutput.writeUTF: 2-byte big-endian byte length + Modified UTF-8 (CESU-8).
 */
export function writeModifiedUTF(out: number[], str: string): void {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 0x0001 && c <= 0x007f) {
      bytes.push(c);
    } else if (c > 0x07ff) {
      bytes.push(0xe0 | ((c >> 12) & 0x0f));
      bytes.push(0x80 | ((c >> 6) & 0x3f));
      bytes.push(0x80 | (c & 0x3f));
    } else {
      // c === 0x0000 or 0x0080..0x07FF
      bytes.push(0xc0 | ((c >> 6) & 0x1f));
      bytes.push(0x80 | (c & 0x3f));
    }
  }
  if (bytes.length > 0xffff) {
    throw new RangeError(`Modified UTF-8 string exceeds 65535 bytes: ${bytes.length}`);
  }
  out.push((bytes.length >>> 8) & 0xff, bytes.length & 0xff);
  for (let i = 0; i < bytes.length; i++) {
    out.push(bytes[i]);
  }
}

/**
 * Java DataInput.readUTF: 2-byte big-endian byte length + Modified UTF-8 (CESU-8).
 */
export function readModifiedUTF(buf: Uint8Array, state: ReadCursor): string {
  if (state.offset + 2 > buf.length) {
    throw new Error('Unexpected EOF reading UTF length');
  }
  const byteLen = (buf[state.offset] << 8) | buf[state.offset + 1];
  state.offset += 2;
  const end = state.offset + byteLen;
  if (end > buf.length) {
    throw new Error(`Unexpected EOF reading UTF payload (need ${byteLen} bytes)`);
  }

  const units: number[] = [];
  while (state.offset < end) {
    const b1 = buf[state.offset++];
    if ((b1 & 0x80) === 0) {
      units.push(b1);
    } else if ((b1 & 0xe0) === 0xc0) {
      if (state.offset >= end) throw new Error('Truncated 2-byte Modified UTF-8 sequence');
      const b2 = buf[state.offset++];
      units.push(((b1 & 0x1f) << 6) | (b2 & 0x3f));
    } else if ((b1 & 0xf0) === 0xe0) {
      if (state.offset + 1 >= end) throw new Error('Truncated 3-byte Modified UTF-8 sequence');
      const b2 = buf[state.offset++];
      const b3 = buf[state.offset++];
      units.push(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
    } else {
      throw new Error(`Invalid Modified UTF-8 lead byte: 0x${b1.toString(16)}`);
    }
  }

  let result = '';
  for (let i = 0; i < units.length; i += 8192) {
    result += String.fromCharCode(...units.slice(i, i + 8192));
  }
  return result;
}

/**
 * RFC 1950 zlib compression at level 6 (matching Java DeflaterOutputStream default).
 */
export function compressObject(rawBytes: Uint8Array): Buffer {
  return zlib.deflateSync(rawBytes, { level: 6 });
}

/**
 * RFC 1950 zlib decompression with raw uncompressed fallback (matching IntelliJ FileBasedFrameworkStorage).
 */
export function decompressObject(fileBytes: Uint8Array): Buffer {
  try {
    return zlib.inflateSync(fileBytes);
  } catch {
    return Buffer.from(fileBytes);
  }
}

/**
 * Computes SHA-256 hex digest over raw uncompressed object bytes (Snapshots and Commits).
 */
export function computeRawHash(rawBytes: Uint8Array): string {
  return createHash('sha256').update(rawBytes).digest('hex');
}

/**
 * Computes Blob preferredHash:
 * SHA-256(UTF8(content + sortedMetaEntries.map(k=v).join(", ")))
 * with NO separator between content and metadata string.
 */
export function computeBlobHash(
  content: string,
  metadata: Record<string, FileEntryMetadataValue>,
): string {
  const metaStr = Object.entries(metadata)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${String(v)}`)
    .join(', ');
  return createHash('sha256')
    .update(Buffer.from(content + metaStr, 'utf8'))
    .digest('hex');
}

export function encodeBlob(entry: FileEntry): { hash: string; rawBytes: Buffer } {
  const hash = computeBlobHash(entry.content, entry.metadata);
  const contentBytes = Buffer.from(entry.content, 'utf8');
  if (contentBytes.length > MAX_BLOB_SIZE) {
    throw new RangeError(`Blob content exceeds MAX_BLOB_SIZE (${MAX_BLOB_SIZE} bytes): ${contentBytes.length}`);
  }

  const header: number[] = [OBJECT_TYPE_BLOB];
  writeModifiedUTF(header, hash);
  writeVarInt(header, contentBytes.length);

  const metaOut: number[] = [];
  const metaEntries = Object.entries(entry.metadata);
  writeVarInt(metaOut, metaEntries.length);

  for (const [key, value] of metaEntries) {
    writeModifiedUTF(metaOut, key);
    if (typeof value === 'boolean') {
      metaOut.push(value ? META_TAG_TRUE : META_TAG_FALSE);
    } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
      // Tag 3 MUST ONLY be emitted for safe Long-parseable integers due to IntelliJ's
      // `readUTF().toLongOrNull() ?: readUTF()` double-read quirk!
      metaOut.push(META_TAG_LONG);
      writeModifiedUTF(metaOut, String(value));
    } else {
      metaOut.push(META_TAG_STRING);
      writeModifiedUTF(metaOut, String(value));
    }
  }

  const rawBytes = Buffer.concat([Buffer.from(header), contentBytes, Buffer.from(metaOut)]);
  return { hash, rawBytes };
}

export function decodeBlob(rawBytes: Uint8Array): { storedHash: string; entry: FileEntry } {
  if (rawBytes.length < 1 || rawBytes[0] !== OBJECT_TYPE_BLOB) {
    throw new Error(`Expected blob object type (${OBJECT_TYPE_BLOB}), got ${rawBytes[0]}`);
  }
  const state: ReadCursor = { offset: 1 };
  const storedHash = readModifiedUTF(rawBytes, state);
  const contentLen = readVarInt(rawBytes, state);
  if (contentLen < 0 || contentLen > MAX_BLOB_SIZE) {
    throw new RangeError(`Invalid blob content length: ${contentLen}`);
  }
  if (state.offset + contentLen > rawBytes.length) {
    throw new Error(`Unexpected EOF reading blob content (need ${contentLen} bytes)`);
  }
  const content = Buffer.from(
    rawBytes.buffer,
    rawBytes.byteOffset + state.offset,
    contentLen,
  ).toString('utf8');
  state.offset += contentLen;

  const metadata: Record<string, FileEntryMetadataValue> = {};
  if (state.offset < rawBytes.length) {
    const metaCount = readVarInt(rawBytes, state);
    for (let i = 0; i < metaCount; i++) {
      const key = readModifiedUTF(rawBytes, state);
      const tag = rawBytes[state.offset++];
      if (tag === undefined) {
        throw new Error(`Unexpected EOF reading metadata tag for key "${key}"`);
      }
      if (tag === META_TAG_FALSE) {
        metadata[key] = false;
      } else if (tag === META_TAG_TRUE) {
        metadata[key] = true;
      } else if (tag === META_TAG_STRING) {
        metadata[key] = readModifiedUTF(rawBytes, state);
      } else if (tag === META_TAG_LONG) {
        const rawNum = readModifiedUTF(rawBytes, state);
        if (/^-?\d+$/.test(rawNum)) {
          const parsed = Number(rawNum);
          metadata[key] = Number.isSafeInteger(parsed) ? parsed : rawNum;
        } else {
          metadata[key] = rawNum;
        }
      } else {
        throw new Error(`Unknown metadata tag ${tag} for key "${key}"`);
      }
    }
  }

  return { storedHash, entry: { content, metadata } };
}

export function encodeSnapshot(entries: Map<string, string>): { hash: string; rawBytes: Buffer } {
  if (entries.size > MAX_SNAPSHOT_SIZE) {
    throw new RangeError(`Snapshot entry count exceeds MAX_SNAPSHOT_SIZE (${MAX_SNAPSHOT_SIZE}): ${entries.size}`);
  }
  const out: number[] = [OBJECT_TYPE_SNAPSHOT];
  writeVarInt(out, entries.size);
  for (const [relPath, blobHash] of entries) {
    writeModifiedUTF(out, relPath);
    writeModifiedUTF(out, blobHash);
  }
  const rawBytes = Buffer.from(out);
  return { hash: computeRawHash(rawBytes), rawBytes };
}

export function decodeSnapshot(rawBytes: Uint8Array): Map<string, string> {
  if (rawBytes.length < 1 || rawBytes[0] !== OBJECT_TYPE_SNAPSHOT) {
    throw new Error(`Expected snapshot object type (${OBJECT_TYPE_SNAPSHOT}), got ${rawBytes[0]}`);
  }
  const state: ReadCursor = { offset: 1 };
  const entryCount = readVarInt(rawBytes, state);
  if (entryCount < 0 || entryCount > MAX_SNAPSHOT_SIZE) {
    throw new RangeError(`Invalid snapshot entry count: ${entryCount}`);
  }
  const result = new Map<string, string>();
  for (let i = 0; i < entryCount; i++) {
    const relPath = readModifiedUTF(rawBytes, state);
    const blobHash = readModifiedUTF(rawBytes, state);
    result.set(relPath, blobHash);
  }
  return result;
}

export interface CommitPayloadInput {
  snapshotHash: string;
  parentHashes: string[];
  timestampMs: number | bigint;
  message: string;
}

export function encodeCommit(commit: CommitPayloadInput): { hash: string; rawBytes: Buffer } {
  const out: number[] = [OBJECT_TYPE_COMMIT];
  writeModifiedUTF(out, commit.snapshotHash);
  writeVarInt(out, commit.parentHashes.length);
  for (const parent of commit.parentHashes) {
    writeModifiedUTF(out, parent);
  }
  const tsBigInt = typeof commit.timestampMs === 'bigint'
    ? commit.timestampMs
    : BigInt(Math.trunc(commit.timestampMs));
  writeVarLong(out, tsBigInt);
  writeModifiedUTF(out, commit.message);

  const rawBytes = Buffer.from(out);
  return { hash: computeRawHash(rawBytes), rawBytes };
}

export function decodeCommit(rawBytes: Uint8Array, hash?: string): StorageCommit {
  if (rawBytes.length < 1 || rawBytes[0] !== OBJECT_TYPE_COMMIT) {
    throw new Error(`Expected commit object type (${OBJECT_TYPE_COMMIT}), got ${rawBytes[0]}`);
  }
  const state: ReadCursor = { offset: 1 };
  const snapshotHash = readModifiedUTF(rawBytes, state);
  const parentCount = readVarInt(rawBytes, state);
  if (parentCount < 0 || parentCount > 1000) {
    throw new RangeError(`Invalid commit parent count: ${parentCount}`);
  }
  const parentHashes: string[] = [];
  for (let i = 0; i < parentCount; i++) {
    parentHashes.push(readModifiedUTF(rawBytes, state));
  }
  const timestampBig = readVarLong(rawBytes, state);
  let message = '';
  if (state.offset < rawBytes.length) {
    try {
      message = readModifiedUTF(rawBytes, state);
    } catch {
      // EOF-safe fallback matching IntelliJ FileBasedFrameworkStorage
      message = '';
    }
  }
  return {
    hash: hash ?? computeRawHash(rawBytes),
    snapshotHash,
    parentHashes,
    timestampMs: Number(timestampBig),
    message,
  };
}

// --- File classification & sparse FileEntry metadata helpers ---

export function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}

const DEFAULT_TEST_DIRS = ['test', 'tests', 'hstest', 'test/stageTest'];

/**
 * Exact implementation of IntelliJ FileEntry.Companion.isTestFilePath.
 */
export function isTestFilePath(relPath: string, testDirs: string[] = DEFAULT_TEST_DIRS): boolean {
  const normalized = normalizeRelPath(relPath);
  const fileName = path.posix.basename(normalized);

  for (const dir of testDirs) {
    const cleanDir = normalizeRelPath(dir).replace(/\/+$/, '');
    if (cleanDir && (normalized === cleanDir || normalized.startsWith(`${cleanDir}/`))) {
      return true;
    }
  }
  if (fileName === 'tests.py') return true;
  if (fileName.startsWith('test_')) return true;
  if (fileName.endsWith('_test.py')) return true;
  if (
    fileName.endsWith('Test.java') ||
    fileName.endsWith('Test.kt') ||
    fileName.endsWith('Tests.java') ||
    fileName.endsWith('Tests.kt')
  ) {
    return true;
  }
  if (fileName === '__init__.py' && (normalized.includes('/test') || normalized.startsWith('test'))) {
    return true;
  }
  return false;
}

const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico', 'svg', 'webp', 'tiff', 'tif',
  'zip', 'jar', 'tar', 'gz', 'bz2', '7z', 'rar',
  'exe', 'dll', 'so', 'dylib', 'class',
  'mp3', 'mp4', 'avi', 'mov', 'wav', 'ogg', 'flac',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
  'bin', 'dat', 'db', 'sqlite',
  'ttf', 'otf', 'ttc', 'woff', 'woff2',
]);

/**
 * Exact implementation of shouldEncodeFileContentByPath from SPEC_FORMAT_AND_STORAGE Section 1.3.
 */
export function shouldEncodeBinaryByPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  const base = path.posix.basename(normalized);
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx > 0) {
    const ext = base.slice(dotIdx + 1).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      return true;
    }
  }
  // Git loose object filenames (38 or 40 lowercase alphanumeric chars)
  if ((base.length === 38 || base.length === 40) && /^[a-z0-9]+$/.test(base)) {
    return true;
  }
  return false;
}

const EXCLUDED_SEGMENTS = new Set([
  'build',
  '.gradle',
  '.idea',
  '.git',
  '__pycache__',
  'node_modules',
  'target',
  'out',
  '.venv',
  'venv',
  '.pytest_cache',
  '.mypy_cache',
]);

const EXCLUDED_FILENAMES = new Set([
  '.DS_Store',
  'Thumbs.db',
]);

export function isExcludedWorkspacePath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath);
  if (!normalized) return true;
  const parts = normalized.split('/');
  const base = parts[parts.length - 1];
  if (EXCLUDED_FILENAMES.has(base)) return true;
  if (base.endsWith('.class') || base.endsWith('.pyc') || base.endsWith('.pyo')) return true;
  for (let i = 0; i < parts.length; i++) {
    if (EXCLUDED_SEGMENTS.has(parts[i])) return true;
  }
  return false;
}

export interface CreateFileEntryOptions {
  visible?: boolean;
  editable?: boolean;
  propagatable?: boolean;
  highlightLevel?: string;
  learnerModified?: boolean;
  extra?: Record<string, FileEntryMetadataValue>;
}

/**
 * Creates a compact FileEntry matching IntelliJ's FileEntry.create() sparse metadata rules:
 * omits keys equal to their defaults (visible=true, editable=true, propagatable=true,
 * highlightLevel="ALL_PROBLEMS").
 */
export function createFileEntry(content: string, opts: CreateFileEntryOptions = {}): FileEntry {
  const metadata: Record<string, FileEntryMetadataValue> = {};
  if (opts.visible === false) metadata.visible = false;
  if (opts.editable === false) metadata.editable = false;
  if (opts.propagatable === false) metadata.propagatable = false;
  if (opts.highlightLevel && opts.highlightLevel !== 'ALL_PROBLEMS') {
    metadata.highlightLevel = opts.highlightLevel;
  }
  if (opts.learnerModified === true) {
    metadata.learnerModified = true;
  }
  if (opts.extra) {
    for (const [k, v] of Object.entries(opts.extra)) {
      metadata[k] = v;
    }
  }
  return { content, metadata };
}

export function isEntryVisible(entry: FileEntry): boolean {
  return entry.metadata.visible !== false;
}

export function isEntryEditable(entry: FileEntry): boolean {
  return entry.metadata.editable !== false;
}

export function isEntryPropagatable(entry: FileEntry): boolean {
  return entry.metadata.propagatable !== false && isEntryVisible(entry) && isEntryEditable(entry);
}

export function hasLearnerModification(entry: FileEntry): boolean {
  return entry.metadata.learnerModified === true;
}
