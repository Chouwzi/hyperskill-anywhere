import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  pollSubmissionResult,
  selectCodeSubmissionLanguage,
  submitAndWaitViaCentrifugo,
  type CodeTaskReplyPayload,
  type EduTaskReplyPayload,
  type HyperskillApiClient,
  type QuizReplyPayload,
  type SolutionFilePayload,
  type StepikBasedSubmission,
  type SubmissionCreateRequest,
  type WebSocketCtorLike,
} from '../api';
import {
  autoSaveCurrentStage,
  formatHyperskillDate,
  isProjectRootBuildOrConfigFile,
  recreateCanonicalTestFiles,
  writeCourseRemoteInfoFile,
  writeTaskInfoFile,
  type CheckStatus,
  type LoadedProject,
  type LoadedStage,
} from '../course';
import {
  decodeXmlEntities,
  defaultCommandExecutor,
  runLocalTaskCheck,
  type CommandExecutor,
  type LocalCheckResult,
  type LocalCheckStatus,
  type TestCaseResult,
} from '../runners';
import { isTestFilePath, normalizeRelPath, shouldEncodeBinaryByPath } from '../storage';

export const MAX_SOLUTION_FILE_SIZE = 5_242_880; // 5 MiB exact cap (SubmissionUtils.MAX_FILE_SIZE)
export const REPLY_FORMAT_VERSION = 21;

export function extractSubmissionFeedbackMessage(submission: StepikBasedSubmission): string {
  if (typeof submission.hint === 'string' && submission.hint.trim().length > 0) {
    return submission.hint.trim();
  }
  if (typeof submission.feedback === 'string' && submission.feedback.trim().length > 0) {
    return submission.feedback.trim();
  }
  if (
    submission.feedback &&
    typeof submission.feedback === 'object' &&
    typeof submission.feedback.message === 'string' &&
    submission.feedback.message.trim().length > 0
  ) {
    return submission.feedback.message.trim();
  }
  return '';
}

/**
 * Exact implementation of HyperskillCheckConnector.toCheckResult(StepikBasedSubmission) (Section 4.8).
 */
export function interpretSubmissionResult(submission: StepikBasedSubmission): {
  passed: boolean;
  status: CheckStatus;
  message: string;
} {
  const hint = typeof submission.hint === 'string' && submission.hint.trim().length > 0
    ? submission.hint.trim()
    : '';
  const fbMsg = extractSubmissionFeedbackMessage(submission);

  if (submission.status === null || submission.status === undefined) {
    return { passed: false, status: 'Unchecked', message: fbMsg || 'Failed to check submission' };
  }
  if (submission.status === 'evaluation') {
    return {
      passed: false,
      status: 'Unchecked',
      message: 'Failed to get check result from Hyperskill (timed out while evaluating)',
    };
  }
  if (submission.status === 'rejected') {
    return {
      passed: false,
      status: 'Unchecked',
      message: fbMsg || 'Solution rejected by Hyperskill',
    };
  }
  if (submission.status === 'wrong') {
    return {
      passed: false,
      status: 'Failed',
      message: hint || fbMsg || 'Wrong solution',
    };
  }
  return {
    passed: true,
    status: 'Solved',
    message: hint || fbMsg || 'Correct solution',
  };
}

/**
 * Exact implementation of HyperskillCheckConnector.rejectionMessage (Section 4.3 Step 5).
 */
export function getEduSubmissionRejectionReason(
  submission: StepikBasedSubmission,
  localStatus: LocalCheckStatus,
): string | null {
  if (
    submission.status === null ||
    submission.status === undefined ||
    submission.status === 'evaluation' ||
    submission.status === 'correct'
  ) {
    return null;
  }
  const msg = extractSubmissionFeedbackMessage(submission);
  if (submission.status === 'rejected') {
    return msg || 'Submission rejected by Hyperskill';
  }
  if (submission.status === 'wrong' && localStatus === 'Failed') {
    // Server accepted our failed local check submission (score: "0")
    return null;
  }
  if (msg) return msg;
  if (localStatus === 'Solved') {
    return `Submission rejected by Hyperskill (status: ${submission.status})`;
  }
  return null;
}

/**
 * Collects SolutionFile[] matching SubmissionUtils.getSolutionFiles (Section 4.3 Step 2):
 * - Includes all task.taskFiles (visible source files, learner-created files, AND test files)
 * - Skips missing files, files > 5 MiB, and binary files
 * - Normalizes line endings to LF (`\n`)
 * - Computes `is_visible = !isTestFilePath(name) && taskFile.visible`
 */
export async function collectSolutionFiles(
  project: LoadedProject,
  stage: LoadedStage,
): Promise<SolutionFilePayload[]> {
  const testDirs = project.languageSpec.testDirs;
  const collected: SolutionFilePayload[] = [];

  for (const tf of stage.taskInfo.files) {
    const norm = normalizeRelPath(tf.name);
    if (isProjectRootBuildOrConfigFile(norm)) continue;
    const absPath = path.join(project.taskDirPath, norm);
    if (!fsSync.existsSync(absPath)) continue;
    if (tf.is_binary || shouldEncodeBinaryByPath(norm)) continue;

    const stat = await fs.stat(absPath);
    if (!stat.isFile() || stat.size > MAX_SOLUTION_FILE_SIZE) continue;

    const rawBytes = await fs.readFile(absPath);
    // Skip binary files containing NUL bytes (matching IntelliJ FileDocumentManager returning null)
    if (rawBytes.includes(0)) continue;

    const text = rawBytes.toString('utf8').replace(/\r\n/g, '\n');
    const isTest = isTestFilePath(norm, testDirs);
    collected.push({
      name: norm,
      text,
      is_visible: !isTest && tf.visible,
    });
  }

  if (collected.length === 0) {
    throw new Error('No files were collected to post solution');
  }
  return collected;
}

export function buildEduTaskSubmissionPayload(
  attemptId: number,
  solutionFiles: SolutionFilePayload[],
  checkResult: Pick<LocalCheckResult, 'status' | 'message' | 'details'>,
): SubmissionCreateRequest {
  const unescapedMsg = decodeXmlEntities(checkResult.message ?? '');
  const feedbackText =
    checkResult.details && checkResult.details !== checkResult.message
      ? `${unescapedMsg}\n${checkResult.details}`
      : unescapedMsg;

  const reply: EduTaskReplyPayload = {
    score: checkResult.status === 'Solved' ? '1' : '0',
    solution: solutionFiles,
    feedback: { message: feedbackText },
    version: REPLY_FORMAT_VERSION,
  };
  return { attempt: attemptId, reply };
}

export function buildRemoteEduTaskSubmissionPayload(
  attemptId: number,
  solutionFiles: SolutionFilePayload[],
  checkProfile: string,
): SubmissionCreateRequest {
  if (!checkProfile.trim()) {
    throw new Error('RemoteEduTask requires a non-empty check_profile');
  }
  const reply: EduTaskReplyPayload = {
    score: '',
    solution: solutionFiles,
    check_profile: checkProfile,
    feedback: null,
    version: REPLY_FORMAT_VERSION,
  };
  return { attempt: attemptId, reply };
}

export function buildCodeTaskSubmissionPayload(
  attemptId: number,
  code: string,
  language: string,
): SubmissionCreateRequest {
  const reply: CodeTaskReplyPayload = {
    code: code.replace(/\r\n/g, '\n'),
    language,
    version: REPLY_FORMAT_VERSION,
  };
  return { attempt: attemptId, reply };
}

/**
 * Builds a QuizTask submission payload.
 * CRITICAL: QuizReply (@JsonIgnoreProperties({"version"})) MUST OMIT `version`!
 */
export function buildQuizSubmissionPayload(
  attemptId: number,
  quizReply: QuizReplyPayload,
): SubmissionCreateRequest {
  const clean: Record<string, unknown> = { ...(quizReply as Record<string, unknown>) };
  delete clean.version;
  return {
    attempt: attemptId,
    reply: clean as QuizReplyPayload,
  };
}

export interface CheckAndSubmitOptions {
  api?: HyperskillApiClient;
  stageIndex?: number;
  noSubmit?: boolean;
  /** When true, only POST local EduTask/OutputTask/IdeTask results to Hyperskill if local checks passed. */
  submitOnlyOnPass?: boolean;
  quizReply?: QuizReplyPayload;
  commandExecutor?: CommandExecutor;
  webSocketCtor?: WebSocketCtorLike;
  sleepImpl?: (ms: number) => Promise<void>;
}

export interface CheckAndSubmitResult {
  passed: boolean;
  status: LocalCheckStatus;
  message: string;
  details?: string;
  testResults: TestCaseResult[];
  durationMs: number;
  submitted: boolean;
  submissionId: number | null;
  submissionRejected?: boolean;
  submissionRejectionReason?: string;
  localPassed?: boolean;
  localStatus?: LocalCheckStatus;
}

function buildRejectionDetails(
  local: Pick<LocalCheckResult, 'message' | 'details'>,
  submissionId: number,
  rejectionReason: string,
): string {
  const localBlocks: string[] = [];
  const trimmedMsg = (local.message ?? '').trim();
  const trimmedDetails = (local.details ?? '').trim();
  if (trimmedMsg && (!trimmedDetails || !trimmedDetails.includes(trimmedMsg))) {
    localBlocks.push(trimmedMsg);
  }
  if (trimmedDetails) {
    localBlocks.push(trimmedDetails);
  }

  const sections: string[] = [];
  if (localBlocks.length > 0) {
    sections.push(`Local check output:\n${localBlocks.join('\n')}`);
  }
  sections.push(`Hyperskill submission #${submissionId} rejected:\n${rejectionReason}`);
  return sections.join('\n\n');
}

/**
 * Full Check & Submit lifecycle matching CheckAction + HyperskillCheckListener (Section 4.1).
 */
export async function checkAndSubmitStage(
  project: LoadedProject,
  options: CheckAndSubmitOptions = {},
): Promise<CheckAndSubmitResult> {
  const start = Date.now();
  const stageIdx = options.stageIndex ?? project.currentStageIndex;
  const stage = project.stages[stageIdx - 1];
  if (!stage) {
    throw new RangeError(`Stage ${stageIdx} not found`);
  }

  // 1. Auto-save current workspace & restore canonical test files before checking
  await autoSaveCurrentStage(project);
  await recreateCanonicalTestFiles(project, stageIdx);

  // 2. Run local check
  const local = await runLocalTaskCheck(project, stageIdx, options.commandExecutor);

  let finalPassed = local.passed;
  let finalStatus: LocalCheckStatus = local.status;
  let finalMessage = local.message;
  let finalDetails = local.details;
  let submitted = false;
  let submissionId: number | null = null;
  let submissionRejected = false;
  let submissionRejectionReason: string | undefined;

  const persistStageState = async (): Promise<void> => {
    // Keep task-info.yaml strictly compatible with IntelliJ CheckStatus ('Unchecked'|'Solved'|'Failed')
    if (finalStatus !== 'Error') {
      stage.taskInfo.status = finalStatus;
    }
    stage.taskInfo.feedback = {
      message: finalMessage,
      time: formatHyperskillDate(),
      ...(local.expected !== undefined ? { expected: local.expected } : {}),
      ...(local.actual !== undefined ? { actual: local.actual } : {}),
    };
    await writeTaskInfoFile(stage.dirPath, stage.taskInfo);

    if (finalStatus === 'Solved' && project.courseRemoteInfo) {
      const remoteStage = project.courseRemoteInfo.stages[stageIdx - 1];
      if (remoteStage && !remoteStage.is_completed) {
        remoteStage.is_completed = true;
        stage.completed = true;
        await writeCourseRemoteInfoFile(project.projectRoot, project.courseRemoteInfo);
      }
    }
  };

  // 3. Submit / Remote check when requested and API client is available
  if (!options.noSubmit && options.api && stage.stepId > 0) {
    const taskType = stage.taskInfo.type;

    if (taskType === 'theory') {
      await options.api.completeStep(stage.stepId);
      finalPassed = true;
      finalStatus = 'Solved';
      finalMessage = 'Theory completed';
      submitted = true;
    } else if (taskType === 'remote_edu') {
      const checkProfile = stage.taskInfo.check_profile ?? '';
      const attempt = await options.api.createAttempt(stage.stepId);
      const solutionFiles = await collectSolutionFiles(project, stage);
      const payload = buildRemoteEduTaskSubmissionPayload(attempt.id, solutionFiles, checkProfile);
      const created = await options.api.createSubmission(payload);
      const finalSub = await pollSubmissionResult(options.api, created, {
        sleepImpl: options.sleepImpl,
      });
      const interpreted = interpretSubmissionResult(finalSub);
      finalPassed = interpreted.passed;
      finalStatus = interpreted.status;
      finalMessage = interpreted.message;
      submissionId = finalSub.id;
      if (finalSub.status === 'rejected') {
        submitted = false;
        submissionRejected = true;
        submissionRejectionReason = interpreted.message;
      } else {
        submitted = true;
      }
    } else if (taskType === 'code') {
      const profile = await options.api.getCurrentProfile();
      const visibleFile = stage.taskInfo.files.find((f) => f.visible);
      if (!visibleFile) {
        throw new Error('No visible source file found for CodeTask');
      }
      const code = await fs.readFile(path.join(project.taskDirPath, visibleFile.name), 'utf8');
      const submissionLang =
        stage.taskInfo.submission_language ??
        selectCodeSubmissionLanguage(project.languageSpec.requestLanguage);

      const finalSub = await submitAndWaitViaCentrifugo({
        api: options.api,
        userId: profile.id,
        webSocketCtor: options.webSocketCtor,
        sleepImpl: options.sleepImpl,
        submitOverHttp: async () => {
          const attempt = await options.api!.createAttempt(stage.stepId);
          const payload = buildCodeTaskSubmissionPayload(attempt.id, code, submissionLang);
          return options.api!.createSubmission(payload);
        },
      });
      const interpreted = interpretSubmissionResult(finalSub);
      finalPassed = interpreted.passed;
      finalStatus = interpreted.status;
      finalMessage = interpreted.message;
      submissionId = finalSub.id;
      if (finalSub.status === 'rejected') {
        submitted = false;
        submissionRejected = true;
        submissionRejectionReason = interpreted.message;
      } else {
        submitted = true;
      }
    } else if (!local.noLocalCheck) {
      // NEVER submit when runner failed to execute (e.g., ENOENT/timeout -> status === 'Error')
      // and respect submitOnlyOnPass when local tests did not pass.
      const canSubmitLocalResult =
        local.status !== 'Error' && (!options.submitOnlyOnPass || local.passed);

      if (canSubmitLocalResult) {
        // Local EduTask / OutputTask / IdeTask -> post local result with score "1"|"0" + version 21
        const attempt = await options.api.createAttempt(stage.stepId);
        const solutionFiles = await collectSolutionFiles(project, stage);
        const payload = buildEduTaskSubmissionPayload(attempt.id, solutionFiles, local);
        const sub = await options.api.createSubmission(payload);
        submissionId = sub.id;

        const rejection = getEduSubmissionRejectionReason(sub, local.status);
        if (rejection) {
          submitted = false;
          submissionRejected = true;
          submissionRejectionReason = rejection;
          finalPassed = false;
          if (local.status === 'Solved') {
            // Server rejected our passing local result: revert Solved -> Unchecked per Section 4.3 Step 5
            finalStatus = 'Unchecked';
            finalMessage = `Local tests passed, but Hyperskill rejected submission #${sub.id}: ${rejection}`;
          } else {
            // Preserve local failure status while reporting the server rejection clearly
            finalStatus = local.status;
            const localSummary = local.message.split(/\r?\n/)[0]?.trim() || local.message;
            finalMessage = `Local check failed (${localSummary}); Hyperskill also rejected submission #${sub.id}: ${rejection}`;
          }
          finalDetails = buildRejectionDetails(local, sub.id, rejection);
        } else {
          submitted = true;
        }
      }
    } else if (options.quizReply) {
      const attempt = await options.api.createAttempt(stage.stepId);
      const payload = buildQuizSubmissionPayload(attempt.id, options.quizReply);
      const created = await options.api.createSubmission(payload);
      const finalSub = await pollSubmissionResult(options.api, created, {
        sleepImpl: options.sleepImpl,
      });
      const interpreted = interpretSubmissionResult(finalSub);
      finalPassed = interpreted.passed;
      finalStatus = interpreted.status;
      finalMessage = interpreted.message;
      submissionId = finalSub.id;
      if (finalSub.status === 'rejected') {
        submitted = false;
        submissionRejected = true;
        submissionRejectionReason = interpreted.message;
      } else {
        submitted = true;
      }
    }
  }

  await persistStageState();

  return {
    passed: finalPassed,
    status: finalStatus,
    message: finalMessage,
    details: finalDetails,
    testResults: local.testResults,
    durationMs: Date.now() - start,
    submitted,
    submissionId,
    submissionRejected,
    ...(submissionRejectionReason !== undefined ? { submissionRejectionReason } : {}),
    localPassed: local.passed,
    localStatus: local.status,
  };
}
