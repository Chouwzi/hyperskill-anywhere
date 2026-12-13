export type FileEntryMetadataValue = boolean | string | number;

export interface FileEntry {
  /** UTF-8 text OR RFC 4648 Base64 string without line breaks for binary files */
  content: string;
  metadata: Record<string, FileEntryMetadataValue>;
}

export interface StorageCommit {
  hash: string;
  snapshotHash: string;
  parentHashes: string[];
  /** UTC Unix epoch milliseconds */
  timestampMs: number;
  message: string;
}

export interface RefInfo {
  ref: string;
  commitHash: string;
  commit: StorageCommit;
  isHead: boolean;
}

export type DiffFileStatus = 'ADDED' | 'DELETED' | 'MODIFIED' | 'UNCHANGED';

export interface SnapshotDiffItem {
  path: string;
  status: DiffFileStatus;
  isTestOrHidden: boolean;
  isBinary: boolean;
  diskContent: string | null;
  snapshotContent: string | null;
  snapshotMetadata: Record<string, FileEntryMetadataValue> | null;
  unifiedDiff: string;
}

export interface SnapshotDiffSummary {
  added: number;
  deleted: number;
  modified: number;
  unchanged: number;
}

export interface SnapshotDiffResult {
  commitHash: string;
  shortHash: string;
  timestampMs: number;
  message: string;
  isIdentical: boolean;
  summary: SnapshotDiffSummary;
  files: SnapshotDiffItem[];
}

export interface HistoryCommitNode {
  hash: string;
  shortHash: string;
  snapshotHash: string;
  parentHashes: string[];
  timestampMs: number;
  isoTime: string;
  message: string;
  refs: string[];
  isHead: boolean;
  isMerge: boolean;
  fileCount: number;
}

export interface HistoryPageRequest {
  /** Specific stage ref (e.g. "stage_2286") or 'ALL' */
  refFilter?: string | 'ALL';
  /** Commit hash (or prefix) of the last item returned in the previous page */
  cursor?: string;
  /** Default: 50, max: 500 */
  pageSize?: number;
  /** Substring filter against commit message, commit hash, or snapshot file paths */
  searchQuery?: string;
}

export interface HistoryPageResponse {
  ref: string;
  items: HistoryCommitNode[];
  nextCursor: string | null;
  totalLoaded: number;
  hasMore: boolean;
}

export interface RestoreOptions {
  /** Specific relative file paths to restore. Omit or set all=true for full snapshot restore. */
  files?: string[];
  /** Restore all propagatable files from the target commit snapshot */
  all?: boolean;
  /** Only applies to full snapshot restore: delete propagatable workspace files not in snapshot (default: false) */
  removeFilesNotInSnapshot?: boolean;
  /** Also restore test/hidden files from the snapshot (default: false) */
  includeTestFiles?: boolean;
}

export interface RestoreResult {
  restoredFiles: string[];
  removedFiles: string[];
  newCommitHash: string;
}

export interface StorageV3 {
  readonly baseDir: string;
  init(): Promise<void>;
  getVersion(): Promise<number | null>;
  getHead(): Promise<string | null>;
  setHead(ref: string | null): Promise<void>;
  hasRef(ref: string): Promise<boolean>;
  resolveRef(ref: string): Promise<string | null>;
  getAllRefNames(): Promise<string[]>;
  getAllRefs(): Promise<RefInfo[]>;
  getCommit(hash: string): Promise<StorageCommit>;
  getSnapshotHashes(snapshotHash: string): Promise<Map<string, string>>;
  getSnapshotByHash(snapshotHash: string): Promise<Map<string, FileEntry>>;
  getSnapshot(ref: string): Promise<Map<string, FileEntry> | null>;
  saveSnapshot(
    ref: string,
    entries: Map<string, FileEntry>,
    parentRef?: string | null,
    message?: string,
  ): Promise<boolean>;
  saveMergeSnapshot(
    ref: string,
    entries: Map<string, FileEntry>,
    parentRefs: string[],
    message?: string,
  ): Promise<string>;
  isAncestor(potentialAncestorHash: string | null, descendantHash: string | null): Promise<boolean>;
  isRefAncestor(potentialAncestorRef: string, descendantRef: string): Promise<boolean>;
}
