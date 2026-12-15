import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  compressObject,
  decodeBlob,
  decodeCommit,
  decodeSnapshot,
  decompressObject,
  encodeBlob,
  encodeCommit,
  encodeSnapshot,
} from './codec';
import type { FileEntry, RefInfo, StorageCommit, StorageV3 } from './types';

export const STORAGE_V3_VERSION = 3;

async function atomicWriteFile(targetPath: string, data: string | Uint8Array, tmpPrefix: string): Promise<void> {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const suffix = randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `${tmpPrefix}_${process.pid}_${suffix}.tmp`);
  await fs.writeFile(tmpPath, data);
  try {
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    // Fallback for filesystems / Windows locks where rename over existing fails
    try {
      await fs.copyFile(tmpPath, targetPath);
    } finally {
      await fs.unlink(tmpPath).catch(() => undefined);
    }
    if (!fsSync.existsSync(targetPath)) {
      throw err;
    }
  }
}

export function getStorageRefName(options: {
  courseType?: string;
  stages?: Array<{ id: number }>;
  taskIndex: number;
  taskId: number;
}): string {
  if (
    options.courseType === 'hyperskill' &&
    options.stages &&
    options.taskIndex >= 1 &&
    options.taskIndex <= options.stages.length
  ) {
    const stage = options.stages[options.taskIndex - 1];
    if (stage && stage.id > 0) {
      return `stage_${stage.id}`;
    }
  }
  return `step_${options.taskId}`;
}

export class FileBasedStorageV3 implements StorageV3 {
  readonly baseDir: string;
  readonly versionFile: string;
  readonly headFile: string;
  readonly refsDir: string;
  readonly objectsDir: string;

  constructor(storageBaseDir: string) {
    this.baseDir = path.resolve(storageBaseDir);
    this.versionFile = path.join(this.baseDir, 'version');
    this.headFile = path.join(this.baseDir, 'HEAD');
    this.refsDir = path.join(this.baseDir, 'refs');
    this.objectsDir = path.join(this.baseDir, 'objects');
  }

  static forProject(projectRoot: string): FileBasedStorageV3 {
    return new FileBasedStorageV3(
      path.join(projectRoot, '.idea', 'frameworkLessonHistory', 'storage_v3'),
    );
  }

  async init(): Promise<void> {
    await fs.mkdir(this.refsDir, { recursive: true });
    await fs.mkdir(this.objectsDir, { recursive: true });
    if (!fsSync.existsSync(this.versionFile)) {
      await atomicWriteFile(this.versionFile, `${STORAGE_V3_VERSION}\n`, 'ver');
    }
  }

  async getVersion(): Promise<number | null> {
    try {
      const content = await fs.readFile(this.versionFile, 'utf8');
      const firstLine = content.split(/\r?\n/)[0]?.trim();
      if (!firstLine) return null;
      const parsed = Number.parseInt(firstLine, 10);
      return Number.isNaN(parsed) ? null : parsed;
    } catch {
      return null;
    }
  }

  async getHead(): Promise<string | null> {
    try {
      const content = await fs.readFile(this.headFile, 'utf8');
      const trimmed = content.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  async setHead(ref: string | null): Promise<void> {
    if (ref === null) {
      await fs.unlink(this.headFile).catch(() => undefined);
      return;
    }
    await this.init();
    await atomicWriteFile(this.headFile, `${ref}\n`, 'head');
  }

  private getRefPath(ref: string): string {
    return path.join(this.refsDir, ref);
  }

  private getObjectPath(hash: string): string {
    const prefix = hash.length >= 2 ? hash.slice(0, 2) : 'xx';
    return path.join(this.objectsDir, prefix, hash);
  }

  async hasRef(ref: string): Promise<boolean> {
    try {
      await fs.access(this.getRefPath(ref));
      return true;
    } catch {
      return false;
    }
  }

  async resolveRef(ref: string): Promise<string | null> {
    try {
      const content = await fs.readFile(this.getRefPath(ref), 'utf8');
      const trimmed = content.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    }
  }

  async updateRef(ref: string, commitHash: string): Promise<void> {
    await this.init();
    await atomicWriteFile(this.getRefPath(ref), `${commitHash}\n`, 'ref');
  }

  async getAllRefNames(): Promise<string[]> {
    try {
      const entries = await fs.readdir(this.refsDir, { withFileTypes: true });
      return entries
        .filter((e) => e.isFile() && !e.name.endsWith('.tmp'))
        .map((e) => e.name)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } catch {
      return [];
    }
  }

  async getAllRefs(): Promise<RefInfo[]> {
    const [refNames, head] = await Promise.all([this.getAllRefNames(), this.getHead()]);
    const infos: RefInfo[] = [];
    for (const ref of refNames) {
      const commitHash = await this.resolveRef(ref);
      if (!commitHash) continue;
      try {
        const commit = await this.getCommit(commitHash);
        infos.push({
          ref,
          commitHash,
          commit,
          isHead: ref === head,
        });
      } catch {
        // Skip broken refs gracefully
      }
    }
    return infos;
  }

  async readRawObject(hash: string): Promise<Buffer> {
    const objectPath = this.getObjectPath(hash);
    const fileBytes = await fs.readFile(objectPath);
    return decompressObject(fileBytes);
  }

  async listAllObjectHashes(): Promise<string[]> {
    const hashes: string[] = [];
    let prefixDirs: fsSync.Dirent[];
    try {
      prefixDirs = await fs.readdir(this.objectsDir, { withFileTypes: true });
    } catch {
      return hashes;
    }
    for (const dir of prefixDirs) {
      if (!dir.isDirectory()) continue;
      const entries = await fs.readdir(path.join(this.objectsDir, dir.name), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && !entry.name.endsWith('.tmp')) {
          hashes.push(entry.name);
        }
      }
    }
    return hashes.sort();
  }

  /**
   * Persists a raw uncompressed object with deduplication, atomic .tmp write,
   * and `_1`, `_2` hash collision suffixing matching IntelliJ FileBasedFrameworkStorage.
   */
  async writeObject(baseHash: string, rawBytes: Buffer): Promise<string> {
    await this.init();
    const compressed = compressObject(rawBytes);

    let candidate = baseHash;
    let counter = 0;
    while (true) {
      const objPath = this.getObjectPath(candidate);
      if (fsSync.existsSync(objPath)) {
        const existingRaw = decompressObject(await fs.readFile(objPath));
        if (existingRaw.equals(rawBytes)) {
          return candidate;
        }
        counter += 1;
        candidate = `${baseHash}_${counter}`;
      } else {
        await fs.mkdir(path.dirname(objPath), { recursive: true });
        await atomicWriteFile(objPath, compressed, 'obj');
        return candidate;
      }
    }
  }

  async saveBlob(entry: FileEntry): Promise<string> {
    const { hash, rawBytes } = encodeBlob(entry);
    return this.writeObject(hash, rawBytes);
  }

  async getBlob(hash: string): Promise<FileEntry> {
    const raw = await this.readRawObject(hash);
    return decodeBlob(raw).entry;
  }

  private async saveSnapshotEntriesWithMap(
    entries: Map<string, FileEntry>,
  ): Promise<{ snapshotHash: string; snapshotMap: Map<string, string> }> {
    const snapshotMap = new Map<string, string>();
    const sortedKeys = Array.from(entries.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const relPath of sortedKeys) {
      const entry = entries.get(relPath)!;
      const blobHash = await this.saveBlob(entry);
      snapshotMap.set(relPath, blobHash);
    }
    const { hash, rawBytes } = encodeSnapshot(snapshotMap);
    const snapshotHash = await this.writeObject(hash, rawBytes);
    return { snapshotHash, snapshotMap };
  }

  async saveSnapshotEntries(entries: Map<string, FileEntry>): Promise<string> {
    const { snapshotHash } = await this.saveSnapshotEntriesWithMap(entries);
    return snapshotHash;
  }

  async getSnapshotHashes(snapshotHash: string): Promise<Map<string, string>> {
    const raw = await this.readRawObject(snapshotHash);
    return decodeSnapshot(raw);
  }

  async getSnapshotByHash(snapshotHash: string): Promise<Map<string, FileEntry>> {
    const blobHashes = await this.getSnapshotHashes(snapshotHash);
    const result = new Map<string, FileEntry>();
    for (const [relPath, blobHash] of blobHashes) {
      const entry = await this.getBlob(blobHash);
      result.set(relPath, entry);
    }
    return result;
  }

  async getSnapshot(ref: string): Promise<Map<string, FileEntry> | null> {
    const commitHash = await this.resolveRef(ref);
    if (!commitHash) return null;
    const commit = await this.getCommit(commitHash);
    return this.getSnapshotByHash(commit.snapshotHash);
  }

  async getCommit(hash: string): Promise<StorageCommit> {
    const raw = await this.readRawObject(hash);
    return decodeCommit(raw, hash);
  }

  async saveCommitObject(
    snapshotHash: string,
    parentHashes: string[],
    message = '',
    timestampMs: number | bigint = Date.now(),
  ): Promise<string> {
    const { hash, rawBytes } = encodeCommit({
      snapshotHash,
      parentHashes,
      timestampMs,
      message,
    });
    return this.writeObject(hash, rawBytes);
  }

  async saveSnapshot(
    ref: string,
    entries: Map<string, FileEntry>,
    parentRef?: string | null,
    message = '',
  ): Promise<boolean> {
    await this.init();
    const { snapshotHash, snapshotMap } = await this.saveSnapshotEntriesWithMap(entries);
    const existingCommitHash = await this.resolveRef(ref);
    const parentCommitHash =
      existingCommitHash ?? (parentRef ? await this.resolveRef(parentRef) : null);

    // Deduplication check (Section 1.5) — also tolerates different map insertion order
    if (existingCommitHash !== null && parentCommitHash !== null) {
      const parentCommit = await this.getCommit(parentCommitHash);
      if (parentCommit.snapshotHash === snapshotHash) {
        return false;
      }
      try {
        const parentMap = await this.getSnapshotHashes(parentCommit.snapshotHash);
        if (parentMap.size === snapshotMap.size) {
          let identical = true;
          for (const [k, v] of snapshotMap) {
            if (parentMap.get(k) !== v) {
              identical = false;
              break;
            }
          }
          if (identical) {
            return false;
          }
        }
      } catch {
        // Proceed with writing commit if parent snapshot cannot be read
      }
    }

    const parents = parentCommitHash ? [parentCommitHash] : [];
    const commitHash = await this.saveCommitObject(snapshotHash, parents, message);
    await this.updateRef(ref, commitHash);
    return true;
  }

  async saveMergeSnapshot(
    ref: string,
    entries: Map<string, FileEntry>,
    parentRefs: string[],
    message = '',
  ): Promise<string> {
    await this.init();
    const snapshotHash = await this.saveSnapshotEntries(entries);
    const parentHashes: string[] = [];
    for (const pRef of parentRefs) {
      const resolved = await this.resolveRef(pRef);
      if (resolved) {
        parentHashes.push(resolved);
      }
    }
    // Never deduplicates merge commits
    const commitHash = await this.saveCommitObject(snapshotHash, parentHashes, message);
    await this.updateRef(ref, commitHash);
    return commitHash;
  }

  async isAncestor(
    potentialAncestorHash: string | null,
    descendantHash: string | null,
  ): Promise<boolean> {
    if (!potentialAncestorHash || !descendantHash) return false;
    if (potentialAncestorHash === descendantHash) return true;

    const visited = new Set<string>();
    const queue: string[] = [descendantHash];
    while (queue.length > 0) {
      const currentHash = queue.shift()!;
      if (visited.has(currentHash)) continue;
      visited.add(currentHash);

      let commit: StorageCommit;
      try {
        commit = await this.getCommit(currentHash);
      } catch {
        continue;
      }

      for (const parent of commit.parentHashes) {
        if (parent === potentialAncestorHash) {
          return true;
        }
        if (!visited.has(parent)) {
          queue.push(parent);
        }
      }
    }
    return false;
  }

  async isRefAncestor(potentialAncestorRef: string, descendantRef: string): Promise<boolean> {
    const [ancHash, descHash] = await Promise.all([
      this.resolveRef(potentialAncestorRef),
      this.resolveRef(descendantRef),
    ]);
    return this.isAncestor(ancHash, descHash);
  }
}
