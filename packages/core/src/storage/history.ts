import type { FileBasedStorageV3 } from './storageV3';
import type {
  HistoryCommitNode,
  HistoryPageRequest,
  HistoryPageResponse,
  StorageCommit,
} from './types';

class CommitMaxHeap {
  private readonly items: StorageCommit[] = [];

  get size(): number {
    return this.items.length;
  }

  private isHigherPriority(a: StorageCommit, b: StorageCommit): boolean {
    if (a.timestampMs !== b.timestampMs) {
      return a.timestampMs > b.timestampMs;
    }
    return a.hash < b.hash;
  }

  push(commit: StorageCommit): void {
    this.items.push(commit);
    this.siftUp(this.items.length - 1);
  }

  pop(): StorageCommit | undefined {
    if (this.items.length === 0) return undefined;
    const top = this.items[0];
    const last = this.items.pop()!;
    if (this.items.length > 0) {
      this.items[0] = last;
      this.siftDown(0);
    }
    return top;
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.isHigherPriority(this.items[i], this.items[parent])) break;
      const tmp = this.items[i];
      this.items[i] = this.items[parent];
      this.items[parent] = tmp;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const len = this.items.length;
    while (true) {
      const left = (i << 1) + 1;
      const right = left + 1;
      let best = i;
      if (left < len && this.isHigherPriority(this.items[left], this.items[best])) {
        best = left;
      }
      if (right < len && this.isHigherPriority(this.items[right], this.items[best])) {
        best = right;
      }
      if (best === i) break;
      const tmp = this.items[i];
      this.items[i] = this.items[best];
      this.items[best] = tmp;
      i = best;
    }
  }
}

/**
 * Bug C Fix: Unbounded chronological max-heap DAG traversal with cursor pagination and search.
 * Eliminates IntelliJ's hardcoded depth > 20 cutoff and DFS distortion on merge diamonds.
 */
export async function getCommitHistoryPage(
  storage: FileBasedStorageV3,
  request: HistoryPageRequest = {},
): Promise<HistoryPageResponse> {
  const pageSize = Math.min(Math.max(1, request.pageSize ?? 50), 500);
  const headRef = await storage.getHead();
  const refFilter = request.refFilter ?? headRef ?? 'ALL';
  const searchLower = request.searchQuery?.trim().toLowerCase() ?? '';
  const cursor = request.cursor?.trim() || null;

  // Build ref map (commitHash -> ref names)
  const allRefs = await storage.getAllRefs();
  const hashToRefs = new Map<string, string[]>();
  const headCommitHash = headRef ? await storage.resolveRef(headRef) : null;
  for (const r of allRefs) {
    const existing = hashToRefs.get(r.commitHash) ?? [];
    existing.push(r.ref);
    hashToRefs.set(r.commitHash, existing);
  }

  const heap = new CommitMaxHeap();
  const queued = new Set<string>();
  const emitted = new Set<string>();

  const enqueueHash = async (hash: string | null): Promise<void> => {
    if (!hash || queued.has(hash)) return;
    queued.add(hash);
    try {
      const commit = await storage.getCommit(hash);
      heap.push(commit);
    } catch {
      // Gracefully skip corrupt/missing objects so history never aborts
    }
  };

  if (refFilter === 'ALL') {
    for (const r of allRefs) {
      await enqueueHash(r.commitHash);
    }
  } else {
    const tip = await storage.resolveRef(refFilter);
    await enqueueHash(tip);
  }

  const items: HistoryCommitNode[] = [];
  let passedCursor = cursor === null;
  let totalLoaded = 0;
  let hasMore = false;

  while (heap.size > 0) {
    const commit = heap.pop()!;
    if (emitted.has(commit.hash)) continue;
    emitted.add(commit.hash);

    // Enqueue parents unconditionally so full DAG continues uninterrupted
    for (const parentHash of commit.parentHashes) {
      await enqueueHash(parentHash);
    }

    // Load snapshot file count (and check file path search if needed)
    let fileCount = 0;
    let snapshotPaths: string[] | null = null;
    try {
      const snapHashes = await storage.getSnapshotHashes(commit.snapshotHash);
      fileCount = snapHashes.size;
      if (searchLower) {
        snapshotPaths = Array.from(snapHashes.keys());
      }
    } catch {
      fileCount = 0;
    }

    // Search match check
    if (searchLower) {
      const matchesMessage = commit.message.toLowerCase().includes(searchLower);
      const matchesHash = commit.hash.toLowerCase().startsWith(searchLower);
      const matchesFile = snapshotPaths?.some((p) => p.toLowerCase().includes(searchLower)) ?? false;
      if (!matchesMessage && !matchesHash && !matchesFile) {
        continue;
      }
    }

    totalLoaded++;

    if (!passedCursor) {
      if (commit.hash === cursor || commit.hash.startsWith(cursor!)) {
        passedCursor = true;
      }
      continue;
    }

    if (items.length >= pageSize) {
      // At least one more matching commit exists beyond this page
      hasMore = true;
      break;
    }

    items.push({
      hash: commit.hash,
      shortHash: commit.hash.slice(0, 7),
      snapshotHash: commit.snapshotHash,
      parentHashes: commit.parentHashes,
      timestampMs: commit.timestampMs,
      isoTime: new Date(commit.timestampMs).toISOString(),
      message: commit.message,
      refs: hashToRefs.get(commit.hash) ?? [],
      isHead: headCommitHash !== null && commit.hash === headCommitHash,
      isMerge: commit.parentHashes.length > 1,
      fileCount,
    });
  }

  const nextCursor = hasMore && items.length > 0 ? items[items.length - 1].hash : null;

  return {
    ref: refFilter,
    items,
    nextCursor,
    totalLoaded: items.length > 0 ? totalLoaded - (hasMore ? 1 : 0) : totalLoaded,
    hasMore,
  };
}

/**
 * Resolves a full commit hash OR unique short hash prefix (e.g., "0b7759c") from the DAG or objects store.
 */
export async function resolveCommitHash(
  storage: FileBasedStorageV3,
  hashOrPrefix: string,
): Promise<StorageCommit> {
  const clean = hashOrPrefix.trim();
  if (!clean) {
    throw new Error('Commit hash cannot be empty');
  }

  // Exact match fast path
  try {
    return await storage.getCommit(clean);
  } catch {
    // Fall through to prefix search
  }

  // Also check if user passed a ref name (e.g. "HEAD" or "stage_2286")
  if (clean === 'HEAD') {
    const head = await storage.getHead();
    if (!head) throw new Error('HEAD is not set in storage_v3');
    const resolved = await storage.resolveRef(head);
    if (!resolved) throw new Error(`HEAD ref "${head}" does not resolve to a commit`);
    return storage.getCommit(resolved);
  }
  if (await storage.hasRef(clean)) {
    const resolved = await storage.resolveRef(clean);
    if (resolved) return storage.getCommit(resolved);
  }

  // Prefix scan across objects store
  const allHashes = await storage.listAllObjectHashes();
  const matches: StorageCommit[] = [];
  for (const candidate of allHashes) {
    if (!candidate.startsWith(clean)) continue;
    try {
      const commit = await storage.getCommit(candidate);
      matches.push(commit);
    } catch {
      // Ignore blobs/snapshots whose hash happens to match the prefix
    }
  }

  if (matches.length === 0) {
    throw new Error(`No commit found matching "${hashOrPrefix}"`);
  }
  if (matches.length > 1) {
    const previews = matches.slice(0, 5).map((m) => m.hash.slice(0, 12)).join(', ');
    throw new Error(`Ambiguous commit prefix "${hashOrPrefix}" matches multiple commits: ${previews}`);
  }
  return matches[0];
}
