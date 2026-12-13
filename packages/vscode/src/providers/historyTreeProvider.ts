import type * as vscode from 'vscode';
import {
  diffWorkspaceAgainstCommit,
  getCommitHistoryPage,
  type DiffFileStatus,
  type HistoryCommitNode,
  type LoadedProject,
  type SnapshotDiffItem,
  type SnapshotDiffResult,
} from '@hyperskill-anywhere/core';
import type { DiffCommitFileCommandArg } from '../types';

export type HistoryTreeNode =
  | { kind: 'commit'; commit: HistoryCommitNode }
  | { kind: 'diffSummary'; commit: HistoryCommitNode; diff: SnapshotDiffResult }
  | { kind: 'diffFile'; commit: HistoryCommitNode; item: SnapshotDiffItem }
  | { kind: 'loadMore'; nextCursor: string; loadedCount: number }
  | { kind: 'info'; message: string };

const DIFF_STATUS_ORDER: Record<DiffFileStatus, number> = {
  DELETED: 0,
  MODIFIED: 1,
  ADDED: 2,
  UNCHANGED: 3,
};

export function sortDiffItems(items: SnapshotDiffItem[]): SnapshotDiffItem[] {
  return [...items].sort((a, b) => {
    const rankDiff = DIFF_STATUS_ORDER[a.status] - DIFF_STATUS_ORDER[b.status];
    if (rankDiff !== 0) return rankDiff;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
}

export function formatDiffSummaryLine(diff: SnapshotDiffResult): string {
  if (diff.isIdentical) {
    return `Identical to workspace (=${diff.summary.unchanged} unchanged)`;
  }
  return `+${diff.summary.added} added, ~${diff.summary.modified} modified, -${diff.summary.deleted} deleted, =${diff.summary.unchanged} unchanged`;
}

export function formatCompactTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  return d.toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

/**
 * Unbounded cursor-paginated `storage_v3` history browser (fixes IntelliJ Bug C)
 * with full `(disk ∪ snapshot)` union diff expansion (fixes IntelliJ Bug B).
 */
export class HistoryTreeProvider implements vscode.TreeDataProvider<HistoryTreeNode> {
  private readonly onDidChangeEmitter: vscode.EventEmitter<HistoryTreeNode | undefined | null | void>;
  readonly onDidChangeTreeData: vscode.Event<HistoryTreeNode | undefined | null | void>;

  private commits: HistoryCommitNode[] = [];
  private nextCursor: string | null = null;
  private hasMore = false;
  private initialized = false;
  private readonly diffCache = new Map<string, SnapshotDiffResult>();
  private refFilter: string | 'ALL' = 'ALL';
  private includeTestAndHidden = false;
  private searchQuery = '';

  constructor(
    private readonly vscodeApi: typeof vscode,
    private readonly getProject: () => LoadedProject | null,
    private readonly getPageSize: () => number,
  ) {
    this.onDidChangeEmitter = new vscodeApi.EventEmitter<HistoryTreeNode | undefined | null | void>();
    this.onDidChangeTreeData = this.onDidChangeEmitter.event;
  }

  getLoadedCommits(): HistoryCommitNode[] {
    return [...this.commits];
  }

  getHasMore(): boolean {
    return this.hasMore;
  }

  setRefFilter(refFilter: string | 'ALL'): void {
    this.refFilter = refFilter;
    this.refresh();
  }

  setIncludeTestAndHidden(include: boolean): void {
    this.includeTestAndHidden = include;
    this.diffCache.clear();
    this.onDidChangeEmitter.fire();
  }

  setSearchQuery(query: string): void {
    this.searchQuery = query.trim();
    this.refresh();
  }

  refresh(): void {
    this.commits = [];
    this.nextCursor = null;
    this.hasMore = false;
    this.initialized = false;
    this.diffCache.clear();
    this.onDidChangeEmitter.fire();
  }

  clearDiffCache(): void {
    this.diffCache.clear();
    this.onDidChangeEmitter.fire();
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }

  async ensureLoaded(): Promise<HistoryCommitNode[]> {
    if (!this.initialized) {
      await this.loadPage(undefined, true);
    }
    return this.getLoadedCommits();
  }

  async loadMore(): Promise<number> {
    if (!this.hasMore || !this.nextCursor) {
      return 0;
    }
    return this.loadPage(this.nextCursor, false);
  }

  private async loadPage(cursor: string | undefined, reset: boolean): Promise<number> {
    const project = this.getProject();
    if (!project) {
      this.commits = [];
      this.nextCursor = null;
      this.hasMore = false;
      this.initialized = true;
      return 0;
    }

    const pageSize = Math.min(Math.max(10, this.getPageSize() || 50), 200);
    const page = await getCommitHistoryPage(project.storage, {
      refFilter: this.refFilter,
      cursor,
      pageSize,
      searchQuery: this.searchQuery || undefined,
    });

    if (reset) {
      this.commits = [...page.items];
    } else {
      const seen = new Set(this.commits.map((c) => c.hash));
      for (const item of page.items) {
        if (!seen.has(item.hash)) {
          this.commits.push(item);
          seen.add(item.hash);
        }
      }
    }

    this.nextCursor = page.nextCursor;
    this.hasMore = page.hasMore;
    this.initialized = true;
    this.onDidChangeEmitter.fire();
    return page.items.length;
  }

  async getCommitDiff(commitHash: string): Promise<SnapshotDiffResult | null> {
    const project = this.getProject();
    if (!project) return null;
    const cached = this.diffCache.get(commitHash);
    if (cached) return cached;
    const diff = await diffWorkspaceAgainstCommit(project, commitHash, {
      includeTestAndHidden: this.includeTestAndHidden,
    });
    this.diffCache.set(commitHash, diff);
    return diff;
  }

  async getChildren(element?: HistoryTreeNode): Promise<HistoryTreeNode[]> {
    const project = this.getProject();
    if (!project) return [];

    if (!element) {
      if (!this.initialized) {
        await this.loadPage(undefined, true);
      }
      if (this.commits.length === 0) {
        return [{ kind: 'info', message: 'No storage_v3 history commits found' }];
      }

      const nodes: HistoryTreeNode[] = this.commits.map((commit) => ({
        kind: 'commit',
        commit,
      }));
      if (this.hasMore && this.nextCursor) {
        nodes.push({
          kind: 'loadMore',
          nextCursor: this.nextCursor,
          loadedCount: this.commits.length,
        });
      }
      return nodes;
    }

    if (element.kind === 'commit') {
      const diff = await this.getCommitDiff(element.commit.hash);
      if (!diff) return [];

      const children: HistoryTreeNode[] = [
        { kind: 'diffSummary', commit: element.commit, diff },
      ];
      for (const item of sortDiffItems(diff.files)) {
        children.push({
          kind: 'diffFile',
          commit: element.commit,
          item,
        });
      }
      return children;
    }

    return [];
  }

  getTreeItem(element: HistoryTreeNode): vscode.TreeItem {
    if (element.kind === 'info') {
      const item = new this.vscodeApi.TreeItem(
        element.message,
        this.vscodeApi.TreeItemCollapsibleState.None,
      );
      item.iconPath = new this.vscodeApi.ThemeIcon('info');
      item.contextValue = 'historyInfo';
      return item;
    }

    if (element.kind === 'loadMore') {
      const item = new this.vscodeApi.TreeItem(
        `Load more commits... (${element.loadedCount} loaded)`,
        this.vscodeApi.TreeItemCollapsibleState.None,
      );
      item.iconPath = new this.vscodeApi.ThemeIcon('ellipsis');
      item.contextValue = 'historyLoadMore';
      item.command = {
        command: 'hyperskill.loadMoreHistory',
        title: 'Load More History Commits',
      };
      return item;
    }

    if (element.kind === 'diffSummary') {
      const { diff } = element;
      const summaryLabel = formatDiffSummaryLine(diff);
      const item = new this.vscodeApi.TreeItem(
        summaryLabel,
        this.vscodeApi.TreeItemCollapsibleState.None,
      );
      item.iconPath = diff.isIdentical
        ? new this.vscodeApi.ThemeIcon('check', new this.vscodeApi.ThemeColor('testing.iconPassed'))
        : new this.vscodeApi.ThemeIcon('diff', new this.vscodeApi.ThemeColor('charts.yellow'));
      item.contextValue = 'historyDiffSummary';
      item.tooltip = `Union diff (disk ∪ snapshot) for commit ${diff.shortHash}: ${summaryLabel}`;
      return item;
    }

    if (element.kind === 'commit') {
      const { commit } = element;
      const titleMsg = commit.message?.trim() || '(no message)';
      const item = new this.vscodeApi.TreeItem(
        `${commit.shortHash}  ${titleMsg}`,
        this.vscodeApi.TreeItemCollapsibleState.Collapsed,
      );

      const tags: string[] = [];
      if (commit.isHead) tags.push('HEAD');
      if (commit.refs.length > 0) tags.push(commit.refs.join(', '));
      if (commit.isMerge) tags.push('MERGE');
      const timeStr = formatCompactTimestamp(commit.timestampMs);
      item.description = [tags.join(' • '), timeStr, `${commit.fileCount} files`]
        .filter(Boolean)
        .join(' · ');

      if (commit.isMerge) {
        item.iconPath = new this.vscodeApi.ThemeIcon(
          'git-merge',
          new this.vscodeApi.ThemeColor('charts.purple'),
        );
      } else if (commit.isHead) {
        item.iconPath = new this.vscodeApi.ThemeIcon(
          'git-commit',
          new this.vscodeApi.ThemeColor('charts.green'),
        );
      } else {
        item.iconPath = new this.vscodeApi.ThemeIcon('git-commit');
      }

      const md = new this.vscodeApi.MarkdownString(
        [
          `**Commit \`${commit.shortHash}\`**`,
          `- Message: ${titleMsg}`,
          `- Time: \`${commit.isoTime}\``,
          `- Refs: ${commit.refs.length > 0 ? commit.refs.map((r) => `\`${r}\``).join(', ') : '*(none)*'}`,
          `- Parents: ${commit.parentHashes.length > 0 ? commit.parentHashes.map((p) => `\`${p.slice(0, 7)}\``).join(', ') : '*(root)*'}`,
          `- Snapshot Files: ${commit.fileCount}`,
        ].join('\n'),
      );
      md.isTrusted = false;
      item.tooltip = md;
      item.contextValue = 'historyCommit';
      return item;
    }

    // diffFile
    const { commit, item: diffItem } = element;
    const treeItem = new this.vscodeApi.TreeItem(
      diffItem.path,
      this.vscodeApi.TreeItemCollapsibleState.None,
    );

    if (diffItem.status === 'DELETED') {
      treeItem.description = 'DELETED (missing from disk)';
      treeItem.iconPath = new this.vscodeApi.ThemeIcon(
        'diff-removed',
        new this.vscodeApi.ThemeColor('gitDecoration.deletedResourceForeground'),
      );
      treeItem.contextValue = 'historyFileRestorable';
    } else if (diffItem.status === 'MODIFIED') {
      treeItem.description = 'MODIFIED';
      treeItem.iconPath = new this.vscodeApi.ThemeIcon(
        'diff-modified',
        new this.vscodeApi.ThemeColor('gitDecoration.modifiedResourceForeground'),
      );
      treeItem.contextValue = 'historyFileRestorable';
    } else if (diffItem.status === 'ADDED') {
      treeItem.description = 'ADDED (not in commit)';
      treeItem.iconPath = new this.vscodeApi.ThemeIcon(
        'diff-added',
        new this.vscodeApi.ThemeColor('gitDecoration.addedResourceForeground'),
      );
      treeItem.contextValue = 'historyFileAdded';
    } else {
      treeItem.description = 'UNCHANGED';
      treeItem.iconPath = new this.vscodeApi.ThemeIcon(
        'file',
        new this.vscodeApi.ThemeColor('descriptionForeground'),
      );
      treeItem.contextValue = 'historyFileRestorable';
    }

    treeItem.tooltip = `${diffItem.path} [${diffItem.status}] — click to open side-by-side diff against commit ${commit.shortHash}`;
    const cmdArg: DiffCommitFileCommandArg = {
      commitHash: commit.hash,
      shortHash: commit.shortHash,
      item: diffItem,
    };
    treeItem.command = {
      command: 'hyperskill.diffCommitFile',
      title: 'Diff Snapshot File Against Workspace',
      arguments: [cmdArg],
    };

    return treeItem;
  }
}
