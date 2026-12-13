import { isTestFilePath, shouldEncodeBinaryByPath } from './codec';
import type {
  DiffFileStatus,
  FileEntry,
  SnapshotDiffItem,
  SnapshotDiffResult,
  SnapshotDiffSummary,
  StorageCommit,
} from './types';

interface DiffOp {
  type: 'equal' | 'insert' | 'delete';
  line: string;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

/**
 * Myers / LCS line diff with safe fallback for very large files.
 */
function computeLineOps(oldLines: string[], newLines: string[]): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;

  // Trim shared prefix and suffix to keep DP matrix tiny for typical edits
  let prefix = 0;
  while (prefix < n && prefix < m && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]
  ) {
    suffix++;
  }

  const midOld = oldLines.slice(prefix, n - suffix);
  const midNew = newLines.slice(prefix, m - suffix);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: oldLines[i] });
  }

  const aLen = midOld.length;
  const bLen = midNew.length;

  if (aLen === 0) {
    for (const line of midNew) ops.push({ type: 'insert', line });
  } else if (bLen === 0) {
    for (const line of midOld) ops.push({ type: 'delete', line });
  } else if (aLen * bLen > 2_000_000) {
    // Guard against excessive memory on huge generated files
    for (const line of midOld) ops.push({ type: 'delete', line });
    for (const line of midNew) ops.push({ type: 'insert', line });
  } else {
    // Standard LCS table
    const stride = bLen + 1;
    const dp = new Int32Array((aLen + 1) * stride);
    for (let i = aLen - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = bLen - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < aLen && j < bLen) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'equal', line: midOld[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({ type: 'delete', line: midOld[i] });
        i++;
      } else {
        ops.push({ type: 'insert', line: midNew[j] });
        j++;
      }
    }
    while (i < aLen) {
      ops.push({ type: 'delete', line: midOld[i++] });
    }
    while (j < bLen) {
      ops.push({ type: 'insert', line: midNew[j++] });
    }
  }

  for (let i = n - suffix; i < n; i++) {
    ops.push({ type: 'equal', line: oldLines[i] });
  }
  return ops;
}

/**
 * Generates standard git-style unified diff text comparing `oldText` (snapshot) -> `newText` (disk).
 */
export function generateUnifiedDiff(
  relPath: string,
  oldText: string | null,
  newText: string | null,
  contextLines = 3,
): string {
  if (oldText === newText) return '';

  const oldLabel = oldText === null ? '/dev/null' : `a/${relPath}`;
  const newLabel = newText === null ? '/dev/null' : `b/${relPath}`;
  const oldLines = oldText === null ? [] : splitLines(oldText);
  const newLines = newText === null ? [] : splitLines(newText);

  const ops = computeLineOps(oldLines, newLines);
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type !== 'equal') changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return '';

  // Build hunks around changed regions
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  // Precompute 1-based line numbers before each op
  const oldLineAt: number[] = new Array(ops.length + 1);
  const newLineAt: number[] = new Array(ops.length + 1);
  let oldNum = 1;
  let newNum = 1;
  for (let i = 0; i < ops.length; i++) {
    oldLineAt[i] = oldNum;
    newLineAt[i] = newNum;
    if (ops[i].type !== 'insert') oldNum++;
    if (ops[i].type !== 'delete') newNum++;
  }
  oldLineAt[ops.length] = oldNum;
  newLineAt[ops.length] = newNum;

  const out: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = hunk.start; i <= hunk.end; i++) {
      const op = ops[i];
      if (op.type === 'equal') {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? 0 : oldLineAt[hunk.start];
    const newStart = newCount === 0 ? 0 : newLineAt[hunk.start];
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    out.push(...body);
  }

  return out.join('\n');
}

export interface ComputeUnionDiffOptions {
  commit: StorageCommit;
  diskFiles: Map<string, string>;
  snapshotFiles: Map<string, FileEntry>;
  testDirs?: string[];
  hiddenTaskFiles?: Set<string>;
  includeTestAndHidden?: boolean;
  fileFilter?: string;
}

/**
 * Bug B Fix: Full (disk ∪ snapshot) union diff.
 * Never hides deleted or added files and never falsely reports "Contents are identical".
 */
export function computeSnapshotUnionDiff(options: ComputeUnionDiffOptions): SnapshotDiffResult {
  const {
    commit,
    diskFiles,
    snapshotFiles,
    testDirs,
    hiddenTaskFiles,
    includeTestAndHidden = false,
    fileFilter,
  } = options;

  const pathSet = new Set<string>();
  for (const p of diskFiles.keys()) pathSet.add(p);
  for (const p of snapshotFiles.keys()) pathSet.add(p);

  const sortedPaths = Array.from(pathSet).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const summary: SnapshotDiffSummary = { added: 0, deleted: 0, modified: 0, unchanged: 0 };
  const files: SnapshotDiffItem[] = [];

  for (const relPath of sortedPaths) {
    if (fileFilter && relPath !== fileFilter) {
      continue;
    }

    const snapEntry = snapshotFiles.get(relPath) ?? null;
    const diskContent = diskFiles.has(relPath) ? diskFiles.get(relPath)! : null;
    const snapshotContent = snapEntry ? snapEntry.content : null;

    const isTestOrHidden =
      isTestFilePath(relPath, testDirs) ||
      snapEntry?.metadata.visible === false ||
      Boolean(hiddenTaskFiles?.has(relPath));

    if (!includeTestAndHidden && isTestOrHidden && !fileFilter) {
      continue;
    }

    const isBinary = shouldEncodeBinaryByPath(relPath);
    let status: DiffFileStatus;
    if (diskContent !== null && snapshotContent === null) {
      status = 'ADDED';
      summary.added++;
    } else if (diskContent === null && snapshotContent !== null) {
      status = 'DELETED';
      summary.deleted++;
    } else if (diskContent !== snapshotContent) {
      status = 'MODIFIED';
      summary.modified++;
    } else {
      status = 'UNCHANGED';
      summary.unchanged++;
    }

    const unifiedDiff = isBinary
      ? status === 'UNCHANGED'
        ? ''
        : `Binary files ${snapshotContent === null ? '/dev/null' : `a/${relPath}`} and ${diskContent === null ? '/dev/null' : `b/${relPath}`} differ`
      : generateUnifiedDiff(relPath, snapshotContent, diskContent);

    files.push({
      path: relPath,
      status,
      isTestOrHidden,
      isBinary,
      diskContent,
      snapshotContent,
      snapshotMetadata: snapEntry ? { ...snapEntry.metadata } : null,
      unifiedDiff,
    });
  }

  return {
    commitHash: commit.hash,
    shortHash: commit.hash.slice(0, 7),
    timestampMs: commit.timestampMs,
    message: commit.message,
    isIdentical: summary.added === 0 && summary.deleted === 0 && summary.modified === 0,
    summary,
    files,
  };
}
