import type * as vscode from 'vscode';
import {
  extractSubmissionFeedbackMessage,
  type HyperskillApiClient,
  type LoadedProject,
  type StepikBasedSubmission,
} from '@hyperskill-anywhere/core';
import type { ViewSubmissionCommandArg } from '../types';

export interface ExtractedSubmissionFile {
  name: string;
  text: string;
  isVisible: boolean;
}

export type SubmissionTreeNode =
  | { kind: 'submission'; submission: StepikBasedSubmission; files: ExtractedSubmissionFile[] }
  | { kind: 'action'; label: string; description?: string; command: string; icon: string }
  | { kind: 'info'; label: string; description?: string };

/**
 * Extracts viewable code/solution files from any StepikBasedSubmission reply payload.
 */
export function extractSubmissionFiles(submission: StepikBasedSubmission): ExtractedSubmissionFile[] {
  const reply = submission.reply;
  if (!reply || typeof reply !== 'object') {
    return [];
  }

  // EduTask / RemoteEduTask solution array
  const solution = (reply as { solution?: unknown }).solution;
  if (Array.isArray(solution)) {
    const out: ExtractedSubmissionFile[] = [];
    for (const raw of solution) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as { name?: unknown; text?: unknown; is_visible?: unknown };
      if (typeof entry.name === 'string' && typeof entry.text === 'string') {
        out.push({
          name: entry.name,
          text: entry.text,
          isVisible: entry.is_visible !== false,
        });
      }
    }
    if (out.length > 0) return out;
  }

  // CodeTask single code payload
  const code = (reply as { code?: unknown; language?: unknown }).code;
  if (typeof code === 'string') {
    const lang = typeof (reply as { language?: unknown }).language === 'string'
      ? String((reply as { language?: unknown }).language).toLowerCase()
      : 'txt';
    const ext = langToExtension(lang);
    return [{ name: `solution.${ext}`, text: code, isVisible: true }];
  }

  // SQL quiz
  const solveSql = (reply as { solve_sql?: unknown }).solve_sql;
  if (typeof solveSql === 'string') {
    return [{ name: 'query.sql', text: solveSql, isVisible: true }];
  }

  return [
    {
      name: `submission-${submission.id}.json`,
      text: `${JSON.stringify(reply, null, 2)}\n`,
      isVisible: true,
    },
  ];
}

function langToExtension(lang: string): string {
  if (lang.startsWith('java')) return 'java';
  if (lang.startsWith('kotlin')) return 'kt';
  if (lang.startsWith('python')) return 'py';
  if (lang.startsWith('javascript') || lang === 'js') return 'js';
  if (lang.startsWith('typescript') || lang === 'ts') return 'ts';
  if (lang.startsWith('rust')) return 'rs';
  if (lang.startsWith('go')) return 'go';
  if (lang.startsWith('cpp') || lang.startsWith('c++')) return 'cpp';
  if (lang.startsWith('csharp') || lang.startsWith('unity')) return 'cs';
  if (lang.startsWith('scala')) return 'scala';
  if (lang.startsWith('shell') || lang.startsWith('bash')) return 'sh';
  if (lang.startsWith('php')) return 'php';
  return 'txt';
}

function formatSubmissionTime(iso?: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + 'Z';
}

export class SubmissionsTreeProvider implements vscode.TreeDataProvider<SubmissionTreeNode> {
  private readonly onDidChangeEmitter: vscode.EventEmitter<SubmissionTreeNode | undefined | null | void>;
  readonly onDidChangeTreeData: vscode.Event<SubmissionTreeNode | undefined | null | void>;

  private submissions: StepikBasedSubmission[] = [];
  private loadedStepId: number | null = null;
  private cachedUserId: number | null = null;
  private lastError: string | null = null;
  private authenticated = false;

  constructor(
    private readonly vscodeApi: typeof vscode,
    private readonly getProject: () => LoadedProject | null,
    private readonly getApi: () => HyperskillApiClient,
  ) {
    this.onDidChangeEmitter = new vscodeApi.EventEmitter<SubmissionTreeNode | undefined | null | void>();
    this.onDidChangeTreeData = this.onDidChangeEmitter.event;
  }

  getCachedSubmissions(): StepikBasedSubmission[] {
    return [...this.submissions];
  }

  isAuthenticated(): boolean {
    return this.authenticated;
  }

  refresh(): void {
    this.loadedStepId = null;
    this.lastError = null;
    this.onDidChangeEmitter.fire();
  }

  clearAuthCache(): void {
    this.cachedUserId = null;
    this.authenticated = false;
    this.submissions = [];
    this.loadedStepId = null;
    this.onDidChangeEmitter.fire();
  }

  dispose(): void {
    this.onDidChangeEmitter.dispose();
  }

  async fetchSubmissionsForActiveStage(force = false): Promise<StepikBasedSubmission[]> {
    const project = this.getProject();
    if (!project) {
      this.submissions = [];
      this.loadedStepId = null;
      return [];
    }
    const stage = project.stages[project.currentStageIndex - 1];
    if (!stage || stage.stepId <= 0) {
      this.submissions = [];
      this.loadedStepId = null;
      return [];
    }
    if (!force && this.loadedStepId === stage.stepId && this.lastError === null) {
      return this.getCachedSubmissions();
    }

    const api = this.getApi();
    const creds = await api.auth.store.loadCredentials();
    if (!creds) {
      this.authenticated = false;
      this.cachedUserId = null;
      this.submissions = [];
      this.loadedStepId = stage.stepId;
      this.lastError = null;
      return [];
    }

    this.authenticated = true;
    try {
      let userId = creds.user?.id ?? this.cachedUserId;
      if (!userId) {
        const profile = await api.getCurrentProfile();
        userId = profile.id;
      }
      this.cachedUserId = userId;
      const items = await api.getSubmissions(userId, stage.stepId, 50);
      this.submissions = items;
      this.loadedStepId = stage.stepId;
      this.lastError = null;
      return this.getCachedSubmissions();
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.submissions = [];
      this.loadedStepId = stage.stepId;
      return [];
    }
  }

  async getChildren(element?: SubmissionTreeNode): Promise<SubmissionTreeNode[]> {
    if (element) return [];
    const project = this.getProject();
    if (!project) return [];

    await this.fetchSubmissionsForActiveStage(false);

    if (!this.authenticated) {
      return [
        {
          kind: 'action',
          label: 'Sign in to view remote submissions',
          description: 'Hyperskill: Login',
          command: 'hyperskill.login',
          icon: 'sign-in',
        },
      ];
    }

    if (this.lastError) {
      return [
        {
          kind: 'info',
          label: 'Unable to fetch submissions',
          description: this.lastError,
        },
      ];
    }

    if (this.submissions.length === 0) {
      return [
        {
          kind: 'info',
          label: 'No remote submissions for this stage yet',
          description: 'Use Pull Submission in toolbar to pull from an earlier stage',
        },
      ];
    }

    return this.submissions.map((submission) => ({
      kind: 'submission',
      submission,
      files: extractSubmissionFiles(submission),
    }));
  }

  getTreeItem(element: SubmissionTreeNode): vscode.TreeItem {
    if (element.kind === 'action') {
      const item = new this.vscodeApi.TreeItem(
        element.label,
        this.vscodeApi.TreeItemCollapsibleState.None,
      );
      item.description = element.description;
      item.iconPath = new this.vscodeApi.ThemeIcon(element.icon);
      item.command = { command: element.command, title: element.label };
      item.contextValue = 'submissionAction';
      return item;
    }

    if (element.kind === 'info') {
      const item = new this.vscodeApi.TreeItem(
        element.label,
        this.vscodeApi.TreeItemCollapsibleState.None,
      );
      item.description = element.description;
      item.iconPath = new this.vscodeApi.ThemeIcon('info');
      item.contextValue = 'submissionInfo';
      return item;
    }

    const { submission, files } = element;
    const status = submission.status ?? 'unknown';
    const item = new this.vscodeApi.TreeItem(
      `#${submission.id} — ${status}`,
      this.vscodeApi.TreeItemCollapsibleState.None,
    );

    const feedback = extractSubmissionFeedbackMessage(submission);
    const firstLineFeedback = feedback.split(/\r?\n/)[0]?.slice(0, 80) ?? '';
    const timeStr = formatSubmissionTime(submission.time);
    item.description = [
      timeStr,
      `${files.length} file${files.length === 1 ? '' : 's'}`,
      firstLineFeedback,
    ]
      .filter(Boolean)
      .join(' · ');

    if (status === 'correct') {
      item.iconPath = new this.vscodeApi.ThemeIcon(
        'pass-filled',
        new this.vscodeApi.ThemeColor('testing.iconPassed'),
      );
    } else if (status === 'wrong') {
      item.iconPath = new this.vscodeApi.ThemeIcon(
        'error',
        new this.vscodeApi.ThemeColor('testing.iconFailed'),
      );
    } else if (status === 'rejected') {
      item.iconPath = new this.vscodeApi.ThemeIcon(
        'warning',
        new this.vscodeApi.ThemeColor('problemsWarningIcon.foreground'),
      );
    } else if (status === 'evaluation') {
      item.iconPath = new this.vscodeApi.ThemeIcon('sync~spin');
    } else {
      item.iconPath = new this.vscodeApi.ThemeIcon('circle-outline');
    }

    const md = new this.vscodeApi.MarkdownString(
      [
        `**Submission #${submission.id}** (\`${status}\`)`,
        timeStr ? `- Submitted: \`${timeStr}\`` : '',
        `- Files: ${files.map((f) => `\`${f.name}\``).join(', ') || '*(none)*'}`,
        feedback ? `- Feedback: ${feedback.slice(0, 300)}` : '',
        '- Use inline Pull Submission icon to apply visible files to workspace (backs up current files in History first).',
      ]
        .filter(Boolean)
        .join('\n'),
    );
    md.isTrusted = false;
    item.tooltip = md;
    item.contextValue = 'submissionItem';

    const cmdArg: ViewSubmissionCommandArg = { submission };
    item.command = {
      command: 'hyperskill.viewSubmission',
      title: 'View Submission',
      arguments: [cmdArg],
    };

    return item;
  }
}
