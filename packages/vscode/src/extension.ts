import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  AuthManager,
  autoSaveCurrentStage,
  checkAndSubmitStage,
  diffWorkspaceAgainstCommit,
  findProjectRoot,
  getLatestActiveStageIndex,
  HyperskillApiClient,
  isNonPropagatableFile,
  loadProject,
  NoRemoteSubmissionsError,
  normalizeRelPath,
  parseProjectIdOrUrl,
  pullSubmissionFromRemote,
  readTaskWorkspaceFiles,
  restoreFromCommit,
  scaffoldProjectFromApi,
  switchStage,
  syncProjectWithRemote,
  type CommandExecutor,
  type ConflictStrategy,
  type LoadedProject,
  type SnapshotDiffItem,
  type StepikBasedSubmission,
} from '@hyperskill-anywhere/core';
import { applyCompilerDiagnostics } from './diagnostics';
import {
  HistoryTreeProvider,
  type HistoryTreeNode,
} from './providers/historyTreeProvider';
import {
  createSnapshotUri,
  SNAPSHOT_SCHEME,
  SnapshotContentProvider,
  SUBMISSION_SCHEME,
  SubmissionContentProvider,
} from './providers/snapshotContentProvider';
import {
  StagesTreeProvider,
  type StageTreeNode,
} from './providers/stagesTreeProvider';
import {
  extractSubmissionFiles,
  SubmissionsTreeProvider,
  type SubmissionTreeNode,
} from './providers/submissionsTreeProvider';
import type {
  ConflictSetting,
  DiffCommitFileCommandArg,
  ExtensionConfig,
  PullSubmissionCommandArg,
  RestoreCommitCommandArg,
  RestoreFileCommandArg,
  SwitchStageCommandArg,
  TaskPanelData,
  ViewSubmissionCommandArg,
} from './types';
import { HyperskillTaskPanel, type TaskPanelInboundMessage } from './webview/taskPanel';

const EXTENSION_URI_PUBLISHER_NAME = 'chouwzi.hyperskill-anywhere';
const AUTOSAVE_DEBOUNCE_MS = 1000;

export interface ControllerDependencies {
  auth?: AuthManager;
  api?: HyperskillApiClient;
  commandExecutor?: CommandExecutor;
}

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const rel = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export class HyperskillController implements vscode.Disposable {
  private readonly auth: AuthManager;
  private readonly api: HyperskillApiClient;
  private readonly commandExecutor?: CommandExecutor;
  private readonly output: vscode.OutputChannel;
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly stagesProvider: StagesTreeProvider;
  private readonly historyProvider: HistoryTreeProvider;
  private readonly submissionsProvider: SubmissionsTreeProvider;
  private readonly snapshotContentProvider: SnapshotContentProvider;
  private readonly submissionContentProvider: SubmissionContentProvider;
  private readonly taskPanel: HyperskillTaskPanel;
  private readonly disposables: vscode.Disposable[] = [];

  private project: LoadedProject | null = null;
  private autoSaveTimer: NodeJS.Timeout | null = null;
  private busyMutatingFiles = false;
  private commandsRegistered = false;

  constructor(
    private readonly vscodeApi: typeof vscode,
    deps: ControllerDependencies = {},
  ) {
    this.auth = deps.auth ?? new AuthManager();
    this.api = deps.api ?? new HyperskillApiClient({ auth: this.auth });
    this.commandExecutor = deps.commandExecutor;
    this.output = this.vscodeApi.window.createOutputChannel('Hyperskill');
    this.diagnostics = this.vscodeApi.languages.createDiagnosticCollection('hyperskill');
    this.statusBar = this.vscodeApi.window.createStatusBarItem(
      this.vscodeApi.StatusBarAlignment.Left,
      100,
    );

    this.stagesProvider = new StagesTreeProvider(this.vscodeApi, () => this.project);
    this.historyProvider = new HistoryTreeProvider(
      this.vscodeApi,
      () => this.project,
      () => this.getConfig().historyPageSize,
    );
    this.submissionsProvider = new SubmissionsTreeProvider(
      this.vscodeApi,
      () => this.project,
      () => this.api,
    );
    this.snapshotContentProvider = new SnapshotContentProvider(this.vscodeApi, () => this.project);
    this.submissionContentProvider = new SubmissionContentProvider(this.vscodeApi);
    this.taskPanel = new HyperskillTaskPanel(this.vscodeApi, (msg) => this.handleWebviewMessage(msg));

    this.disposables.push(
      this.output,
      this.diagnostics,
      this.statusBar,
      this.stagesProvider,
      this.historyProvider,
      this.submissionsProvider,
      this.snapshotContentProvider,
      this.submissionContentProvider,
      this.taskPanel,
    );
  }

  getProject(): LoadedProject | null {
    return this.project;
  }

  getConfig(): ExtensionConfig {
    const cfg = this.vscodeApi.workspace.getConfiguration('hyperskill');
    const rawStrategy = cfg.get<string>('defaultConflictStrategy', 'prompt');
    const defaultConflictStrategy: ConflictSetting =
      rawStrategy === 'keep' || rawStrategy === 'replace' || rawStrategy === 'merge'
        ? rawStrategy
        : 'prompt';
    const rawPageSize = cfg.get<number>('historyPageSize', 50);
    const historyPageSize = Math.min(Math.max(10, Number(rawPageSize) || 50), 200);
    return {
      autoSaveSnapshot: cfg.get<boolean>('autoSaveSnapshot', true),
      autoSubmitOnPass: cfg.get<boolean>('autoSubmitOnPass', false),
      defaultConflictStrategy,
      historyPageSize,
    };
  }

  register(context: vscode.ExtensionContext): void {
    // Register virtual content providers
    this.disposables.push(
      this.vscodeApi.workspace.registerTextDocumentContentProvider(
        SNAPSHOT_SCHEME,
        this.snapshotContentProvider,
      ),
      this.vscodeApi.workspace.registerTextDocumentContentProvider(
        SUBMISSION_SCHEME,
        this.submissionContentProvider,
      ),
    );

    // Register TreeViews
    this.disposables.push(
      this.vscodeApi.window.registerTreeDataProvider('hyperskill.stages', this.stagesProvider),
      this.vscodeApi.window.registerTreeDataProvider('hyperskill.history', this.historyProvider),
      this.vscodeApi.window.registerTreeDataProvider(
        'hyperskill.submissions',
        this.submissionsProvider,
      ),
    );

    // Register commands
    const registerCmd = (id: string, handler: (...args: unknown[]) => unknown) => {
      this.disposables.push(this.vscodeApi.commands.registerCommand(id, handler));
    };

    registerCmd('hyperskill.login', () => this.cmdLogin());
    registerCmd('hyperskill.logout', () => this.cmdLogout());
    registerCmd('hyperskill.openProject', (projectArg?: unknown) =>
      this.cmdOpenProject(typeof projectArg === 'string' ? projectArg : undefined),
    );
    registerCmd('hyperskill.openTaskPanel', () => this.cmdOpenTaskPanel());
    registerCmd('hyperskill.check', () => this.cmdCheck(false));
    registerCmd('hyperskill.submit', () => this.cmdCheck(true));
    registerCmd('hyperskill.nextStage', () => this.cmdStepStage(1));
    registerCmd('hyperskill.prevStage', () => this.cmdStepStage(-1));
    registerCmd('hyperskill.switchStage', (arg?: unknown) => this.cmdSwitchStage(arg));
    registerCmd('hyperskill.jumpToLatestStage', () => this.cmdJumpToLatestStage());
    registerCmd('hyperskill.refresh', () => this.cmdRefresh());
    registerCmd('hyperskill.sync', () => this.cmdSync());
    registerCmd('hyperskill.loadMoreHistory', () => this.cmdLoadMoreHistory());
    registerCmd('hyperskill.diffCommitFile', (arg?: unknown) => this.cmdDiffCommitFile(arg));
    registerCmd('hyperskill.restoreFile', (arg?: unknown) => this.cmdRestoreFile(arg));
    registerCmd('hyperskill.restoreCommit', (arg?: unknown) => this.cmdRestoreCommit(arg));
    registerCmd('hyperskill.viewSubmission', (arg?: unknown) => this.cmdViewSubmission(arg));
    registerCmd('hyperskill.pullSubmission', (arg?: unknown) => this.cmdPullSubmission(arg));
    this.commandsRegistered = true;

    // Register URI handler (vscode://chouwzi.hyperskill-anywhere/...)
    if (typeof this.vscodeApi.window.registerUriHandler === 'function') {
      this.disposables.push(
        this.vscodeApi.window.registerUriHandler({
          handleUri: (uri: vscode.Uri) => this.handleExternalUri(uri),
        }),
      );
    }

    // Watch saves inside task/ for debounced storage_v3 auto-save snapshots
    this.disposables.push(
      this.vscodeApi.workspace.onDidSaveTextDocument((doc) => {
        this.onDocumentSaved(doc);
      }),
      this.vscodeApi.workspace.onDidChangeWorkspaceFolders(() => {
        void this.detectAndLoadProject();
      }),
    );

    context.subscriptions.push(this);

    // Initial workspace discovery
    void this.detectAndLoadProject();
  }

  dispose(): void {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // Ignore disposal errors
      }
    }
  }

  private log(line: string): void {
    const stamp = new Date().toISOString().slice(11, 19);
    this.output.appendLine(`[${stamp}] ${line}`);
  }

  async detectAndLoadProject(): Promise<LoadedProject | null> {
    const candidates: string[] = [];
    for (const folder of this.vscodeApi.workspace.workspaceFolders ?? []) {
      candidates.push(folder.uri.fsPath);
    }
    const activeUri = this.vscodeApi.window.activeTextEditor?.document.uri;
    if (activeUri?.scheme === 'file') {
      candidates.push(path.dirname(activeUri.fsPath));
    }

    let foundRoot: string | null = null;
    for (const dir of candidates) {
      foundRoot = await findProjectRoot(dir);
      if (foundRoot) break;
    }

    if (!foundRoot) {
      this.project = null;
      await this.vscodeApi.commands.executeCommand('setContext', 'hyperskill.hasProject', false);
      this.updateStatusBar();
      this.refreshAllViews();
      return null;
    }

    try {
      this.project = await loadProject(foundRoot);
      await this.vscodeApi.commands.executeCommand('setContext', 'hyperskill.hasProject', true);
      this.log(
        `Loaded project "${this.project.courseInfo.title}" (${this.project.languageSpec.displayName}), Stage ${this.project.currentStageIndex}/${this.project.stages.length}`,
      );
    } catch (err) {
      this.project = null;
      await this.vscodeApi.commands.executeCommand('setContext', 'hyperskill.hasProject', false);
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Failed to load Hyperskill project: ${msg}`);
    }

    this.updateStatusBar();
    this.refreshAllViews();
    await this.refreshTaskPanelIfOpen();
    return this.project;
  }

  private async reloadCurrentProject(): Promise<LoadedProject | null> {
    if (!this.project) {
      return this.detectAndLoadProject();
    }
    try {
      this.project = await loadProject(this.project.projectRoot);
    } catch {
      return this.detectAndLoadProject();
    }
    this.updateStatusBar();
    this.refreshAllViews();
    await this.refreshTaskPanelIfOpen();
    return this.project;
  }

  private updateStatusBar(): void {
    if (!this.project) {
      this.statusBar.text = '$(book) Hyperskill';
      this.statusBar.tooltip = 'Open a Hyperskill project';
      this.statusBar.command = 'hyperskill.openProject';
      this.statusBar.show();
      return;
    }

    const stage = this.project.stages[this.project.currentStageIndex - 1];
    const total = this.project.stages.length;
    const icon =
      stage?.taskInfo.status === 'Solved'
        ? '$(pass-filled)'
        : stage?.taskInfo.status === 'Failed'
          ? '$(error)'
          : '$(book)';
    this.statusBar.text = `${icon} Hyperskill: Stage ${this.project.currentStageIndex}/${total}`;
    this.statusBar.tooltip = `${this.project.courseInfo.title}\nStage ${this.project.currentStageIndex}/${total}: ${stage?.title ?? ''}\nClick to open Task Panel`;
    this.statusBar.command = 'hyperskill.openTaskPanel';
    this.statusBar.show();
  }

  private refreshAllViews(): void {
    this.stagesProvider.refresh();
    this.historyProvider.refresh();
    this.submissionsProvider.refresh();
  }

  private onDocumentSaved(doc: vscode.TextDocument): void {
    if (!this.project || this.busyMutatingFiles) return;
    if (doc.uri.scheme !== 'file') return;
    if (!this.getConfig().autoSaveSnapshot) return;
    if (!isPathInsideDir(doc.uri.fsPath, this.project.taskDirPath)) return;

    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
    }
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      void this.performAutoSaveSnapshot();
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  private async performAutoSaveSnapshot(): Promise<void> {
    if (!this.project || this.busyMutatingFiles) return;
    try {
      const res = await autoSaveCurrentStage(this.project);
      if (res.saved && res.commitHash) {
        this.log(`Auto-saved storage_v3 snapshot ${res.commitHash.slice(0, 7)}`);
        this.historyProvider.refresh();
        await this.refreshTaskPanelIfOpen();
      } else {
        this.historyProvider.clearDiffCache();
      }
    } catch (err) {
      this.log(`Auto-save snapshot skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async saveDirtyTaskDocuments(): Promise<void> {
    if (!this.project) return;
    for (const doc of this.vscodeApi.workspace.textDocuments) {
      if (
        doc.isDirty &&
        doc.uri.scheme === 'file' &&
        isPathInsideDir(doc.uri.fsPath, this.project.taskDirPath)
      ) {
        await doc.save();
      }
    }
  }

  private async ensureProjectLoaded(): Promise<LoadedProject | null> {
    if (this.project) return this.project;
    const detected = await this.detectAndLoadProject();
    if (!detected) {
      const action = await this.vscodeApi.window.showWarningMessage(
        'No Hyperskill project (course-info.yaml) found in this workspace.',
        'Open Project',
      );
      if (action === 'Open Project') {
        await this.cmdOpenProject();
      }
    }
    return this.project;
  }

  // ==================== Auth Commands ====================

  async cmdLogin(): Promise<void> {
    const pick = await this.vscodeApi.window.showQuickPick(
      [
        {
          label: '$(globe) Browser Login (Loopback OAuth)',
          description: 'Recommended on desktop (127.0.0.1:63342..63362)',
          mode: 'loopback' as const,
        },
        {
          label: '$(key) Manual Code / Redirect URL Paste',
          description: 'Works over SSH, WSL, containers, or headless browsers',
          mode: 'manual' as const,
        },
        {
          label: '$(lock) Import Access Token',
          description: 'Authenticate using an existing Hyperskill Bearer token',
          mode: 'token' as const,
        },
      ],
      {
        title: 'Sign In to Hyperskill',
        placeHolder: 'Choose authentication method',
      },
    );

    if (!pick) return;

    try {
      if (pick.mode === 'loopback') {
        const creds = await this.vscodeApi.window.withProgress(
          {
            location: this.vscodeApi.ProgressLocation.Notification,
            title: 'Waiting for Hyperskill OAuth authorization in browser…',
            cancellable: true,
          },
          async (_progress, token) => {
            const loginPromise = this.auth.loginWithLoopback({
              openBrowser: false,
              onAuthUrl: (authUrl) => {
                this.log('Opening Hyperskill OAuth authorization URL in default browser.');
                void this.vscodeApi.env.openExternal(this.vscodeApi.Uri.parse(authUrl));
              },
            });
            return new Promise<Awaited<typeof loginPromise>>((resolve, reject) => {
              const sub = token.onCancellationRequested(() => {
                reject(new Error('Login cancelled by user'));
              });
              loginPromise.then(
                (val) => {
                  sub.dispose();
                  resolve(val);
                },
                (err) => {
                  sub.dispose();
                  reject(err);
                },
              );
            });
          },
        );
        const name = creds.user?.fullname || creds.user?.username || `User #${creds.user?.id ?? ''}`;
        this.log(`Signed in to Hyperskill as ${name}`);
        this.submissionsProvider.refresh();
        await this.refreshTaskPanelIfOpen();
        void this.vscodeApi.window.showInformationMessage(`Hyperskill: Signed in as ${name}`);
        return;
      }

      if (pick.mode === 'manual') {
        const pending = await this.auth.startManualLogin();
        await this.vscodeApi.env.clipboard.writeText(pending.authUrl);
        void this.vscodeApi.env.openExternal(this.vscodeApi.Uri.parse(pending.authUrl));

        const pasted = await this.vscodeApi.window.showInputBox({
          title: 'Hyperskill Manual OAuth Login',
          prompt:
            'Authorize in your browser (URL also copied to clipboard), then paste the final redirect URL (http://127.0.0.1:63342/api/hyperskill/oauth?code=...) or raw code.',
          placeHolder: 'http://127.0.0.1:63342/api/hyperskill/oauth?code=...&state=...',
          ignoreFocusOut: true,
        });
        if (!pasted) return;

        const creds = await this.auth.completeManualLogin(pasted);
        const name = creds.user?.fullname || creds.user?.username || `User #${creds.user?.id ?? ''}`;
        this.log(`Signed in to Hyperskill (manual OAuth) as ${name}`);
        this.submissionsProvider.refresh();
        await this.refreshTaskPanelIfOpen();
        void this.vscodeApi.window.showInformationMessage(`Hyperskill: Signed in as ${name}`);
        return;
      }

      const tokenInput = await this.vscodeApi.window.showInputBox({
        title: 'Import Hyperskill Access Token',
        prompt: 'Paste your Hyperskill OAuth access token',
        password: true,
        ignoreFocusOut: true,
      });
      if (!tokenInput) return;

      const creds = await this.auth.loginWithToken({ accessToken: tokenInput });
      const name = creds.user?.fullname || creds.user?.username || `User #${creds.user?.id ?? ''}`;
      this.log(`Signed in to Hyperskill (imported token) as ${name}`);
      this.submissionsProvider.refresh();
      await this.refreshTaskPanelIfOpen();
      void this.vscodeApi.window.showInformationMessage(`Hyperskill: Signed in as ${name}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Login failed: ${msg}`);
      void this.vscodeApi.window.showErrorMessage(`Hyperskill login failed: ${msg}`);
    }
  }

  async cmdLogout(): Promise<void> {
    await this.auth.logout();
    this.submissionsProvider.clearAuthCache();
    await this.refreshTaskPanelIfOpen();
    this.log('Signed out from Hyperskill.');
    void this.vscodeApi.window.showInformationMessage('Hyperskill: Signed out.');
  }

  // ==================== Project Open / Refresh / Sync ====================

  async cmdOpenProject(initialProjectInput?: string, initialStage?: number): Promise<void> {
    const projectInput =
      initialProjectInput ??
      (await this.vscodeApi.window.showInputBox({
        title: 'Open Hyperskill Project',
        prompt: 'Enter a Hyperskill Project ID (e.g. 125) or project URL',
        placeHolder: 'https://hyperskill.org/projects/125 or 125',
        ignoreFocusOut: true,
      }));
    if (!projectInput) return;

    let parsed: { projectId: number; stageId?: number };
    try {
      parsed = parseProjectIdOrUrl(projectInput);
    } catch (err) {
      void this.vscodeApi.window.showErrorMessage(err instanceof Error ? err.message : String(err));
      return;
    }

    const folderSelection = await this.vscodeApi.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Select Parent Folder for Project',
    });
    if (!folderSelection || folderSelection.length === 0) return;

    const parentDir = folderSelection[0].fsPath;

    try {
      const result = await this.vscodeApi.window.withProgress(
        {
          location: this.vscodeApi.ProgressLocation.Notification,
          title: `Scaffolding Hyperskill project #${parsed.projectId}…`,
          cancellable: false,
        },
        async () => {
          const meta = await this.api.getProject(parsed.projectId);
          const safeName = meta.title.replace(/[<>:"/\\|?*]/g, '_').trim() || `hyperskill-${parsed.projectId}`;
          const targetDir = path.join(parentDir, safeName);
          return scaffoldProjectFromApi(this.api, projectInput, {
            targetDir,
            initialStage,
          });
        },
      );

      const submissionNote =
        result.loadedSubmissionId !== null
          ? ` Loaded server submission #${result.loadedSubmissionId} (${result.restoredFiles.length} file${result.restoredFiles.length === 1 ? '' : 's'}).`
          : '';
      this.log(
        `Scaffolded "${result.title}" (${result.language}, Stage ${result.currentStage}/${result.totalStages}) at ${result.projectDir}.${submissionNote}`,
      );
      const choice = await this.vscodeApi.window.showInformationMessage(
        `Hyperskill project "${result.title}" is ready at Stage ${result.currentStage}/${result.totalStages}.${submissionNote}`,
        'Open Folder',
      );
      if (choice === 'Open Folder') {
        await this.vscodeApi.commands.executeCommand(
          'vscode.openFolder',
          this.vscodeApi.Uri.file(result.projectDir),
          false,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Open project failed: ${msg}`);
      void this.vscodeApi.window.showErrorMessage(`Failed to open Hyperskill project: ${msg}`);
    }
  }

  async cmdRefresh(): Promise<void> {
    await this.reloadCurrentProject();
    this.log('Refreshed Hyperskill project state.');
  }

  async cmdSync(): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    const creds = await this.auth.store.loadCredentials();
    if (!creds) {
      const action = await this.vscodeApi.window.showWarningMessage(
        'Sign in to Hyperskill to sync remote stage metadata and descriptions.',
        'Login',
      );
      if (action === 'Login') {
        await this.cmdLogin();
      }
      return;
    }

    try {
      const res = await this.vscodeApi.window.withProgress(
        {
          location: this.vscodeApi.ProgressLocation.Notification,
          title: 'Syncing project with Hyperskill…',
          cancellable: false,
        },
        () => syncProjectWithRemote(this.api, project),
      );
      this.log(res.message);
      const reloaded = await this.reloadCurrentProject();
      const activeStageIndex = reloaded?.currentStageIndex ?? project.currentStageIndex;

      const actions: string[] = [];
      const jumpLabel = `Jump to Stage ${res.latestActiveStage}`;
      if (res.latestActiveStage !== activeStageIndex) {
        actions.push(jumpLabel);
      }
      const pullLabel = 'Pull Latest Submission';
      actions.push(pullLabel);

      const action = await this.vscodeApi.window.showInformationMessage(
        `Hyperskill: ${res.message}`,
        ...actions,
      );
      if (action === jumpLabel) {
        await this.cmdSwitchStage({ stageIndex: res.latestActiveStage });
      } else if (action === pullLabel) {
        await this.cmdPullSubmission();
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Sync failed: ${msg}`);
      void this.vscodeApi.window.showErrorMessage(`Hyperskill sync failed: ${msg}`);
    }
  }

  // ==================== Check & Submit ====================

  async cmdCheck(forceSubmit: boolean): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    await this.saveDirtyTaskDocuments();
    const config = this.getConfig();
    const creds = await this.auth.store.loadCredentials();

    if (forceSubmit && !creds) {
      const action = await this.vscodeApi.window.showWarningMessage(
        'Sign in to Hyperskill to submit your solution.',
        'Login',
      );
      if (action === 'Login') {
        await this.cmdLogin();
      }
      return;
    }

    const shouldSubmit = forceSubmit || (config.autoSubmitOnPass && Boolean(creds));
    const submitOnlyOnPass = !forceSubmit && config.autoSubmitOnPass;
    const stage = project.stages[project.currentStageIndex - 1];
    this.output.show(true);
    const checkHeader = forceSubmit
      ? 'Checking & submitting'
      : shouldSubmit
        ? 'Checking (auto-submit on pass)'
        : 'Running local check for';
    this.log(`${checkHeader} Stage ${stage.index}/${project.stages.length}: ${stage.title}…`);

    try {
      const result = await this.vscodeApi.window.withProgress(
        {
          location: this.vscodeApi.ProgressLocation.Notification,
          title: `Hyperskill: ${forceSubmit ? 'Checking & submitting' : 'Checking'} Stage ${stage.index}…`,
          cancellable: false,
        },
        () =>
          checkAndSubmitStage(project, {
            api: shouldSubmit ? this.api : undefined,
            noSubmit: !shouldSubmit,
            submitOnlyOnPass,
            commandExecutor: this.commandExecutor,
          }),
      );

      this.log(`Result: ${result.status} (${result.durationMs}ms) — ${result.message}`);
      if (result.details) {
        this.output.appendLine(result.details);
      }
      if (result.submitted && !result.submissionRejected) {
        this.log(`Submitted to Hyperskill (submission #${result.submissionId ?? 'N/A'})`);
      } else if (result.submissionRejected) {
        const reason = result.submissionRejectionReason || result.message;
        this.log(
          `Hyperskill rejected submission #${result.submissionId ?? 'N/A'}: ${reason}`,
        );
      }

      if (result.passed) {
        this.diagnostics.clear();
        void this.vscodeApi.window.showInformationMessage(
          `Hyperskill Stage ${stage.index} PASSED: ${result.message}${result.submitted && !result.submissionRejected ? ' (Submitted)' : ''}`,
        );
      } else if (result.submissionRejected && result.localPassed) {
        this.diagnostics.clear();
        const reason = result.submissionRejectionReason || result.message;
        void this.vscodeApi.window.showWarningMessage(
          `Hyperskill Stage ${stage.index}: Local tests PASSED, but Hyperskill rejected submission #${result.submissionId ?? 'N/A'}: ${reason}`,
        );
      } else if (result.status === 'Error') {
        const firstLine = result.message.split(/\r?\n/)[0]?.slice(0, 140) || 'Runner error';
        void this.vscodeApi.window.showErrorMessage(
          `Hyperskill Stage ${stage.index} ERROR: ${firstLine}`,
        );
      } else {
        const combinedOutput = [result.message, result.details ?? ''].filter(Boolean).join('\n');
        const parsedDiags = applyCompilerDiagnostics(
          this.vscodeApi,
          this.diagnostics,
          combinedOutput,
          {
            taskDirPath: project.taskDirPath,
            projectRoot: project.projectRoot,
          },
        );
        if (parsedDiags.length > 0) {
          this.log(`Reported ${parsedDiags.length} compilation diagnostic(s) to the Problems panel.`);
        }
        const firstLine = result.message.split(/\r?\n/)[0]?.slice(0, 140) || 'Check failed';
        void this.vscodeApi.window.showErrorMessage(
          `Hyperskill Stage ${stage.index} FAILED: ${firstLine}`,
        );
      }

      await this.reloadCurrentProject();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Check error: ${msg}`);
      void this.vscodeApi.window.showErrorMessage(`Hyperskill check failed: ${msg}`);
    }
  }

  // ==================== Stage Navigation ====================

  async cmdJumpToLatestStage(): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    const latestStageIndex = getLatestActiveStageIndex(
      project.stages,
      this.submissionsProvider.getCachedSubmissions(),
    );
    if (latestStageIndex === project.currentStageIndex) {
      const stage = project.stages[latestStageIndex - 1];
      void this.vscodeApi.window.showInformationMessage(
        `Hyperskill: Already on the latest active stage (Stage ${latestStageIndex}/${project.stages.length}${stage ? ` — ${stage.title}` : ''}).`,
      );
      return;
    }

    await this.cmdSwitchStage({ stageIndex: latestStageIndex });
  }

  async cmdStepStage(delta: 1 | -1): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;
    const target = project.currentStageIndex + delta;
    if (target < 1 || target > project.stages.length) {
      void this.vscodeApi.window.showInformationMessage(
        delta > 0 ? 'Already on the last stage.' : 'Already on Stage 1.',
      );
      return;
    }
    await this.cmdSwitchStage({ stageIndex: target });
  }

  private async detectForwardConflict(
    project: LoadedProject,
    targetStageIndex: number,
  ): Promise<boolean> {
    if (targetStageIndex <= project.currentStageIndex || !project.propagateFilesOnNavigation) {
      return false;
    }
    const currentStage = project.stages[project.currentStageIndex - 1];
    const targetStage = project.stages[targetStageIndex - 1];
    if (!currentStage || !targetStage) return false;

    const targetHasRef = await project.storage.hasRef(targetStage.storageRef);
    if (!targetHasRef) return false;

    const isAncestor = await project.storage.isRefAncestor(
      currentStage.storageRef,
      targetStage.storageRef,
    );
    if (isAncestor) return false;

    // Compare propagatable files on disk vs target stored snapshot
    const diskFiles = await readTaskWorkspaceFiles(project.taskDirPath);
    const targetSnap = await project.storage.getSnapshot(targetStage.storageRef);
    if (!targetSnap) return false;

    const testDirs = project.languageSpec.testDirs;
    const diskProp = new Map<string, string>();
    for (const [p, c] of diskFiles) {
      if (!isNonPropagatableFile(p, currentStage.taskInfo, testDirs)) {
        diskProp.set(p, c);
      }
    }
    const targetProp = new Map<string, string>();
    for (const [p, entry] of targetSnap) {
      if (!isNonPropagatableFile(p, targetStage.taskInfo, testDirs)) {
        targetProp.set(p, entry.content);
      }
    }

    if (diskProp.size !== targetProp.size) return true;
    for (const [p, c] of diskProp) {
      if (targetProp.get(p) !== c) return true;
    }
    return false;
  }

  async cmdSwitchStage(arg?: unknown): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    let targetStageIndex: number | undefined;
    if (typeof arg === 'number') {
      targetStageIndex = arg;
    } else if (arg && typeof arg === 'object') {
      const maybeNode = arg as Partial<StageTreeNode> & Partial<SwitchStageCommandArg>;
      if (typeof maybeNode.stageIndex === 'number') {
        targetStageIndex = maybeNode.stageIndex;
      } else if (maybeNode.kind === 'stage' && maybeNode.stage) {
        targetStageIndex = maybeNode.stage.index;
      }
    }

    if (!targetStageIndex) {
      const pick = await this.vscodeApi.window.showQuickPick(
        project.stages.map((s) => ({
          label: `${s.index}. ${s.title}`,
          description:
            s.index === project.currentStageIndex
              ? `Active • ${s.taskInfo.status}`
              : s.taskInfo.status,
          stageIndex: s.index,
        })),
        {
          title: 'Switch Hyperskill Stage',
          placeHolder: `Current: Stage ${project.currentStageIndex}/${project.stages.length}`,
        },
      );
      if (!pick) return;
      targetStageIndex = pick.stageIndex;
    }

    if (targetStageIndex === project.currentStageIndex) {
      return;
    }

    await this.saveDirtyTaskDocuments();

    let strategy: ConflictStrategy = 'keep';
    const configured = this.getConfig().defaultConflictStrategy;
    if (configured !== 'prompt') {
      strategy = configured;
    } else if (await this.detectForwardConflict(project, targetStageIndex)) {
      const choice = await this.vscodeApi.window.showQuickPick(
        [
          {
            label: '$(shield) Keep Target Stage Changes (Safe Default)',
            description: 'Restore the previously saved snapshot of the target stage',
            strategy: 'keep' as ConflictStrategy,
          },
          {
            label: '$(git-merge) Merge Both (Union)',
            description: 'Keep learner-created files from both stages; prefer current edits on overlap',
            strategy: 'merge' as ConflictStrategy,
          },
          {
            label: '$(arrow-right) Replace Target with Current Stage',
            description: 'Propagate current stage code forward into the target stage',
            strategy: 'replace' as ConflictStrategy,
          },
        ],
        {
          title: `Stage ${project.currentStageIndex} → Stage ${targetStageIndex} Conflict Strategy`,
          placeHolder: 'Both stages have saved changes — choose how to resolve',
        },
      );
      if (!choice) return;
      strategy = choice.strategy;
    }

    this.busyMutatingFiles = true;
    try {
      const res = await switchStage(project, targetStageIndex, { strategy });
      this.diagnostics.clear();
      this.log(
        `Switched Stage ${res.fromStage} → ${res.toStage} ("${res.title}"): ${res.filesUpdated.length} updated, ${res.filesPreserved.length} preserved`,
      );
      await this.reloadCurrentProject();
      void this.vscodeApi.window.showInformationMessage(
        `Hyperskill: Switched to Stage ${res.toStage}/${project.stages.length} — ${res.title}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Stage switch failed: ${msg}`);
      void this.vscodeApi.window.showErrorMessage(`Failed to switch stage: ${msg}`);
    } finally {
      this.busyMutatingFiles = false;
    }
  }

  // ==================== History / Union Diff / Restore ====================

  async cmdLoadMoreHistory(): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;
    const loaded = await this.historyProvider.loadMore();
    this.log(`Loaded ${loaded} more storage_v3 history commit(s).`);
    await this.refreshTaskPanelIfOpen();
  }

  async cmdDiffCommitFile(arg?: unknown): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    let commitHash: string | undefined;
    let shortHash: string | undefined;
    let diffItem: SnapshotDiffItem | undefined;

    if (arg && typeof arg === 'object') {
      const obj = arg as Partial<DiffCommitFileCommandArg> & Partial<HistoryTreeNode>;
      if (obj.kind === 'diffFile' && obj.commit && obj.item) {
        commitHash = obj.commit.hash;
        shortHash = obj.commit.shortHash;
        diffItem = obj.item;
      } else if (typeof obj.commitHash === 'string' && obj.item) {
        commitHash = obj.commitHash;
        shortHash = obj.shortHash ?? obj.commitHash.slice(0, 7);
        diffItem = obj.item;
      }
    }

    if (!commitHash || !diffItem) {
      const commits = await this.historyProvider.ensureLoaded();
      if (commits.length === 0) {
        void this.vscodeApi.window.showInformationMessage('No storage_v3 commits available.');
        return;
      }
      const pickedCommit = await this.vscodeApi.window.showQuickPick(
        commits.map((c) => ({
          label: `${c.shortHash} — ${c.message || '(no message)'}`,
          description: `${c.fileCount} files`,
          commit: c,
        })),
        { title: 'Select Commit to Diff Against Workspace' },
      );
      if (!pickedCommit) return;

      const diff = await diffWorkspaceAgainstCommit(project, pickedCommit.commit.hash);
      const pickedFile = await this.vscodeApi.window.showQuickPick(
        diff.files.map((f) => ({
          label: `[${f.status}] ${f.path}`,
          item: f,
        })),
        { title: `Select File in ${pickedCommit.commit.shortHash}` },
      );
      if (!pickedFile) return;

      commitHash = pickedCommit.commit.hash;
      shortHash = pickedCommit.commit.shortHash;
      diffItem = pickedFile.item;
    }

    const relPath = normalizeRelPath(diffItem.path);
    const short = shortHash ?? commitHash.slice(0, 7);
    const diskPath = path.join(project.taskDirPath, relPath);
    const diskExists = fsSync.existsSync(diskPath);

    let leftUri: vscode.Uri;
    let rightUri: vscode.Uri;
    let title: string;

    if (diffItem.status === 'DELETED' || !diskExists) {
      leftUri = createSnapshotUri(this.vscodeApi, commitHash, relPath, 'snapshot');
      rightUri = createSnapshotUri(this.vscodeApi, commitHash, relPath, 'empty');
      title = `${relPath} (${short} ↔ DELETED on disk)`;
    } else if (diffItem.status === 'ADDED') {
      leftUri = createSnapshotUri(this.vscodeApi, commitHash, relPath, 'empty');
      rightUri = this.vscodeApi.Uri.file(diskPath);
      title = `${relPath} (Absent in ${short} ↔ Workspace)`;
    } else {
      leftUri = createSnapshotUri(this.vscodeApi, commitHash, relPath, 'snapshot');
      rightUri = this.vscodeApi.Uri.file(diskPath);
      title = `${relPath} (${short} ↔ Workspace)`;
    }

    await this.vscodeApi.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
  }

  async cmdRestoreFile(arg?: unknown): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    let commitHash: string | undefined;
    let relPath: string | undefined;

    if (arg && typeof arg === 'object') {
      const obj = arg as Partial<RestoreFileCommandArg> & Partial<HistoryTreeNode>;
      if (obj.kind === 'diffFile' && obj.commit && obj.item) {
        commitHash = obj.commit.hash;
        relPath = obj.item.path;
      } else if (typeof obj.commitHash === 'string' && typeof obj.relPath === 'string') {
        commitHash = obj.commitHash;
        relPath = obj.relPath;
      }
    }

    if (!commitHash || !relPath) {
      const commits = await this.historyProvider.ensureLoaded();
      const pickedCommit = await this.vscodeApi.window.showQuickPick(
        commits.map((c) => ({
          label: `${c.shortHash} — ${c.message || '(no message)'}`,
          commit: c,
        })),
        { title: 'Select Commit to Restore a File From' },
      );
      if (!pickedCommit) return;

      const diff = await diffWorkspaceAgainstCommit(project, pickedCommit.commit.hash);
      const restorable = diff.files.filter((f) => f.status !== 'ADDED');
      const pickedFile = await this.vscodeApi.window.showQuickPick(
        restorable.map((f) => ({
          label: `[${f.status}] ${f.path}`,
          path: f.path,
        })),
        { title: `Select File to Restore from ${pickedCommit.commit.shortHash}` },
      );
      if (!pickedFile) return;

      commitHash = pickedCommit.commit.hash;
      relPath = pickedFile.path;
    }

    const short = commitHash.slice(0, 7);
    const confirm = await this.vscodeApi.window.showWarningMessage(
      `Restore "${relPath}" from commit ${short}? Current workspace will be auto-saved first so this restore is undoable.`,
      { modal: true },
      'Restore File',
    );
    if (confirm !== 'Restore File') return;

    await this.saveDirtyTaskDocuments();
    this.busyMutatingFiles = true;
    try {
      const res = await restoreFromCommit(project, commitHash, { files: [relPath] });
      this.log(
        `Restored "${relPath}" from ${short} (new commit ${res.newCommitHash.slice(0, 7)}).`,
      );
      await this.reloadCurrentProject();
      const action = await this.vscodeApi.window.showInformationMessage(
        `Restored ${relPath} from commit ${short}.`,
        'Open File',
      );
      if (action === 'Open File') {
        const doc = await this.vscodeApi.workspace.openTextDocument(
          this.vscodeApi.Uri.file(path.join(project.taskDirPath, normalizeRelPath(relPath))),
        );
        await this.vscodeApi.window.showTextDocument(doc);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Restore file failed: ${msg}`);
      void this.vscodeApi.window.showErrorMessage(`Failed to restore file: ${msg}`);
    } finally {
      this.busyMutatingFiles = false;
    }
  }

  async cmdRestoreCommit(arg?: unknown): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    let commitHash: string | undefined;
    let commitMessage: string | undefined;

    if (arg && typeof arg === 'object') {
      const obj = arg as Partial<RestoreCommitCommandArg> & Partial<HistoryTreeNode>;
      if (obj.kind === 'commit' && obj.commit) {
        commitHash = obj.commit.hash;
        commitMessage = obj.commit.message;
      } else if (typeof obj.commitHash === 'string') {
        commitHash = obj.commitHash;
        commitMessage = obj.message;
      }
    }

    if (!commitHash) {
      const commits = await this.historyProvider.ensureLoaded();
      const picked = await this.vscodeApi.window.showQuickPick(
        commits.map((c) => ({
          label: `${c.shortHash} — ${c.message || '(no message)'}`,
          description: `${c.fileCount} files`,
          commit: c,
        })),
        { title: 'Select Commit Snapshot to Restore' },
      );
      if (!picked) return;
      commitHash = picked.commit.hash;
      commitMessage = picked.commit.message;
    }

    const short = commitHash.slice(0, 7);
    const modePick = await this.vscodeApi.window.showQuickPick(
      [
        {
          label: '$(shield) Restore Snapshot & Keep Extra Workspace Files (Recommended)',
          description: 'Restores all files from commit without deleting newer workspace files',
          exact: false,
        },
        {
          label: '$(trash) Exact Snapshot Restore',
          description: 'Restores commit files AND removes extra propagatable files not in that commit',
          exact: true,
        },
      ],
      {
        title: `Restore Full Snapshot ${short}${commitMessage ? ` — ${commitMessage}` : ''}`,
        placeHolder: 'Current workspace is auto-saved first so the restore can be reverted',
      },
    );
    if (!modePick) return;

    await this.saveDirtyTaskDocuments();
    this.busyMutatingFiles = true;
    try {
      const res = await restoreFromCommit(project, commitHash, {
        all: true,
        removeFilesNotInSnapshot: modePick.exact,
      });
      this.log(
        `Restored snapshot ${short}: ${res.restoredFiles.length} restored, ${res.removedFiles.length} removed (commit ${res.newCommitHash.slice(0, 7)}).`,
      );
      await this.reloadCurrentProject();
      void this.vscodeApi.window.showInformationMessage(
        `Restored ${res.restoredFiles.length} file(s) from ${short}${res.removedFiles.length > 0 ? `, removed ${res.removedFiles.length}` : ''}.`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Restore commit failed: ${msg}`);
      void this.vscodeApi.window.showErrorMessage(`Failed to restore snapshot: ${msg}`);
    } finally {
      this.busyMutatingFiles = false;
    }
  }

  // ==================== Submissions ====================

  async cmdViewSubmission(arg?: unknown): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    let submission: StepikBasedSubmission | undefined;
    let preferredFileName: string | undefined;

    if (arg && typeof arg === 'object') {
      const obj = arg as Partial<ViewSubmissionCommandArg> & Partial<SubmissionTreeNode>;
      if (obj.kind === 'submission' && obj.submission) {
        submission = obj.submission;
      } else if (obj.submission) {
        submission = obj.submission;
        preferredFileName = obj.fileName;
      }
    }

    if (!submission) {
      const subs = await this.submissionsProvider.fetchSubmissionsForActiveStage(false);
      if (subs.length === 0) {
        void this.vscodeApi.window.showInformationMessage(
          'No remote submissions available for this stage.',
        );
        return;
      }
      const picked = await this.vscodeApi.window.showQuickPick(
        subs.map((s) => ({
          label: `#${s.id} — ${s.status ?? 'unknown'}`,
          description: s.time ?? '',
          submission: s,
        })),
        { title: 'Select Submission to View' },
      );
      if (!picked) return;
      submission = picked.submission;
    }

    const files = extractSubmissionFiles(submission);
    if (files.length === 0) {
      void this.vscodeApi.window.showInformationMessage(
        `Submission #${submission.id} contains no viewable source files.`,
      );
      return;
    }

    let selectedIdx = 0;
    if (preferredFileName) {
      const idx = files.findIndex((f) => normalizeRelPath(f.name) === normalizeRelPath(preferredFileName));
      if (idx >= 0) selectedIdx = idx;
    } else if (files.length > 1) {
      const visibleFirst = files
        .map((f, index) => ({ f, index }))
        .sort((a, b) => Number(b.f.isVisible) - Number(a.f.isVisible));
      const pickedFile = await this.vscodeApi.window.showQuickPick(
        visibleFirst.map(({ f, index }) => ({
          label: f.name,
          description: f.isVisible ? 'Source file' : 'Hidden / test file',
          index,
        })),
        { title: `Files in Submission #${submission.id}` },
      );
      if (!pickedFile) return;
      selectedIdx = pickedFile.index;
    }

    const chosen = files[selectedIdx];
    const subUri = this.submissionContentProvider.setFileContent(
      submission.id,
      chosen.name,
      chosen.text,
      selectedIdx,
    );

    const diskPath = path.join(project.taskDirPath, normalizeRelPath(chosen.name));
    if (fsSync.existsSync(diskPath)) {
      await this.vscodeApi.commands.executeCommand(
        'vscode.diff',
        subUri,
        this.vscodeApi.Uri.file(diskPath),
        `${chosen.name} (Submission #${submission.id} ↔ Workspace)`,
      );
    } else {
      const doc = await this.vscodeApi.workspace.openTextDocument(subUri);
      await this.vscodeApi.window.showTextDocument(doc, { preview: true });
    }
  }

  async cmdPullSubmission(arg?: unknown): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;

    const creds = await this.auth.store.loadCredentials();
    if (!creds) {
      const action = await this.vscodeApi.window.showWarningMessage(
        'Sign in to Hyperskill to pull remote submissions.',
        'Login',
      );
      if (action === 'Login') {
        await this.cmdLogin();
      }
      return;
    }

    let submissionId: number | undefined;
    let stageIndex: number | undefined;
    let solvedOnly: boolean | undefined;

    if (typeof arg === 'number' && Number.isInteger(arg) && arg > 0) {
      submissionId = arg;
    } else if (arg && typeof arg === 'object') {
      const obj = arg as Partial<PullSubmissionCommandArg> & Partial<SubmissionTreeNode>;
      if (obj.kind === 'submission' && obj.submission) {
        submissionId = obj.submission.id;
      } else {
        if (obj.submission && typeof obj.submission.id === 'number') {
          submissionId = obj.submission.id;
        } else if (typeof obj.submissionId === 'number' && obj.submissionId > 0) {
          submissionId = obj.submissionId;
        }
        if (typeof obj.stageIndex === 'number' && obj.stageIndex > 0) {
          stageIndex = obj.stageIndex;
        }
        if (typeof obj.solvedOnly === 'boolean') {
          solvedOnly = obj.solvedOnly;
        }
      }
    }

    const promptMessage =
      submissionId !== undefined
        ? `Pull submission #${submissionId}? Current workspace files will be backed up in History first.`
        : `Pull latest remote submission for Stage ${stageIndex ?? project.currentStageIndex}? Current workspace files will be backed up in History first.`;

    const confirm = await this.vscodeApi.window.showWarningMessage(
      promptMessage,
      { modal: true },
      'Pull Submission',
    );
    if (confirm !== 'Pull Submission') return;

    await this.saveDirtyTaskDocuments();
    this.busyMutatingFiles = true;
    try {
      const res = await this.vscodeApi.window.withProgress(
        {
          location: this.vscodeApi.ProgressLocation.Notification,
          title:
            submissionId !== undefined
              ? `Pulling Hyperskill submission #${submissionId}…`
              : 'Pulling latest Hyperskill submission…',
          cancellable: false,
        },
        () =>
          pullSubmissionFromRemote(this.api, project, {
            submissionId,
            stageIndex,
            solvedOnly,
          }),
      );

      this.diagnostics.clear();
      const backupShort = res.backupCommitHash ? res.backupCommitHash.slice(0, 7) : 'none';
      const fromNote =
        res.fromStageIndex !== res.stageIndex ? ` (from Stage ${res.fromStageIndex})` : '';
      const filesPreview =
        res.filesWritten.length <= 3
          ? res.filesWritten.join(', ')
          : `${res.filesWritten.slice(0, 3).join(', ')} +${res.filesWritten.length - 3} more`;

      this.log(
        `Pulled submission #${res.submissionId}${fromNote} (${res.filesWritten.length} file(s): ${res.filesWritten.join(', ')}); backup commit ${backupShort}, new commit ${res.newCommitHash.slice(0, 7)}.`,
      );

      await this.reloadCurrentProject();

      void this.vscodeApi.window.showInformationMessage(
        `Hyperskill: Pulled submission #${res.submissionId}${fromNote} — wrote ${res.filesWritten.length} file${res.filesWritten.length === 1 ? '' : 's'}${filesPreview ? ` (${filesPreview})` : ''}; backup commit ${backupShort}.`,
      );
    } catch (err) {
      if (err instanceof NoRemoteSubmissionsError) {
        this.log(`Pull submission: ${err.message}`);
        void this.vscodeApi.window.showInformationMessage(`Hyperskill: ${err.message}`);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        this.log(`Pull submission failed: ${msg}`);
        void this.vscodeApi.window.showErrorMessage(`Failed to pull submission: ${msg}`);
      }
    } finally {
      this.busyMutatingFiles = false;
    }
  }

  // ==================== Task Panel Webview ====================

  private async buildTaskPanelData(): Promise<TaskPanelData | null> {
    if (!this.project) return null;
    const stage = this.project.stages[this.project.currentStageIndex - 1];
    if (!stage) return null;

    const htmlPath = path.join(stage.dirPath, 'task.html');
    const mdPath = path.join(stage.dirPath, 'task.md');
    let taskHtml = '';
    if (fsSync.existsSync(htmlPath)) {
      taskHtml = await fs.readFile(htmlPath, 'utf8');
    } else if (fsSync.existsSync(mdPath)) {
      const md = await fs.readFile(mdPath, 'utf8');
      taskHtml = `<pre>${md.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>`;
    } else {
      taskHtml = this.project.courseInfo.summary || '';
    }

    const topics =
      this.project.courseRemoteInfo?.topics[String(stage.index - 1)] ?? [];
    const historyCommits = await this.historyProvider.ensureLoaded();
    const submissions = await this.submissionsProvider.fetchSubmissionsForActiveStage(false);

    let selectedCommitDiff = null;
    const selectedHash = this.taskPanel.getSelectedCommitHash();
    if (selectedHash) {
      try {
        selectedCommitDiff = await this.historyProvider.getCommitDiff(selectedHash);
      } catch {
        this.taskPanel.setSelectedCommitHash(null);
      }
    }

    const latestActiveStage = getLatestActiveStageIndex(this.project.stages, submissions);

    return {
      project: this.project,
      stage,
      latestActiveStage,
      taskHtml,
      topics,
      submissions,
      isAuthenticated: this.submissionsProvider.isAuthenticated(),
      historyCommits,
      historyHasMore: this.historyProvider.getHasMore(),
      selectedCommitDiff,
    };
  }

  async cmdOpenTaskPanel(): Promise<void> {
    const project = await this.ensureProjectLoaded();
    if (!project) return;
    const data = await this.buildTaskPanelData();
    if (!data) return;
    this.taskPanel.show(data);
  }

  private async refreshTaskPanelIfOpen(): Promise<void> {
    if (!this.taskPanel.isOpen()) return;
    const data = await this.buildTaskPanelData();
    if (data) {
      this.taskPanel.update(data);
    }
  }

  private async handleWebviewMessage(msg: TaskPanelInboundMessage): Promise<void> {
    switch (msg.type) {
      case 'check':
        await this.cmdCheck(false);
        break;
      case 'submit':
        await this.cmdCheck(true);
        break;
      case 'prevStage':
        await this.cmdStepStage(-1);
        break;
      case 'nextStage':
        await this.cmdStepStage(1);
        break;
      case 'jumpToLatestStage':
        if (this.commandsRegistered) {
          await this.vscodeApi.commands.executeCommand('hyperskill.jumpToLatestStage');
        } else {
          await this.cmdJumpToLatestStage();
        }
        break;
      case 'sync':
        await this.cmdSync();
        break;
      case 'login':
        await this.cmdLogin();
        break;
      case 'loadMoreHistory':
        await this.cmdLoadMoreHistory();
        break;
      case 'selectCommit':
        this.taskPanel.setSelectedCommitHash(msg.commitHash);
        await this.refreshTaskPanelIfOpen();
        break;
      case 'diffFile': {
        if (!this.project) break;
        const diff = await this.historyProvider.getCommitDiff(msg.commitHash);
        const item = diff?.files.find((f) => normalizeRelPath(f.path) === normalizeRelPath(msg.path));
        if (item) {
          await this.cmdDiffCommitFile({
            commitHash: msg.commitHash,
            shortHash: msg.commitHash.slice(0, 7),
            item,
          });
        }
        break;
      }
      case 'restoreFile':
        await this.cmdRestoreFile({ commitHash: msg.commitHash, relPath: msg.path });
        break;
      case 'restoreCommit':
        await this.cmdRestoreCommit({ commitHash: msg.commitHash });
        break;
      case 'viewSubmission': {
        const sub = this.submissionsProvider
          .getCachedSubmissions()
          .find((s) => s.id === msg.submissionId);
        if (sub) {
          await this.cmdViewSubmission({ submission: sub });
        }
        break;
      }
      case 'pullSubmission': {
        const submissionId =
          typeof msg.submissionId === 'number' && msg.submissionId > 0
            ? msg.submissionId
            : undefined;
        const sub = submissionId
          ? this.submissionsProvider.getCachedSubmissions().find((s) => s.id === submissionId)
          : undefined;
        const pullArg = sub ? { submission: sub } : submissionId ? { submissionId } : undefined;
        if (this.commandsRegistered) {
          await this.vscodeApi.commands.executeCommand('hyperskill.pullSubmission', pullArg);
        } else {
          await this.cmdPullSubmission(pullArg);
        }
        break;
      }
      case 'openExternal': {
        if (/^https?:\/\//i.test(msg.url)) {
          await this.vscodeApi.env.openExternal(this.vscodeApi.Uri.parse(msg.url));
        }
        break;
      }
      case 'switchTab':
        break;
    }
  }

  // ==================== URI Handler ====================

  async handleExternalUri(uri: vscode.Uri): Promise<void> {
    this.log(`Received URI callback: vscode://${EXTENSION_URI_PUBLISHER_NAME}${uri.path}`);
    const params = new URLSearchParams(uri.query);
    const route = uri.path.replace(/^\/+/, '').toLowerCase();

    if (route === 'oauth') {
      const code = params.get('code');
      if (code) {
        try {
          const creds = await this.auth.completeManualLogin(uri.query);
          const name = creds.user?.fullname || creds.user?.username || 'Hyperskill user';
          this.submissionsProvider.refresh();
          await this.refreshTaskPanelIfOpen();
          void this.vscodeApi.window.showInformationMessage(`Hyperskill: Signed in as ${name}`);
        } catch (err) {
          void this.vscodeApi.window.showErrorMessage(
            `OAuth URI completion failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      return;
    }

    if (route === 'stage') {
      const idx = Number.parseInt(params.get('index') ?? '', 10);
      if (Number.isInteger(idx) && idx > 0) {
        await this.cmdSwitchStage({ stageIndex: idx });
      }
      return;
    }

    if (route === 'open') {
      const projectParam = params.get('project') ?? params.get('project_id');
      const stageParam = Number.parseInt(params.get('stage') ?? '', 10);
      if (projectParam) {
        await this.cmdOpenProject(
          projectParam,
          Number.isInteger(stageParam) && stageParam > 0 ? stageParam : undefined,
        );
      }
    }
  }
}

let activeController: HyperskillController | null = null;

export function createHyperskillController(
  vscodeApi: typeof vscode = vscode,
  deps: ControllerDependencies = {},
): HyperskillController {
  return new HyperskillController(vscodeApi, deps);
}

export function activate(context: vscode.ExtensionContext): HyperskillController {
  activeController = new HyperskillController(vscode);
  activeController.register(context);
  return activeController;
}

export function deactivate(): void {
  activeController?.dispose();
  activeController = null;
}
