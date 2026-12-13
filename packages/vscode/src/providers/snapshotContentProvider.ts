import type * as vscode from 'vscode';
import {
  normalizeRelPath,
  resolveCommitHash,
  shouldEncodeBinaryByPath,
  type LoadedProject,
} from '@hyperskill-anywhere/core';
import type { SnapshotUriParams, SubmissionUriParams } from '../types';

export const SNAPSHOT_SCHEME = 'hyperskill-snapshot';
export const SUBMISSION_SCHEME = 'hyperskill-submission';

function encodePathSegments(relPath: string): string {
  return normalizeRelPath(relPath)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function decodePathSegments(uriPath: string): string {
  const stripped = uriPath.replace(/^\/+/, '');
  return normalizeRelPath(
    stripped
      .split('/')
      .map((seg) => {
        try {
          return decodeURIComponent(seg);
        } catch {
          return seg;
        }
      })
      .join('/'),
  );
}

/**
 * Encodes a snapshot file reference into a `hyperskill-snapshot://` URI string.
 * Keeping the relative file path in the URI path preserves syntax highlighting in VS Code!
 */
export function buildSnapshotUriString(
  commitHash: string,
  relPath: string,
  mode: 'snapshot' | 'empty' = 'snapshot',
): string {
  const encodedPath = encodePathSegments(relPath);
  const query = new URLSearchParams({
    commit: commitHash.trim(),
    mode,
  }).toString();
  return `${SNAPSHOT_SCHEME}:/${encodedPath}?${query}`;
}

export function createSnapshotUri(
  vscodeApi: typeof vscode,
  commitHash: string,
  relPath: string,
  mode: 'snapshot' | 'empty' = 'snapshot',
): vscode.Uri {
  return vscodeApi.Uri.parse(buildSnapshotUriString(commitHash, relPath, mode));
}

export function parseSnapshotUri(uriOrString: string | Pick<vscode.Uri, 'path' | 'query'>): SnapshotUriParams {
  let uriPath: string;
  let queryStr: string;
  if (typeof uriOrString === 'string') {
    const parsed = new URL(uriOrString);
    uriPath = parsed.pathname;
    queryStr = parsed.search.replace(/^\?/, '');
  } else {
    uriPath = uriOrString.path;
    queryStr = uriOrString.query;
  }

  const params = new URLSearchParams(queryStr);
  const commitHash = (params.get('commit') ?? '').trim();
  const modeRaw = params.get('mode');
  const mode: 'snapshot' | 'empty' = modeRaw === 'empty' ? 'empty' : 'snapshot';
  const relPath = decodePathSegments(uriPath);

  if (!commitHash) {
    throw new Error(`Invalid ${SNAPSHOT_SCHEME} URI: missing commit parameter`);
  }
  if (!relPath) {
    throw new Error(`Invalid ${SNAPSHOT_SCHEME} URI: missing file path`);
  }

  return { commitHash, relPath, mode };
}

export function buildSubmissionUriString(
  submissionId: number,
  fileName: string,
  fileIndex = 0,
): string {
  const encodedPath = encodePathSegments(fileName);
  const query = new URLSearchParams({
    id: String(submissionId),
    idx: String(fileIndex),
  }).toString();
  return `${SUBMISSION_SCHEME}:/${encodedPath}?${query}`;
}

export function createSubmissionUri(
  vscodeApi: typeof vscode,
  submissionId: number,
  fileName: string,
  fileIndex = 0,
): vscode.Uri {
  return vscodeApi.Uri.parse(buildSubmissionUriString(submissionId, fileName, fileIndex));
}

export function parseSubmissionUri(
  uriOrString: string | Pick<vscode.Uri, 'path' | 'query'>,
): SubmissionUriParams {
  let uriPath: string;
  let queryStr: string;
  if (typeof uriOrString === 'string') {
    const parsed = new URL(uriOrString);
    uriPath = parsed.pathname;
    queryStr = parsed.search.replace(/^\?/, '');
  } else {
    uriPath = uriOrString.path;
    queryStr = uriOrString.query;
  }

  const params = new URLSearchParams(queryStr);
  const submissionId = Number.parseInt(params.get('id') ?? '', 10);
  const fileIndex = Number.parseInt(params.get('idx') ?? '0', 10) || 0;
  const fileName = decodePathSegments(uriPath);

  if (!Number.isFinite(submissionId) || submissionId <= 0) {
    throw new Error(`Invalid ${SUBMISSION_SCHEME} URI: missing submission id`);
  }
  if (!fileName) {
    throw new Error(`Invalid ${SUBMISSION_SCHEME} URI: missing file name`);
  }

  return { submissionId, fileName, fileIndex };
}

/**
 * Serves read-only historical file content from IntelliJ `storage_v3` snapshots
 * (and empty virtual documents for DELETED/ADDED diff comparisons) via `hyperskill-snapshot://`.
 */
export class SnapshotContentProvider implements vscode.TextDocumentContentProvider {
  private readonly onDidChangeEmitter: vscode.EventEmitter<vscode.Uri>;
  readonly onDidChange: vscode.Event<vscode.Uri>;

  constructor(
    vscodeApi: typeof vscode,
    private readonly getProject: () => LoadedProject | null,
  ) {
    this.onDidChangeEmitter = new vscodeApi.EventEmitter<vscode.Uri>();
    this.onDidChange = this.onDidChangeEmitter.event;
  }

  notifyChanged(uri: vscode.Uri): void {
    this.onDidChangeEmitter.fire(uri);
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const { commitHash, relPath, mode } = parseSnapshotUri(uri);
    if (mode === 'empty') {
      return '';
    }

    const project = this.getProject();
    if (!project) {
      return '// No Hyperskill project loaded in workspace.\n';
    }

    const commit = await resolveCommitHash(project.storage, commitHash);
    const snapshot = await project.storage.getSnapshotByHash(commit.snapshotHash);
    const entry = snapshot.get(relPath);
    if (!entry) {
      return '';
    }

    if (shouldEncodeBinaryByPath(relPath)) {
      const byteLength = Buffer.from(entry.content, 'base64').byteLength;
      return `[Binary file in snapshot ${commit.hash.slice(0, 7)}: ${relPath} (${byteLength} bytes)]`;
    }

    return entry.content;
  }
}

/**
 * Serves read-only remote Hyperskill submission source files via `hyperskill-submission://`.
 */
export class SubmissionContentProvider implements vscode.TextDocumentContentProvider {
  private readonly cache = new Map<string, string>();
  private readonly onDidChangeEmitter: vscode.EventEmitter<vscode.Uri>;
  readonly onDidChange: vscode.Event<vscode.Uri>;

  constructor(private readonly vscodeApi: typeof vscode) {
    this.onDidChangeEmitter = new vscodeApi.EventEmitter<vscode.Uri>();
    this.onDidChange = this.onDidChangeEmitter.event;
  }

  private cacheKey(submissionId: number, fileName: string, fileIndex: number): string {
    return `${submissionId}:${fileIndex}:${normalizeRelPath(fileName)}`;
  }

  setFileContent(submissionId: number, fileName: string, content: string, fileIndex = 0): vscode.Uri {
    const key = this.cacheKey(submissionId, fileName, fileIndex);
    this.cache.set(key, content);
    const uri = createSubmissionUri(this.vscodeApi, submissionId, fileName, fileIndex);
    this.onDidChangeEmitter.fire(uri);
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const { submissionId, fileName, fileIndex } = parseSubmissionUri(uri);
    const key = this.cacheKey(submissionId, fileName, fileIndex);
    return this.cache.get(key) ?? '';
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }
}
