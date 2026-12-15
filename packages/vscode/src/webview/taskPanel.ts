import { randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';
import {
  extractSubmissionFeedbackMessage,
  getLatestActiveStageIndex,
  type SnapshotDiffResult,
  type StepikBasedSubmission,
} from '@hyperskill-anywhere/core';
import { formatCompactTimestamp, formatDiffSummaryLine, sortDiffItems } from '../providers/historyTreeProvider';
import type { TaskPanelData } from '../types';

export type TaskPanelTab = 'description' | 'topics' | 'submissions' | 'history';

export type TaskPanelInboundMessage =
  | { type: 'check' }
  | { type: 'submit' }
  | { type: 'prevStage' }
  | { type: 'nextStage' }
  | { type: 'jumpToLatestStage' }
  | { type: 'sync' }
  | { type: 'login' }
  | { type: 'switchTab'; tab: TaskPanelTab }
  | { type: 'openExternal'; url: string }
  | { type: 'selectCommit'; commitHash: string }
  | { type: 'loadMoreHistory' }
  | { type: 'diffFile'; commitHash: string; path: string }
  | { type: 'restoreFile'; commitHash: string; path: string }
  | { type: 'restoreCommit'; commitHash: string }
  | { type: 'viewSubmission'; submissionId: number }
  | { type: 'pullSubmission'; submissionId?: number };

export function createCspNonce(): string {
  return randomBytes(16).toString('base64');
}

export function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Sanitizes Hyperskill `task.html` for safe rendering inside a strict-CSP VS Code Webview:
 * - Strips executable / embedded / form elements (`script`, `style`, `iframe`, `object`, `embed`, `form`, `meta`, `base`, `link`).
 * - Strips all inline `on*` event attributes.
 * - Neutralizes `javascript:`, `vbscript:`, and unsafe `data:` URLs.
 * - Rewrites relative Hyperskill links (`/learn/...`, `/projects/...`) to `https://hyperskill.org/...`.
 */
export function sanitizeTaskHtml(rawHtml: string): string {
  if (!rawHtml) return '<p><em>No task description available.</em></p>';

  let clean = rawHtml;

  // Remove dangerous paired blocks first
  const pairedDangerous = ['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'form', 'svg', 'math'];
  for (const tag of pairedDangerous) {
    const pairedRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi');
    clean = clean.replace(pairedRe, '');
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi');
    clean = clean.replace(selfRe, '');
  }

  // Remove standalone dangerous void tags
  clean = clean.replace(/<\/?(?:base|meta|link|input|button|textarea|select|option)\b[^>]*>/gi, '');

  // Strip inline event handlers repeatedly until stable
  let prev: string;
  do {
    prev = clean;
    clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  } while (clean !== prev);

  // Rewrite relative Hyperskill URLs and block javascript:/vbscript:/non-image data: URIs
  clean = clean.replace(
    /\b(href|src|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (_full, attrName: string, dq?: string, sq?: string, bare?: string) => {
      const rawVal = (dq ?? sq ?? bare ?? '').trim();
      const attr = attrName.toLowerCase();
      const normalizedProto = rawVal.replace(/[\u0000-\u0020]+/g, '').toLowerCase();

      if (
        normalizedProto.startsWith('javascript:') ||
        normalizedProto.startsWith('vbscript:') ||
        (normalizedProto.startsWith('data:') &&
          !(attr === 'src' && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/i.test(normalizedProto)))
      ) {
        return `${attr}="#"`;
      }

      if (rawVal.startsWith('/')) {
        return `${attr}="${escapeHtml(`https://hyperskill.org${rawVal}`)}"`;
      }
      return `${attr}="${escapeHtml(rawVal)}"`;
    },
  );

  return clean;
}

function renderStatusBadge(status: string): string {
  const cls =
    status === 'Solved' || status === 'correct'
      ? 'badge-pass'
      : status === 'Failed' || status === 'wrong'
        ? 'badge-fail'
        : 'badge-neutral';
  return `<span class="badge ${cls}">${escapeHtml(status)}</span>`;
}

function renderDiffPanelSection(diff: SnapshotDiffResult | null): string {
  if (!diff) {
    return '<p class="muted">Select any commit above to inspect the full union diff (<code>disk ∪ snapshot</code>) and restore individual files or the entire snapshot.</p>';
  }

  const ordered = sortDiffItems(diff.files);
  const summaryText = formatDiffSummaryLine(diff);
  const rows = ordered
    .map((item) => {
      const statusCls = `diff-${item.status.toLowerCase()}`;
      const canRestore = item.status !== 'ADDED';
      const restoreBtn = canRestore
        ? `<button class="btn-sm" data-action="restoreFile" data-commit="${escapeHtml(diff.commitHash)}" data-path="${escapeHtml(item.path)}">Restore File</button>`
        : '';
      return `<tr>
        <td><span class="badge ${statusCls}">${escapeHtml(item.status)}</span></td>
        <td class="mono">${escapeHtml(item.path)}</td>
        <td class="actions-cell">
          <button class="btn-sm" data-action="diffFile" data-commit="${escapeHtml(diff.commitHash)}" data-path="${escapeHtml(item.path)}">Diff</button>
          ${restoreBtn}
        </td>
      </tr>`;
    })
    .join('\n');

  return `<div class="diff-box">
    <div class="diff-header">
      <div>
        <strong>Commit <code>${escapeHtml(diff.shortHash)}</code></strong>
        <span class="muted"> — ${escapeHtml(diff.message || '(no message)')}</span>
        <div class="diff-summary">${escapeHtml(summaryText)}</div>
      </div>
      <div>
        <button class="btn-primary btn-sm" data-action="restoreCommit" data-commit="${escapeHtml(diff.commitHash)}">Restore Snapshot</button>
      </div>
    </div>
    <table class="data-table">
      <thead><tr><th>Status</th><th>File</th><th>Actions</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="3" class="muted">No files in union diff.</td></tr>'}</tbody>
    </table>
  </div>`;
}

export function renderTaskPanelHtml(
  data: TaskPanelData,
  options: { activeTab?: TaskPanelTab; nonce?: string } = {},
): string {
  const nonce = options.nonce ?? createCspNonce();
  const activeTab: TaskPanelTab = options.activeTab ?? 'description';
  const { project, stage, taskHtml, topics, submissions, isAuthenticated, historyCommits, historyHasMore, selectedCommitDiff } =
    data;

  const totalStages = project.stages.length;
  const hasPrev = stage.index > 1;
  const hasNext = stage.index < totalStages;
  const latestActiveStage =
    data.latestActiveStage ?? getLatestActiveStageIndex(project.stages, submissions);
  const showLatestStageBtn = latestActiveStage !== stage.index;
  const sanitizedDescription = sanitizeTaskHtml(taskHtml);

  const feedbackHtml = stage.taskInfo.feedback?.message
    ? `<div class="feedback-banner ${stage.taskInfo.status === 'Solved' ? 'feedback-pass' : stage.taskInfo.status === 'Failed' ? 'feedback-fail' : 'feedback-info'}">
        <div class="feedback-title">Last Check Result (${escapeHtml(stage.taskInfo.status)})</div>
        <pre class="feedback-body">${escapeHtml(stage.taskInfo.feedback.message)}</pre>
        ${
          stage.taskInfo.feedback.expected !== undefined || stage.taskInfo.feedback.actual !== undefined
            ? `<div class="expected-actual">
                <div><strong>Expected:</strong><pre>${escapeHtml(stage.taskInfo.feedback.expected ?? '')}</pre></div>
                <div><strong>Actual:</strong><pre>${escapeHtml(stage.taskInfo.feedback.actual ?? '')}</pre></div>
              </div>`
            : ''
        }
      </div>`
    : '';

  const topicsHtml =
    topics.length > 0
      ? `<ul class="topic-list">${topics
          .map((t) => {
            const url = t.theory_id ? `https://hyperskill.org/learn/step/${t.theory_id}` : '';
            return `<li>
              <span>${escapeHtml(t.title)}</span>
              ${
                url
                  ? `<a href="${escapeHtml(url)}" class="ext-link" data-external="${escapeHtml(url)}">Open Theory ↗</a>`
                  : '<span class="muted">(no theory link)</span>'
              }
            </li>`;
          })
          .join('\n')}</ul>`
      : '<p class="muted">No stage topics recorded in <code>course-remote-info.yaml</code>. Run <strong>Sync</strong> to fetch latest metadata.</p>';

  const submissionsToolbarHtml = `<div class="submissions-toolbar">
        <button class="btn-primary btn-sm" data-action="pullLatestSubmission">⬇ Pull Latest Submission</button>
        <span class="muted">Writes visible source files after backing up current workspace files in History.</span>
      </div>`;

  const submissionsHtml = !isAuthenticated
    ? `<div class="empty-state">
        <p>Sign in to Hyperskill to view or pull remote submissions for Stage ${stage.index}.</p>
        <button class="btn-primary" data-action="login">Sign In to Hyperskill</button>
      </div>`
    : submissions.length === 0
      ? `${submissionsToolbarHtml}<p class="muted">No remote submissions found for this stage yet.</p>`
      : `${submissionsToolbarHtml}<table class="data-table">
          <thead><tr><th>ID</th><th>Status</th><th>Time</th><th>Feedback</th><th>Actions</th></tr></thead>
          <tbody>${submissions
            .map((sub: StepikBasedSubmission) => {
              const fb = extractSubmissionFeedbackMessage(sub).split(/\r?\n/)[0]?.slice(0, 100) ?? '';
              const timeStr = sub.time ? sub.time.replace('T', ' ').slice(0, 16) + 'Z' : '';
              return `<tr>
                <td class="mono">#${sub.id}</td>
                <td>${renderStatusBadge(sub.status ?? 'unknown')}</td>
                <td class="mono">${escapeHtml(timeStr)}</td>
                <td>${escapeHtml(fb || '—')}</td>
                <td class="actions-cell">
                  <button class="btn-sm" data-action="viewSubmission" data-submission-id="${sub.id}">View</button>
                  <button class="btn-secondary btn-sm" data-action="pullSubmission" data-submission-id="${sub.id}">Pull to Workspace</button>
                </td>
              </tr>`;
            })
            .join('\n')}</tbody>
        </table>`;

  const selectedHash = selectedCommitDiff?.commitHash ?? '';
  const historyRows = historyCommits
    .map((c) => {
      const isSelected = c.hash === selectedHash;
      const refBadges = [
        c.isHead ? '<span class="badge badge-pass">HEAD</span>' : '',
        ...c.refs.map((r) => `<span class="badge badge-neutral">${escapeHtml(r)}</span>`),
        c.isMerge ? '<span class="badge badge-merge">MERGE</span>' : '',
      ]
        .filter(Boolean)
        .join(' ');
      return `<tr class="${isSelected ? 'selected-row' : ''}">
        <td class="mono">${escapeHtml(c.shortHash)}</td>
        <td>${escapeHtml(c.message || '(no message)')} ${refBadges}</td>
        <td class="mono">${escapeHtml(formatCompactTimestamp(c.timestampMs))}</td>
        <td>${c.fileCount}</td>
        <td>
          <button class="btn-sm" data-action="selectCommit" data-commit="${escapeHtml(c.hash)}">Inspect Diff</button>
        </td>
      </tr>`;
    })
    .join('\n');

  const historyHtml = `
    <div class="history-section">
      <div class="muted history-note">Unbounded <code>storage_v3</code> DAG browser (Fixes IntelliJ 20-commit cutoff &amp; blind diff). Showing ${historyCommits.length} commit(s).</div>
      <table class="data-table">
        <thead><tr><th>Hash</th><th>Message &amp; Refs</th><th>Time</th><th>Files</th><th>Diff</th></tr></thead>
        <tbody>${historyRows || '<tr><td colspan="5" class="muted">No commits recorded yet.</td></tr>'}</tbody>
      </table>
      ${
        historyHasMore
          ? '<div class="load-more-row"><button class="btn-secondary" data-action="loadMoreHistory">Load More Commits…</button></div>'
          : ''
      }
      ${renderDiffPanelSection(selectedCommitDiff)}
    </div>`;

  const tabClass = (tab: TaskPanelTab) => (activeTab === tab ? 'tab-btn active' : 'tab-btn');
  const paneClass = (tab: TaskPanelTab) => (activeTab === tab ? 'tab-pane active' : 'tab-pane');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${escapeHtml(nonce)}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(project.courseInfo.title)} — Stage ${stage.index}</title>
  <style>
    :root {
      color-scheme: light dark;
    }
    body {
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
      color: var(--vscode-editor-foreground);
      background: var(--vscode-editor-background);
      margin: 0;
      padding: 0;
      line-height: 1.55;
    }
    .header {
      position: sticky;
      top: 0;
      z-index: 10;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background));
      border-bottom: 1px solid var(--vscode-panel-border);
      padding: 12px 16px;
    }
    .header-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
    }
    .project-meta {
      font-size: 0.85em;
      color: var(--vscode-descriptionForeground);
    }
    h1.stage-title {
      margin: 2px 0 0;
      font-size: 1.25em;
      font-weight: 600;
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 10px;
    }
    button {
      font-family: inherit;
      font-size: 0.9em;
      border-radius: 3px;
      padding: 5px 11px;
      border: 1px solid transparent;
      cursor: pointer;
    }
    button:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .btn-primary {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
    }
    .btn-primary:hover:not(:disabled) {
      background: var(--vscode-button-hoverBackground);
    }
    .btn-secondary, .btn-sm {
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    .btn-secondary:hover:not(:disabled), .btn-sm:hover:not(:disabled) {
      background: var(--vscode-button-secondaryHoverBackground);
    }
    .btn-sm {
      padding: 3px 8px;
      font-size: 0.82em;
    }
    .tabs {
      display: flex;
      gap: 4px;
      margin-top: 12px;
      border-bottom: 1px solid var(--vscode-panel-border);
    }
    .tab-btn {
      background: transparent;
      color: var(--vscode-descriptionForeground);
      border: none;
      border-bottom: 2px solid transparent;
      border-radius: 0;
      padding: 6px 12px;
    }
    .tab-btn.active {
      color: var(--vscode-editor-foreground);
      border-bottom-color: var(--vscode-focusBorder);
      font-weight: 600;
    }
    .content {
      padding: 16px;
      max-width: 960px;
    }
    .tab-pane {
      display: none;
    }
    .tab-pane.active {
      display: block;
    }
    .badge {
      display: inline-block;
      padding: 1px 7px;
      border-radius: 10px;
      font-size: 0.78em;
      font-weight: 600;
      vertical-align: middle;
    }
    .badge-pass {
      background: color-mix(in srgb, var(--vscode-testing-iconPassed, #388a34) 22%, transparent);
      color: var(--vscode-testing-iconPassed, #388a34);
    }
    .badge-fail {
      background: color-mix(in srgb, var(--vscode-testing-iconFailed, #f14c4c) 22%, transparent);
      color: var(--vscode-testing-iconFailed, #f14c4c);
    }
    .badge-neutral {
      background: var(--vscode-badge-background);
      color: var(--vscode-badge-foreground);
    }
    .badge-merge {
      background: color-mix(in srgb, var(--vscode-charts-purple, #b180d7) 24%, transparent);
      color: var(--vscode-charts-purple, #b180d7);
    }
    .diff-deleted {
      background: color-mix(in srgb, var(--vscode-gitDecoration-deletedResourceForeground, #c74e39) 24%, transparent);
      color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39);
    }
    .diff-added {
      background: color-mix(in srgb, var(--vscode-gitDecoration-addedResourceForeground, #81b88b) 24%, transparent);
      color: var(--vscode-gitDecoration-addedResourceForeground, #81b88b);
    }
    .diff-modified {
      background: color-mix(in srgb, var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d) 24%, transparent);
      color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d);
    }
    .diff-unchanged {
      background: var(--vscode-badge-background);
      color: var(--vscode-descriptionForeground);
    }
    a {
      color: var(--vscode-textLink-foreground);
      text-decoration: none;
    }
    a:hover {
      text-decoration: underline;
    }
    pre, code {
      font-family: var(--vscode-editor-font-family, monospace);
      background: var(--vscode-textCodeBlock-background);
      border-radius: 3px;
    }
    code {
      padding: 1px 4px;
    }
    pre {
      padding: 10px 12px;
      overflow-x: auto;
      border: 1px solid var(--vscode-panel-border);
    }
    pre code {
      background: transparent;
      padding: 0;
    }
    .feedback-banner {
      border: 1px solid var(--vscode-panel-border);
      border-left-width: 4px;
      border-radius: 4px;
      padding: 10px 12px;
      margin-bottom: 16px;
    }
    .feedback-pass { border-left-color: var(--vscode-testing-iconPassed, #388a34); }
    .feedback-fail { border-left-color: var(--vscode-testing-iconFailed, #f14c4c); }
    .feedback-info { border-left-color: var(--vscode-focusBorder); }
    .feedback-title { font-weight: 600; margin-bottom: 6px; }
    .feedback-body { margin: 0; white-space: pre-wrap; }
    .expected-actual {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 10px;
      margin-top: 8px;
    }
    .topic-list {
      list-style: none;
      padding: 0;
      margin: 0;
    }
    .topic-list li {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 8px 10px;
      border-bottom: 1px solid var(--vscode-panel-border);
      gap: 12px;
    }
    .data-table {
      width: 100%;
      border-collapse: collapse;
      margin-top: 8px;
      font-size: 0.92em;
    }
    .data-table th, .data-table td {
      text-align: left;
      padding: 7px 8px;
      border-bottom: 1px solid var(--vscode-panel-border);
      vertical-align: middle;
    }
    .data-table th {
      color: var(--vscode-descriptionForeground);
      font-weight: 600;
    }
    .selected-row {
      background: var(--vscode-list-activeSelectionBackground, rgba(128, 128, 128, 0.16));
    }
    .mono {
      font-family: var(--vscode-editor-font-family, monospace);
    }
    .muted {
      color: var(--vscode-descriptionForeground);
    }
    .diff-box {
      margin-top: 16px;
      padding: 12px;
      border: 1px solid var(--vscode-panel-border);
      border-radius: 4px;
    }
    .diff-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      flex-wrap: wrap;
    }
    .diff-summary {
      margin-top: 4px;
      font-size: 0.88em;
      color: var(--vscode-descriptionForeground);
    }
    .actions-cell {
      white-space: nowrap;
      display: flex;
      gap: 6px;
    }
    .load-more-row {
      margin-top: 10px;
      text-align: center;
    }
    .history-note {
      margin-bottom: 6px;
      font-size: 0.9em;
    }
    .task-html img {
      max-width: 100%;
      height: auto;
    }
    .submissions-toolbar {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      margin-bottom: 10px;
    }
    .empty-state {
      padding: 20px;
      text-align: center;
      border: 1px dashed var(--vscode-panel-border);
      border-radius: 4px;
    }
  </style>
</head>
<body>
  <header class="header">
    <div class="header-top">
      <div>
        <div class="project-meta">${escapeHtml(project.courseInfo.title)} · ${escapeHtml(project.languageSpec.displayName)} · Stage ${stage.index} of ${totalStages}</div>
        <h1 class="stage-title">${escapeHtml(stage.title)} ${renderStatusBadge(stage.taskInfo.status)}</h1>
      </div>
    </div>
    <div class="toolbar">
      <button class="btn-primary" data-action="check">▶ Check</button>
      <button class="btn-secondary" data-action="submit">☁ Submit</button>
      <button class="btn-secondary" data-action="prevStage" ${hasPrev ? '' : 'disabled'}>← Prev</button>
      <button class="btn-secondary" data-action="nextStage" ${hasNext ? '' : 'disabled'}>Next →</button>
      ${showLatestStageBtn ? `<button class="btn-secondary" data-action="jumpToLatestStage">⏭ Latest Stage (${escapeHtml(String(latestActiveStage))})</button>` : ''}
      <button class="btn-secondary" data-action="sync">↻ Sync</button>
    </div>
    <nav class="tabs" role="tablist">
      <button class="${tabClass('description')}" data-tab="description" role="tab">Description</button>
      <button class="${tabClass('topics')}" data-tab="topics" role="tab">Topics (${topics.length})</button>
      <button class="${tabClass('submissions')}" data-tab="submissions" role="tab">Submissions (${submissions.length})</button>
      <button class="${tabClass('history')}" data-tab="history" role="tab">History (${historyCommits.length}${historyHasMore ? '+' : ''})</button>
    </nav>
  </header>

  <main class="content">
    <section class="${paneClass('description')}" data-pane="description">
      ${feedbackHtml}
      <article class="task-html">${sanitizedDescription}</article>
    </section>

    <section class="${paneClass('topics')}" data-pane="topics">
      ${topicsHtml}
    </section>

    <section class="${paneClass('submissions')}" data-pane="submissions">
      ${submissionsHtml}
    </section>

    <section class="${paneClass('history')}" data-pane="history">
      ${historyHtml}
    </section>
  </main>

  <script nonce="${escapeHtml(nonce)}">
    (function () {
      const vscode = acquireVsCodeApi();

      function activateTab(tabName) {
        document.querySelectorAll('.tab-btn').forEach((btn) => {
          btn.classList.toggle('active', btn.dataset.tab === tabName);
        });
        document.querySelectorAll('.tab-pane').forEach((pane) => {
          pane.classList.toggle('active', pane.dataset.pane === tabName);
        });
        vscode.postMessage({ type: 'switchTab', tab: tabName });
      }

      document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest('button, a') : null;
        if (!target) return;

        if (target.matches('button[data-tab]')) {
          activateTab(target.dataset.tab);
          return;
        }

        if (target.matches('a[href]')) {
          const href = target.getAttribute('data-external') || target.getAttribute('href') || '';
          if (/^https?:\\/\\//i.test(href)) {
            event.preventDefault();
            vscode.postMessage({ type: 'openExternal', url: href });
          }
          return;
        }

        if (target.matches('button[data-action]')) {
          const action = target.dataset.action;
          if (action === 'selectCommit') {
            vscode.postMessage({ type: 'selectCommit', commitHash: target.dataset.commit || '' });
          } else if (action === 'diffFile') {
            vscode.postMessage({ type: 'diffFile', commitHash: target.dataset.commit || '', path: target.dataset.path || '' });
          } else if (action === 'restoreFile') {
            vscode.postMessage({ type: 'restoreFile', commitHash: target.dataset.commit || '', path: target.dataset.path || '' });
          } else if (action === 'restoreCommit') {
            vscode.postMessage({ type: 'restoreCommit', commitHash: target.dataset.commit || '' });
          } else if (action === 'viewSubmission') {
            vscode.postMessage({ type: 'viewSubmission', submissionId: Number(target.dataset.submissionId || '0') });
          } else if (action === 'pullSubmission') {
            vscode.postMessage({ type: 'pullSubmission', submissionId: Number(target.dataset.submissionId || '0') });
          } else if (action === 'pullLatestSubmission') {
            vscode.postMessage({ type: 'pullSubmission' });
          } else {
            vscode.postMessage({ type: action });
          }
        }
      });
    })();
  </script>
</body>
</html>`;
}

export class HyperskillTaskPanel {
  static readonly viewType = 'hyperskill.taskPanel';

  private panel: vscode.WebviewPanel | null = null;
  private activeTab: TaskPanelTab = 'description';
  private selectedCommitHash: string | null = null;

  constructor(
    private readonly vscodeApi: typeof vscode,
    private readonly onMessage: (msg: TaskPanelInboundMessage) => Promise<void> | void,
  ) {}

  getActiveTab(): TaskPanelTab {
    return this.activeTab;
  }

  setActiveTab(tab: TaskPanelTab): void {
    this.activeTab = tab;
  }

  getSelectedCommitHash(): string | null {
    return this.selectedCommitHash;
  }

  setSelectedCommitHash(commitHash: string | null): void {
    this.selectedCommitHash = commitHash;
  }

  isOpen(): boolean {
    return this.panel !== null;
  }

  show(data: TaskPanelData): void {
    if (!this.panel) {
      this.panel = this.vscodeApi.window.createWebviewPanel(
        HyperskillTaskPanel.viewType,
        `Hyperskill: Stage ${data.stage.index}`,
        this.vscodeApi.ViewColumn.Beside,
        {
          enableScripts: true,
          retainContextWhenHidden: true,
          localResourceRoots: [],
        },
      );

      this.panel.onDidDispose(() => {
        this.panel = null;
      });

      this.panel.webview.onDidReceiveMessage((raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const msg = raw as TaskPanelInboundMessage;
        if (msg.type === 'switchTab') {
          this.activeTab = msg.tab;
          return;
        }
        if (msg.type === 'selectCommit') {
          this.selectedCommitHash = msg.commitHash;
        }
        void this.onMessage(msg);
      });
    } else {
      this.panel.reveal(undefined, true);
    }

    this.update(data);
  }

  update(data: TaskPanelData): void {
    if (!this.panel) return;
    this.panel.title = `Stage ${data.stage.index}/${data.project.stages.length}: ${data.stage.title}`;
    this.panel.webview.html = renderTaskPanelHtml(data, {
      activeTab: this.activeTab,
    });
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = null;
  }
}
