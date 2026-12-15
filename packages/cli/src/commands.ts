import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  AuthManager,
  AuthorContentsStorage,
  checkAndSubmitStage,
  diffWorkspaceAgainstCommit,
  extractSubmissionFeedbackMessage,
  findProjectRoot,
  getCommitHistoryPage,
  getLatestActiveStageIndex,
  htmlToMarkdown,
  HyperskillApiClient,
  HyperskillApiError,
  HyperskillAuthError,
  isTermuxEnvironment,
  loadProject,
  NoRemoteSubmissionsError,
  normalizeRelPath,
  openUrlInBrowser,
  pullSubmissionFromRemote,
  readTaskWorkspaceFiles,
  restoreFromCommit,
  scaffoldProjectFromApi,
  switchStage,
  syncProjectWithRemote,
  type CommandExecutor,
  type ConflictStrategy,
  type LoadedProject,
} from '@hyperskill-anywhere/core';
import {
  colorizeUnifiedDiff,
  createStyler,
  formatDiffStatusBadge,
  formatStatusBadge,
  shouldUseColor,
} from './ansi';
import {
  getBoolFlag,
  getIntFlag,
  getStringArrayFlag,
  getStringFlag,
  parseCliArgs,
} from './args';

const execFileAsync = promisify(execFile);

export const CLI_VERSION = '0.1.0';

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTty: boolean;
  cwd: string;
  auth?: AuthManager;
  api?: HyperskillApiClient;
  commandExecutor?: CommandExecutor;
}

export interface CliEnvelopeSuccess<T = unknown> {
  ok: true;
  data: T;
}

export interface CliEnvelopeError {
  ok: false;
  error: {
    code: string;
    message: string;
  };
}

export type CliEnvelope<T = unknown> = CliEnvelopeSuccess<T> | CliEnvelopeError;

export interface CliRunOutcome {
  exitCode: number;
  envelope?: CliEnvelope;
}

const HELP_TEXT = `hyperskill-anywhere v${CLI_VERSION} — IntelliJ-compatible Hyperskill CLI

Usage:
  hyperskill <command> [options]
  hs <command> [options]

Global Options:
  --json                 Output single JSON envelope { "ok": true, "data": ... }
  --cwd <dir>            Run against a specific project directory
  -h, --help             Show help
  -v, --version          Show version

Commands:
  login [--manual] [--code <code_or_url>] [--token <access_token>]
  logout
  whoami
  open <projectIdOrUrl> [--dir <targetDir>] [--stage <n>] [--no-submissions]
  status
  desc [--stage <n>] [--raw-html]
  stages
  switch <stageNumber|latest> [--strategy keep|replace|merge]
  latest [--strategy keep|replace|merge]
  next [--strategy keep|replace|merge]
  prev [--strategy keep|replace|merge]
  check [--submit] [--no-submit]
  submit
  submissions [--limit <n>]
  pull-submission [submissionId] [--stage <n>] [--solved-only]
  pull [submissionId] [--stage <n>] [--solved-only]
  history [--limit <n>] [--cursor <hash>] [--stage <n|all>] [--search <q>]
  diff <commitHash> [--file <relPath>] [--include-tests]
  restore <commitHash> [--file <relPath>...] [--all] [--exact]
  sync [--pull-submissions] [--latest] [--strategy keep|replace|merge]
  doctor
`;

async function probeTool(cmd: string, args: string[] = ['--version']): Promise<{
  available: boolean;
  version?: string;
}> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: 5000,
      windowsHide: true,
    });
    const combined = (stdout || stderr || '').trim();
    const firstLine = combined.split(/\r?\n/)[0]?.trim() || 'installed';
    return { available: true, version: firstLine };
  } catch {
    return { available: false };
  }
}

function mapErrorCode(err: unknown): { code: string; message: string } {
  if (err instanceof HyperskillAuthError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof HyperskillApiError) {
    return { code: `API_HTTP_${err.status}`, message: err.message };
  }
  if (err instanceof NoRemoteSubmissionsError) {
    return { code: err.code, message: err.message };
  }
  if (err instanceof RangeError) {
    return { code: 'OUT_OF_RANGE', message: err.message };
  }
  if (err instanceof Error) {
    if (err.message.includes('No Hyperskill project found')) {
      return { code: 'PROJECT_NOT_FOUND', message: err.message };
    }
    return { code: 'CLI_ERROR', message: err.message };
  }
  return { code: 'UNKNOWN_ERROR', message: String(err) };
}

async function resolveStageDescription(project: LoadedProject, stageIndex: number) {
  const stage = project.stages[stageIndex - 1];
  if (!stage) {
    throw new RangeError(`Stage ${stageIndex} is out of range (1..${project.stages.length})`);
  }

  const htmlPath = path.join(stage.dirPath, 'task.html');
  const mdPath = path.join(stage.dirPath, 'task.md');
  let html = '';
  let markdown = '';

  if (fsSync.existsSync(htmlPath)) {
    html = await fs.readFile(htmlPath, 'utf8');
    markdown = htmlToMarkdown(html);
  } else if (fsSync.existsSync(mdPath)) {
    markdown = await fs.readFile(mdPath, 'utf8');
    html = markdown;
  }

  const rawTopics = project.courseRemoteInfo?.topics?.[String(stage.index - 1)] ?? [];
  const topics = rawTopics.map((t) => ({
    id: t.theory_id,
    title: t.title,
    url: t.theory_id ? `https://hyperskill.org/learn/step/${t.theory_id}` : '',
  }));

  return {
    stageIndex: stage.index,
    stageId: stage.id,
    stepId: stage.stepId,
    title: stage.title,
    status: stage.taskInfo.status,
    html,
    markdown,
    feedbackLink: stage.taskInfo.feedback_link ?? '',
    topics,
  };
}

export async function runCli(argv: string[], ioOverride?: Partial<CliIo>): Promise<CliRunOutcome> {
  const io: CliIo = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    isTty: Boolean(process.stdout.isTTY),
    cwd: process.cwd(),
    ...ioOverride,
  };

  const parsed = parseCliArgs(argv, io.cwd);
  const s = createStyler(!parsed.json && shouldUseColor(io.isTty));

  if (parsed.version) {
    if (parsed.json) {
      const envelope: CliEnvelope = { ok: true, data: { version: CLI_VERSION } };
      io.stdout(`${JSON.stringify(envelope)}\n`);
      return { exitCode: 0, envelope };
    }
    io.stdout(`hyperskill-anywhere ${CLI_VERSION}\n`);
    return { exitCode: 0 };
  }

  if (parsed.help || !parsed.command) {
    if (parsed.json && !parsed.command) {
      const envelope: CliEnvelope = {
        ok: false,
        error: { code: 'MISSING_COMMAND', message: 'No command specified. Run with --help.' },
      };
      io.stdout(`${JSON.stringify(envelope)}\n`);
      return { exitCode: 1, envelope };
    }
    io.stdout(HELP_TEXT);
    return { exitCode: 0 };
  }

  const auth = io.auth ?? new AuthManager();
  const api = io.api ?? new HyperskillApiClient({ auth });

  const emitSuccess = <T>(data: T, renderHuman: () => string): CliRunOutcome => {
    const envelope: CliEnvelopeSuccess<T> = { ok: true, data };
    if (parsed.json) {
      io.stdout(`${JSON.stringify(envelope)}\n`);
    } else {
      const rendered = renderHuman();
      if (rendered.length > 0) {
        io.stdout(rendered.endsWith('\n') ? rendered : `${rendered}\n`);
      }
    }
    return { exitCode: 0, envelope };
  };

  try {
    switch (parsed.command) {
      case 'login': {
        const token = getStringFlag(parsed.flags, 'token');
        const code = getStringFlag(parsed.flags, 'code');
        const manual = getBoolFlag(parsed.flags, 'manual');
        const noOpen = getBoolFlag(parsed.flags, 'no-open');

        if (token) {
          const creds = await auth.loginWithToken({ accessToken: token });
          const data = {
            status: 'authenticated' as const,
            user: {
              id: creds.user?.id ?? 0,
              fullname: creds.user?.fullname ?? '',
              username: creds.user?.username ?? '',
              trackTitle: creds.user?.trackTitle ?? null,
            },
          };
          return emitSuccess(
            data,
            () => `${s.green('✓ Authenticated')} as ${s.bold(data.user.fullname || data.user.username || String(data.user.id))}`,
          );
        }

        if (code) {
          const creds = await auth.completeManualLogin(code);
          const data = {
            status: 'authenticated' as const,
            user: {
              id: creds.user?.id ?? 0,
              fullname: creds.user?.fullname ?? '',
              username: creds.user?.username ?? '',
              trackTitle: creds.user?.trackTitle ?? null,
            },
          };
          return emitSuccess(
            data,
            () => `${s.green('✓ Authenticated')} as ${s.bold(data.user.fullname || data.user.username || String(data.user.id))}`,
          );
        }

        if (manual) {
          const pending = await auth.startManualLogin();
          if (!noOpen && !parsed.json) {
            openUrlInBrowser(pending.authUrl);
          }
          const data = {
            status: 'pending' as const,
            authUrl: pending.authUrl,
            state: pending.state,
            redirectUri: pending.redirectUri,
          };

          // In JSON mode or non-TTY, return immediately so Neovim/scripts can prompt in 2 steps
          if (parsed.json || !io.isTty) {
            return emitSuccess(data, () => {
              return [
                s.bold('Manual Hyperskill OAuth Login'),
                `1. Open this URL in your browser:\n   ${s.cyan(pending.authUrl)}`,
                `2. After clicking Authorize, copy the redirected URL (or ?code= value) from your browser address bar.`,
                `3. Run: ${s.bold('hyperskill login --code "<pasted-url-or-code>"')}`,
              ].join('\n\n');
            });
          }

          // Interactive TTY: prompt inline so user can complete in one command
          io.stderr(
            `\nOpen this URL to sign in to Hyperskill:\n  ${pending.authUrl}\n\n` +
              `After authorizing, paste the full redirect URL (http://127.0.0.1:63342/...) or code here\n` +
              `(or press Ctrl+C and finish later with: hyperskill login --code "<url>"):\n`,
          );
          const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
          try {
            const pasted = await rl.question('> ');
            if (!pasted.trim()) {
              return emitSuccess(data, () => `Pending login saved. Finish with: hyperskill login --code "<url>"`);
            }
            const creds = await auth.completeManualLogin(pasted);
            const authData = {
              status: 'authenticated' as const,
              user: {
                id: creds.user?.id ?? 0,
                fullname: creds.user?.fullname ?? '',
                username: creds.user?.username ?? '',
                trackTitle: creds.user?.trackTitle ?? null,
              },
            };
            return emitSuccess(
              authData,
              () => `${s.green('✓ Authenticated')} as ${s.bold(authData.user.fullname || authData.user.username || String(authData.user.id))}`,
            );
          } finally {
            rl.close();
          }
        }

        // Default Tier 1: Loopback OAuth server
        const creds = await auth.loginWithLoopback({
          openBrowser: !noOpen,
          onAuthUrl: (authUrl) => {
            io.stderr(`Opening browser for Hyperskill login...\nIf it does not open automatically, visit:\n  ${authUrl}\n`);
          },
        });
        const data = {
          status: 'authenticated' as const,
          user: {
            id: creds.user?.id ?? 0,
            fullname: creds.user?.fullname ?? '',
            username: creds.user?.username ?? '',
            trackTitle: creds.user?.trackTitle ?? null,
          },
        };
        return emitSuccess(
          data,
          () => `${s.green('✓ Authenticated')} as ${s.bold(data.user.fullname || data.user.username || String(data.user.id))}`,
        );
      }

      case 'logout': {
        await auth.logout();
        return emitSuccess({ loggedOut: true }, () => s.green('✓ Logged out and cleared stored credentials.'));
      }

      case 'whoami': {
        const creds = await auth.store.loadCredentials();
        if (!creds) {
          return emitSuccess({ authenticated: false }, () => s.yellow('Not logged in. Run "hyperskill login".'));
        }
        let user = creds.user;
        try {
          const profile = await api.getCurrentProfile();
          user = {
            id: profile.id,
            fullname: profile.fullname,
            username: profile.username ?? '',
            email: profile.email,
            trackId: profile.track_id ?? profile.selected_tracks?.[0] ?? null,
            trackTitle: profile.track_title ?? null,
            projectId: profile.project ?? null,
          };
        } catch {
          // Offline fallback to cached user summary
        }
        const data = {
          authenticated: true,
          user: {
            id: user?.id ?? 0,
            fullname: user?.fullname ?? '',
            username: user?.username ?? '',
            trackId: user?.trackId ?? null,
            trackTitle: user?.trackTitle ?? null,
            projectId: user?.projectId ?? null,
          },
        };
        return emitSuccess(data, () => {
          const lines = [
            `${s.green('✓ Authenticated')}`,
            `  User:     ${s.bold(data.user.fullname || data.user.username || `#${data.user.id}`)} (ID: ${data.user.id})`,
          ];
          if (data.user.trackTitle) lines.push(`  Track:    ${data.user.trackTitle}`);
          if (data.user.projectId) lines.push(`  Project:  #${data.user.projectId}`);
          return lines.join('\n');
        });
      }

      case 'open': {
        const target = parsed.positionals[0];
        if (!target) {
          throw new Error(
            'Usage: hyperskill open <projectIdOrUrl> [--dir <targetDir>] [--stage <n>] [--no-submissions]',
          );
        }
        const dir = getStringFlag(parsed.flags, 'dir');
        const stage = getIntFlag(parsed.flags, 'stage');
        const noSubmissions = getBoolFlag(parsed.flags, 'no-submissions');
        if (!parsed.json) {
          io.stderr(`Fetching Hyperskill project ${target}...\n`);
        }
        const res = await scaffoldProjectFromApi(api, target, {
          targetDir: dir ? path.resolve(parsed.cwd, dir) : undefined,
          initialStage: stage,
          loadSubmissions: !noSubmissions,
        });
        const data = {
          projectDir: res.projectDir,
          projectId: res.projectId,
          title: res.title,
          language: res.language,
          currentStage: res.currentStage,
          totalStages: res.totalStages,
          loadedSubmissionId: res.loadedSubmissionId,
          restoredFiles: res.restoredFiles,
        };
        return emitSuccess(data, () => {
          const lines = [
            `${s.green('✓ Opened project')} ${s.bold(data.title)} (#${data.projectId})`,
            `  Directory: ${s.cyan(data.projectDir)}`,
            `  Language:  ${data.language}`,
            `  Stage:     ${data.currentStage}/${data.totalStages}`,
          ];
          if (data.loadedSubmissionId !== null) {
            lines.push(
              `  Loaded:    submission #${data.loadedSubmissionId} (${data.restoredFiles.length} file(s))`,
            );
          }
          return lines.join('\n');
        });
      }

      case 'status': {
        const project = await loadProject(parsed.cwd);
        const stage = project.stages[project.currentStageIndex - 1];
        const storageCommit = stage ? await project.storage.resolveRef(stage.storageRef) : null;
        const diskFiles = await readTaskWorkspaceFiles(project.taskDirPath);
        const listedSet = new Set<string>();

        const files: Array<{
          path: string;
          visible: boolean;
          learnerCreated: boolean;
          exists: boolean;
        }> = [];

        if (stage) {
          for (const tf of stage.taskInfo.files) {
            const norm = normalizeRelPath(tf.name);
            listedSet.add(norm);
            const abs = path.join(project.taskDirPath, norm);
            files.push({
              path: norm,
              visible: tf.visible,
              learnerCreated: tf.learner_created,
              exists: fsSync.existsSync(abs),
            });
          }
          // Also surface any untracked workspace files so nothing is ever hidden
          for (const rel of Array.from(diskFiles.keys()).sort()) {
            if (!listedSet.has(rel)) {
              files.push({
                path: rel,
                visible: true,
                learnerCreated: true,
                exists: true,
              });
            }
          }
        }

        const latestActiveStage = getLatestActiveStageIndex(project.stages);
        const data = {
          projectDir: project.projectRoot,
          projectTitle: project.courseInfo.title,
          projectId: project.courseRemoteInfo?.hyperskill_project.id ?? 0,
          language: project.courseInfo.programming_language,
          lessonTitle: project.lessonDirName,
          currentStage: stage
            ? {
                index: stage.index,
                total: project.stages.length,
                id: stage.id,
                stepId: stage.stepId,
                title: stage.title,
                status: stage.taskInfo.status,
                completed: stage.completed,
              }
            : null,
          latestActiveStage,
          files,
          storageCommit,
        };

        return emitSuccess(data, () => {
          const lines = [
            `${s.bold(data.projectTitle)} ${s.dim(`(${data.language}${data.projectId ? `, #${data.projectId}` : ''})`)}`,
            `Project: ${s.cyan(data.projectDir)}`,
          ];
          if (data.currentStage) {
            lines.push(
              `Stage:   ${s.bold(`[${data.currentStage.index}/${data.currentStage.total}] ${data.currentStage.title}`)}  ${formatStatusBadge(data.currentStage.status, s)}`,
            );
            if (data.latestActiveStage !== data.currentStage.index) {
              lines.push(
                `Latest:  stage ${data.latestActiveStage}/${data.currentStage.total} ${s.dim('(run "hyperskill switch latest" to jump there)')}`,
              );
            }
          }
          if (data.storageCommit) {
            lines.push(`Commit:  ${s.yellow(data.storageCommit.slice(0, 7))} ${s.dim(`(${stage?.storageRef})`)}`);
          }
          lines.push('', s.bold('Files:'));
          for (const f of data.files) {
            const existMark = f.exists ? s.green('●') : s.red('✗ missing');
            const tag = f.learnerCreated ? s.cyan(' [learner]') : '';
            lines.push(`  ${existMark} ${f.path}${tag}`);
          }
          return lines.join('\n');
        });
      }

      case 'desc': {
        const project = await loadProject(parsed.cwd);
        const stageArg = getIntFlag(parsed.flags, 'stage') ?? project.currentStageIndex;
        const rawHtml = getBoolFlag(parsed.flags, 'raw-html');
        const data = await resolveStageDescription(project, stageArg);

        return emitSuccess(data, () => {
          if (rawHtml) return data.html;
          const lines = [
            s.bold(`[${data.stageIndex}/${project.stages.length}] ${data.title}`) +
              `  ${formatStatusBadge(data.status, s)}`,
            s.dim('─'.repeat(60)),
            data.markdown,
          ];
          if (data.topics.length > 0) {
            lines.push('', s.bold('Related Topics:'));
            for (const t of data.topics) {
              lines.push(`  • ${t.title}${t.url ? ` ${s.dim(t.url)}` : ''}`);
            }
          }
          return lines.join('\n');
        });
      }

      case 'stages': {
        const project = await loadProject(parsed.cwd);
        const data = {
          currentStageIndex: project.currentStageIndex,
          stages: project.stages.map((st) => ({
            index: st.index,
            id: st.id,
            stepId: st.stepId,
            title: st.title,
            status: st.taskInfo.status,
            completed: st.completed,
            dirName: st.dirName,
          })),
        };
        return emitSuccess(data, () => {
          const lines = [s.bold(`${project.courseInfo.title} — Stages`)];
          for (const st of data.stages) {
            const pointer = st.index === data.currentStageIndex ? s.cyan('▶') : ' ';
            const badge = formatStatusBadge(st.status, s);
            lines.push(` ${pointer} ${st.index}. ${st.title}  ${badge}`);
          }
          return lines.join('\n');
        });
      }

      case 'switch':
      case 'latest':
      case 'next':
      case 'prev': {
        const project = await loadProject(parsed.cwd);
        const rawStrategy = getStringFlag(parsed.flags, 'strategy') ?? 'keep';
        if (!['keep', 'replace', 'merge'].includes(rawStrategy)) {
          throw new Error(`Invalid --strategy "${rawStrategy}" (expected keep, replace, or merge)`);
        }
        const strategy = rawStrategy as ConflictStrategy;

        let targetStage: number;
        if (parsed.command === 'latest') {
          targetStage = getLatestActiveStageIndex(project.stages);
        } else if (parsed.command === 'next') {
          targetStage = project.currentStageIndex + 1;
        } else if (parsed.command === 'prev') {
          targetStage = project.currentStageIndex - 1;
        } else {
          const arg = parsed.positionals[0];
          if (!arg) {
            throw new Error(
              'Usage: hyperskill switch <stageNumber|latest> [--strategy keep|replace|merge]',
            );
          }
          if (arg.toLowerCase() === 'latest') {
            targetStage = getLatestActiveStageIndex(project.stages);
          } else {
            targetStage = Number.parseInt(arg, 10);
            if (Number.isNaN(targetStage)) {
              throw new Error(`Invalid stage number: "${arg}"`);
            }
          }
        }

        const result = await switchStage(project, targetStage, { strategy });
        return emitSuccess(result, () => {
          const lines = [
            `${s.green('✓ Switched stage')} ${result.fromStage} → ${s.bold(`${result.toStage}`)} (${result.title})`,
            `  Updated:   ${result.filesUpdated.length} file(s)`,
            `  Preserved: ${result.filesPreserved.length} file(s)`,
          ];
          if (result.conflicts.length > 0) {
            lines.push(
              s.yellow(
                `  Conflicts: ${result.conflicts.length} file(s) resolved using strategy "${strategy}"`,
              ),
            );
          }
          return lines.join('\n');
        });
      }

      case 'check': {
        const project = await loadProject(parsed.cwd);
        const submitFlag = getBoolFlag(parsed.flags, 'submit');
        const noSubmitFlag = getBoolFlag(parsed.flags, 'no-submit');
        const wantSubmit = submitFlag && !noSubmitFlag;
        const hasCreds = wantSubmit ? (await auth.store.loadCredentials()) !== null : false;
        if (wantSubmit && !hasCreds) {
          io.stderr('Not logged in — running local check only.\n');
        }
        const shouldSubmit = wantSubmit && hasCreds;
        const res = await checkAndSubmitStage(project, {
          api: shouldSubmit ? api : undefined,
          noSubmit: !shouldSubmit,
          commandExecutor: io.commandExecutor,
        });

        return emitSuccess(res, () => {
          const header = res.passed
            ? s.green(`✓ PASSED (${res.durationMs}ms)`)
            : res.status === 'Error'
              ? s.red(`✗ ERROR (${res.durationMs}ms)`)
              : res.submissionRejected && res.localPassed
                ? s.yellow(`⚠ LOCAL PASSED / SUBMISSION REJECTED (${res.durationMs}ms)`)
                : s.red(`✗ FAILED (${res.durationMs}ms)`);
          const lines = [header, res.message];
          if (res.details && res.details !== res.message) {
            lines.push('', s.dim(res.details));
          }
          if (res.submitted && !res.submissionRejected) {
            lines.push(
              '',
              s.cyan(`Submitted to Hyperskill${res.submissionId ? ` (submission #${res.submissionId})` : ''}`),
            );
          } else if (res.submissionRejected) {
            const reason = res.submissionRejectionReason || res.message;
            lines.push(
              '',
              s.yellow(
                `Hyperskill rejected submission${res.submissionId ? ` #${res.submissionId}` : ''}: ${reason}`,
              ),
            );
          }
          return lines.join('\n');
        });
      }

      case 'submit': {
        const project = await loadProject(parsed.cwd);
        if (!io.api) {
          await auth.getValidAccessToken(); // Ensure logged in before running
        }
        const res = await checkAndSubmitStage(project, {
          api,
          noSubmit: false,
          commandExecutor: io.commandExecutor,
        });
        const data = {
          submissionId: res.submissionId,
          status: res.status,
          score: res.passed ? '1' : '0',
          feedback: res.message,
          submitted: res.submitted,
          ...(res.submissionRejected !== undefined ? { submissionRejected: res.submissionRejected } : {}),
          ...(res.submissionRejectionReason !== undefined
            ? { submissionRejectionReason: res.submissionRejectionReason }
            : {}),
          ...(res.localPassed !== undefined ? { localPassed: res.localPassed } : {}),
          ...(res.localStatus !== undefined ? { localStatus: res.localStatus } : {}),
          ...(res.details !== undefined ? { details: res.details } : {}),
        };
        return emitSuccess(data, () => {
          const headline = res.passed
            ? s.green('✓ Submission accepted')
            : res.status === 'Error'
              ? s.red('✗ Local check error — not submitted')
              : res.submissionRejected
                ? s.yellow(
                    `⚠ Hyperskill rejected submission${data.submissionId ? ` #${data.submissionId}` : ''}`,
                  )
                : s.red('✗ Submission recorded as failed');
          const lines = [
            headline,
            `  Submission ID: ${data.submissionId ?? 'N/A'}`,
            `  Status:        ${data.status}`,
            `  Feedback:      ${data.feedback}`,
          ];
          if (res.submissionRejected && res.submissionRejectionReason) {
            lines.push(`  Rejection:     ${res.submissionRejectionReason}`);
          }
          if (res.details && res.details !== res.message) {
            lines.push('', s.dim(res.details));
          }
          return lines.join('\n');
        });
      }

      case 'submissions': {
        const project = await loadProject(parsed.cwd);
        const stage = project.stages[project.currentStageIndex - 1];
        if (!stage) throw new Error('No active stage found');
        const limit = getIntFlag(parsed.flags, 'limit') ?? 20;
        const profile = await api.getCurrentProfile();
        const subs = await api.getSubmissions(profile.id, stage.stepId, limit);

        const data = {
          stepId: stage.stepId,
          submissions: subs.map((sub) => {
            const reply = (sub.reply ?? {}) as Record<string, unknown>;
            const rawSolution = Array.isArray(reply.solution) ? reply.solution : [];
            const files = rawSolution.map((f) => {
              const rec = f as Record<string, unknown>;
              return {
                name: String(rec.name ?? ''),
                text: String(rec.text ?? ''),
                isVisible: rec.is_visible !== false,
              };
            });
            return {
              id: sub.id,
              time: sub.time ?? '',
              status: sub.status ?? 'unknown',
              score: reply.score !== undefined ? String(reply.score) : sub.status === 'correct' ? '1' : '0',
              feedback: extractSubmissionFeedbackMessage(sub),
              files,
            };
          }),
        };

        return emitSuccess(data, () => {
          const lines = [s.bold(`Submissions for step #${data.stepId} (${data.submissions.length})`)];
          for (const sub of data.submissions) {
            lines.push(
              `  #${sub.id}  ${formatStatusBadge(sub.status, s)}  ${s.dim(sub.time)}  ${sub.feedback ? sub.feedback.split('\n')[0] : ''}`,
            );
          }
          return lines.join('\n');
        });
      }

      case 'history': {
        const project = await loadProject(parsed.cwd);
        const limit = getIntFlag(parsed.flags, 'limit') ?? 50;
        const cursor = getStringFlag(parsed.flags, 'cursor');
        const search = getStringFlag(parsed.flags, 'search');
        const stageFlag = getStringFlag(parsed.flags, 'stage');

        let refFilter: string | 'ALL' | undefined;
        if (stageFlag) {
          if (stageFlag.toLowerCase() === 'all') {
            refFilter = 'ALL';
          } else {
            const idx = Number.parseInt(stageFlag, 10);
            if (Number.isNaN(idx) || idx < 1 || idx > project.stages.length) {
              throw new RangeError(`Stage ${stageFlag} is out of range (1..${project.stages.length})`);
            }
            refFilter = project.stages[idx - 1].storageRef;
          }
        } else {
          const active = project.stages[project.currentStageIndex - 1];
          refFilter = active?.storageRef ?? 'ALL';
        }

        const page = await getCommitHistoryPage(project.storage, {
          refFilter,
          pageSize: limit,
          cursor,
          searchQuery: search,
        });

        const data = {
          ref: page.ref,
          totalLoaded: page.totalLoaded,
          nextCursor: page.nextCursor,
          commits: page.items.map((c) => ({
            hash: c.hash,
            shortHash: c.shortHash,
            timestamp: c.timestampMs,
            isoTime: c.isoTime,
            message: c.message,
            isMerge: c.isMerge,
            parents: c.parentHashes,
            fileCount: c.fileCount,
          })),
        };

        return emitSuccess(data, () => {
          const lines = [
            s.bold(`History for ${data.ref} (${data.commits.length} shown)`),
          ];
          for (const c of data.commits) {
            const mergeBadge = c.isMerge ? s.magenta(' [merge]') : '';
            lines.push(
              `  ${s.yellow(c.shortHash)} ${s.dim(c.isoTime.replace('T', ' ').slice(0, 19))}${mergeBadge} (${c.fileCount} files) ${c.message || '(no message)'}`,
            );
          }
          if (data.nextCursor) {
            lines.push(
              '',
              s.dim(`More commits available. Next page: hyperskill history --cursor ${data.nextCursor}`),
            );
          }
          return lines.join('\n');
        });
      }

      case 'diff': {
        const commitArg = parsed.positionals[0];
        if (!commitArg) {
          throw new Error('Usage: hyperskill diff <commitHash> [--file <relPath>] [--include-tests]');
        }
        const project = await loadProject(parsed.cwd);
        const fileFilter = getStringFlag(parsed.flags, 'file');
        const includeTestAndHidden = getBoolFlag(parsed.flags, 'include-tests');
        const diffRes = await diffWorkspaceAgainstCommit(project, commitArg, {
          file: fileFilter,
          includeTestAndHidden,
        });

        const data = {
          commitHash: diffRes.commitHash,
          shortHash: diffRes.shortHash,
          timestamp: diffRes.timestampMs,
          message: diffRes.message,
          summary: diffRes.summary,
          files: diffRes.files.map((f) => ({
            path: f.path,
            status: f.status,
            diskContent: f.diskContent,
            snapshotContent: f.snapshotContent,
            unifiedDiff: f.unifiedDiff,
          })),
        };

        return emitSuccess(data, () => {
          const lines = [
            `${s.bold(`Diff vs ${data.shortHash}`)} ${s.dim(data.message)}`,
            `Summary: ${s.green(`+${data.summary.added} added`)}, ${s.yellow(`~${data.summary.modified} modified`)}, ${s.red(`-${data.summary.deleted} deleted`)}, ${s.dim(`=${data.summary.unchanged} unchanged`)}`,
            '',
          ];
          if (diffRes.isIdentical) {
            lines.push(s.dim('Workspace matches commit snapshot identically.'));
          } else {
            for (const f of data.files) {
              lines.push(`${formatDiffStatusBadge(f.status, s)} ${s.bold(f.path)}`);
              if (f.unifiedDiff && f.status !== 'UNCHANGED') {
                lines.push(colorizeUnifiedDiff(f.unifiedDiff, s), '');
              }
            }
          }
          return lines.join('\n');
        });
      }

      case 'restore': {
        const commitArg = parsed.positionals[0];
        if (!commitArg) {
          throw new Error('Usage: hyperskill restore <commitHash> [--file <relPath>...] [--all] [--exact]');
        }
        const project = await loadProject(parsed.cwd);
        const files = getStringArrayFlag(parsed.flags, 'file');
        const all = getBoolFlag(parsed.flags, 'all') || files.length === 0;
        const exact = getBoolFlag(parsed.flags, 'exact');

        const res = await restoreFromCommit(project, commitArg, {
          files: files.length > 0 ? files : undefined,
          all,
          removeFilesNotInSnapshot: exact,
        });

        const data = {
          restoredFiles: res.restoredFiles,
          newCommitHash: res.newCommitHash,
        };

        return emitSuccess(data, () => {
          const lines = [
            `${s.green('✓ Restored')} ${data.restoredFiles.length} file(s) from ${s.yellow(commitArg.slice(0, 7))}`,
            `  New commit: ${s.yellow(data.newCommitHash.slice(0, 7))}`,
          ];
          for (const f of data.restoredFiles) {
            lines.push(`  • ${f}`);
          }
          return lines.join('\n');
        });
      }

      case 'pull-submission':
      case 'pull': {
        const project = await loadProject(parsed.cwd);
        if (!io.api) {
          await auth.getValidAccessToken();
        }
        const rawSubId = parsed.positionals[0];
        let submissionId: number | undefined;
        if (rawSubId !== undefined) {
          submissionId = Number.parseInt(rawSubId, 10);
          if (Number.isNaN(submissionId) || submissionId <= 0) {
            throw new Error(`Invalid submission ID: "${rawSubId}"`);
          }
        }
        const stageIndex = getIntFlag(parsed.flags, 'stage');
        const solvedOnly = getBoolFlag(parsed.flags, 'solved-only');

        const res = await pullSubmissionFromRemote(api, project, {
          submissionId,
          stageIndex,
          solvedOnly,
        });

        const data = {
          submissionId: res.submissionId,
          stageIndex: res.stageIndex,
          fromStageIndex: res.fromStageIndex,
          status: res.status,
          time: res.time,
          filesWritten: res.filesWritten,
          backupCommitHash: res.backupCommitHash,
          newCommitHash: res.newCommitHash,
        };

        return emitSuccess(data, () => {
          const fromNote =
            data.fromStageIndex !== data.stageIndex
              ? ` (from stage ${data.fromStageIndex})`
              : '';
          const lines = [
            `${s.green('✓ Pulled submission')} #${data.submissionId} (${data.status}) into stage ${data.stageIndex}${fromNote}`,
            `  Files written: ${data.filesWritten.length}`,
            `  Backup commit: ${data.backupCommitHash ? s.yellow(data.backupCommitHash.slice(0, 7)) : s.dim('none')}`,
            `  New commit:    ${s.yellow(data.newCommitHash.slice(0, 7))}`,
          ];
          for (const f of data.filesWritten) {
            lines.push(`  • ${f}`);
          }
          return lines.join('\n');
        });
      }

      case 'sync': {
        const project = await loadProject(parsed.cwd);
        if (!io.api) {
          await auth.getValidAccessToken();
        }
        const pullSubmissions = getBoolFlag(parsed.flags, 'pull-submissions');
        const jumpToLatest = getBoolFlag(parsed.flags, 'latest');
        const rawStrategy = getStringFlag(parsed.flags, 'strategy') ?? 'keep';
        if (!['keep', 'replace', 'merge'].includes(rawStrategy)) {
          throw new Error(`Invalid --strategy "${rawStrategy}" (expected keep, replace, or merge)`);
        }
        const strategy = rawStrategy as ConflictStrategy;

        const res = await syncProjectWithRemote(api, project, {
          pullSubmissions,
          jumpToLatest,
          strategy,
        });
        const data = {
          updatedStages: res.updatedStages,
          latestActiveStage: res.latestActiveStage,
          switchedToStage: res.switchedToStage,
          pulledSubmissionId: res.pulledSubmissionId,
          filesWritten: res.filesWritten,
          message: res.message,
        };
        return emitSuccess(data, () => {
          const lines = [`${s.green('✓')} ${data.message}`];
          if (data.switchedToStage !== null) {
            lines.push(`  Switched to stage ${data.switchedToStage}`);
          }
          if (data.pulledSubmissionId !== null) {
            lines.push(
              `  Pulled submission #${data.pulledSubmissionId} (${data.filesWritten.length} file(s))`,
            );
          }
          return lines.join('\n');
        });
      }

      case 'doctor': {
        const isTermux = isTermuxEnvironment();
        const [git, java, python, go, cargo, nvim, termuxOpenUrl] = await Promise.all([
          probeTool('git', ['--version']),
          probeTool('java', ['-version']),
          probeTool(process.platform === 'win32' ? 'python' : 'python3', ['--version']),
          probeTool('go', ['version']),
          probeTool('cargo', ['--version']),
          probeTool('nvim', ['--version']),
          isTermux ? probeTool('which', ['termux-open-url']) : Promise.resolve({ available: false }),
        ]);

        const sqliteCheck = await new AuthorContentsStorage(parsed.cwd).isSqliteAvailable();
        const creds = await auth.store.loadCredentials();
        const projectRoot = await findProjectRoot(parsed.cwd);
        let projectSummary: Record<string, unknown> | null = null;
        if (projectRoot) {
          try {
            const p = await loadProject(projectRoot);
            projectSummary = {
              found: true,
              root: p.projectRoot,
              title: p.courseInfo.title,
              language: p.courseInfo.programming_language,
              currentStage: p.currentStageIndex,
              totalStages: p.stages.length,
            };
          } catch (e) {
            projectSummary = { found: true, root: projectRoot, error: (e as Error).message };
          }
        } else {
          projectSummary = { found: false };
        }

        const data = {
          node: process.version,
          platform: process.platform,
          isTermux,
          tools: {
            git,
            java,
            python,
            go,
            cargo,
            nvim,
            nodeSqlite: { available: sqliteCheck },
            ...(isTermux ? { termuxOpenUrl } : {}),
          },
          auth: {
            authenticated: creds !== null,
            userId: creds?.user?.id ?? null,
            fullname: creds?.user?.fullname ?? null,
          },
          project: projectSummary,
        };

        return emitSuccess(data, () => {
          const mark = (ok: boolean) => (ok ? s.green('✓') : s.dim('✗'));
          const lines = [
            s.bold('Hyperskill Anywhere Doctor'),
            `  Node:      ${s.green(data.node)}`,
            `  Platform:  ${data.platform}${data.isTermux ? s.cyan(' (Android Termux)') : ''}`,
            `  SQLite:    ${mark(sqliteCheck)} node:sqlite`,
            '',
            s.bold('Toolchains:'),
            `  ${mark(git.available)} git     ${s.dim(git.version ?? 'not found')}`,
            `  ${mark(java.available)} java    ${s.dim(java.version ?? 'not found')}`,
            `  ${mark(python.available)} python  ${s.dim(python.version ?? 'not found')}`,
            `  ${mark(go.available)} go      ${s.dim(go.version ?? 'not found')}`,
            `  ${mark(cargo.available)} cargo   ${s.dim(cargo.version ?? 'not found')}`,
            `  ${mark(nvim.available)} nvim    ${s.dim(nvim.version ?? 'not found')}`,
            '',
            s.bold('Session & Project:'),
            `  Auth:      ${data.auth.authenticated ? s.green(`Logged in (${data.auth.fullname || `#${data.auth.userId}`})`) : s.yellow('Not logged in')}`,
            `  Project:   ${projectSummary?.found ? s.cyan(String(projectSummary.title ?? projectSummary.root)) : s.dim('None in current directory')}`,
          ];
          return lines.join('\n');
        });
      }

      default:
        throw new Error(`Unknown command "${parsed.command}". Run "hyperskill --help" for usage.`);
    }
  } catch (err) {
    const mapped = mapErrorCode(err);
    const envelope: CliEnvelopeError = { ok: false, error: mapped };
    if (parsed.json) {
      io.stdout(`${JSON.stringify(envelope)}\n`);
    } else {
      io.stderr(`${s.red(`Error [${mapped.code}]:`)} ${mapped.message}\n`);
    }
    return { exitCode: 1, envelope };
  }
}
