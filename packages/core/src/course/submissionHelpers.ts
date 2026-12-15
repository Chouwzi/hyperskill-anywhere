import { HyperskillApiError, type HyperskillApiClient } from '../api/client';
import type { HyperskillUserInfo, StepikBasedSubmission } from '../api/types';
import { isExcludedWorkspacePath, isTestFilePath, normalizeRelPath } from '../storage';
import type { CheckStatus, TaskInfoYaml } from './types';

export interface StageCompletionLike {
  is_completed?: boolean;
  completed?: boolean;
  status?: CheckStatus | string;
  taskInfo?: { status?: CheckStatus | string };
  step?: number;
  stepId?: number;
}

/**
 * Returns the 1-based index of the first uncompleted stage.
 * - If all stages are completed, returns `stages.length`.
 * - If no stages are completed (or `stages` is empty), returns `1`.
 * - If `submissions` is provided, any stage whose `step`/`stepId` has a submission with
 *   `status === 'correct'` is also treated as completed even if `is_completed` has not refreshed yet.
 */
export function getLatestActiveStageIndex(
  stages: readonly StageCompletionLike[],
  submissions?: readonly StepikBasedSubmission[] | ReadonlyMap<number, readonly StepikBasedSubmission[]>,
): number {
  if (stages.length === 0) return 1;

  const solvedStepIds = new Set<number>();
  if (submissions) {
    if (Array.isArray(submissions)) {
      for (const sub of submissions) {
        if (sub.status === 'correct' && typeof sub.step === 'number' && sub.step > 0) {
          solvedStepIds.add(sub.step);
        }
      }
    } else {
      const subMap = submissions as ReadonlyMap<number, readonly StepikBasedSubmission[]>;
      for (const [stepId, list] of subMap) {
        if (stepId > 0 && list.some((s) => s.status === 'correct')) {
          solvedStepIds.add(stepId);
        }
      }
    }
  }

  for (let i = 0; i < stages.length; i++) {
    const st = stages[i];
    const stepId = st.stepId ?? st.step;
    const completed =
      Boolean(st.is_completed) ||
      Boolean(st.completed) ||
      st.status === 'Solved' ||
      st.taskInfo?.status === 'Solved' ||
      (typeof stepId === 'number' && stepId > 0 && solvedStepIds.has(stepId));
    if (!completed) {
      return i + 1;
    }
  }

  return stages.length;
}

export function compareSubmissionsNewestFirst(
  a: StepikBasedSubmission,
  b: StepikBasedSubmission,
): number {
  const ta = a.time ? Date.parse(a.time) : Number.NaN;
  const tb = b.time ? Date.parse(b.time) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return tb - ta;
  }
  return b.id - a.id;
}

export function groupSubmissionsByStep(
  submissions: readonly StepikBasedSubmission[],
  defaultStepId?: number,
): Map<number, StepikBasedSubmission[]> {
  const grouped = new Map<number, StepikBasedSubmission[]>();
  for (const sub of submissions) {
    const stepId = typeof sub.step === 'number' && sub.step > 0 ? sub.step : defaultStepId;
    if (!stepId || stepId <= 0) continue;
    const list = grouped.get(stepId);
    if (list) {
      list.push(sub);
    } else {
      grouped.set(stepId, [sub]);
    }
  }
  for (const list of grouped.values()) {
    list.sort(compareSubmissionsNewestFirst);
  }
  return grouped;
}

function isSafeSubmissionRelPath(rawName: string): boolean {
  const trimmed = rawName.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    return false;
  }
  const rawSegments = trimmed.replace(/\\/g, '/').split('/');
  if (rawSegments.some((seg) => seg === '..')) return false;
  const norm = normalizeRelPath(trimmed);
  if (!norm || isExcludedWorkspacePath(norm)) return false;
  return true;
}

const PROJECT_ROOT_BUILD_FILENAMES = new Set([
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
  'gradle.properties',
  'local.properties',
  'gradlew',
  'gradlew.bat',
  'gradle-wrapper.jar',
  'gradle-wrapper.properties',
  'pom.xml',
  'course-info.yaml',
  'course-remote-info.yaml',
  'lesson-info.yaml',
  'task-info.yaml',
  'task-remote-info.yaml',
]);

const PROJECT_ROOT_BUILD_DIR_PREFIXES = ['gradle/', 'util/'];

/**
 * Returns true if `relPath` is a project-root build, Gradle wrapper, or course metadata file
 * that must not be written into a stage `<lesson>/task/` directory or `task-info.yaml`.
 */
export function isProjectRootBuildOrConfigFile(
  relPath: string,
  courseAdditionalPaths?: ReadonlySet<string>,
): boolean {
  const norm = normalizeRelPath(relPath);
  if (!norm) return true;
  const lower = norm.toLowerCase();
  const base = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
  if (PROJECT_ROOT_BUILD_FILENAMES.has(lower) || PROJECT_ROOT_BUILD_FILENAMES.has(base)) {
    return true;
  }
  for (const prefix of PROJECT_ROOT_BUILD_DIR_PREFIXES) {
    if (lower === prefix.slice(0, -1) || lower.startsWith(prefix)) {
      return true;
    }
  }
  if (courseAdditionalPaths && courseAdditionalPaths.has(norm)) {
    return true;
  }
  return false;
}

function isBlockedByTaskInfo(
  normPath: string,
  taskInfo: TaskInfoYaml | null | undefined,
  testDirs: string[],
): boolean {
  if (isProjectRootBuildOrConfigFile(normPath)) return true;
  if (isTestFilePath(normPath, testDirs)) return true;
  const tf = taskInfo?.files.find((f) => normalizeRelPath(f.name) === normPath);
  if (tf && (!tf.visible || tf.editable === false || tf.propagatable === false)) {
    return true;
  }
  return false;
}

/**
 * Extracts visible, non-test, propagatable source files from a Hyperskill submission.
 * Supports both `EduTaskReply` (`reply.solution`) and `CodeTaskReply` (`reply.code`).
 */
export function extractSubmissionVisibleFiles(
  submission: StepikBasedSubmission,
  taskInfo: TaskInfoYaml | null | undefined,
  testDirs: string[],
): Map<string, string> {
  const files = new Map<string, string>();
  const reply = submission.reply;
  if (!reply || typeof reply !== 'object') return files;

  const rawSolution = (reply as Record<string, unknown>).solution;
  if (Array.isArray(rawSolution) && rawSolution.length > 0) {
    for (const item of rawSolution) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.name !== 'string' || typeof rec.text !== 'string') continue;
      if (rec.is_visible === false) continue;
      if (!isSafeSubmissionRelPath(rec.name)) continue;
      const norm = normalizeRelPath(rec.name);
      if (isBlockedByTaskInfo(norm, taskInfo, testDirs)) continue;
      files.set(norm, rec.text);
    }
    return files;
  }

  const rawCode = (reply as Record<string, unknown>).code;
  if (typeof rawCode === 'string') {
    const primaryFile = taskInfo?.files.find((tf) => {
      const norm = normalizeRelPath(tf.name);
      return tf.visible && tf.editable !== false && tf.propagatable !== false && !isTestFilePath(norm, testDirs);
    });
    if (primaryFile) {
      const norm = normalizeRelPath(primaryFile.name);
      if (isSafeSubmissionRelPath(norm)) {
        files.set(norm, rawCode);
      }
    }
  }

  return files;
}

export interface SelectedStageSubmission {
  submission: StepikBasedSubmission;
  files: Map<string, string>;
}

export function selectSubmissionForStage(
  submissions: readonly StepikBasedSubmission[],
  taskInfo: TaskInfoYaml | null | undefined,
  testDirs: string[],
  options: { preferSolved?: boolean; solvedOnly?: boolean } = {},
): SelectedStageSubmission | null {
  if (submissions.length === 0) return null;
  const sorted = [...submissions].sort(compareSubmissionsNewestFirst);

  const pickFrom = (candidates: StepikBasedSubmission[]): SelectedStageSubmission | null => {
    for (const sub of candidates) {
      const files = extractSubmissionVisibleFiles(sub, taskInfo, testDirs);
      if (files.size > 0) {
        return { submission: sub, files };
      }
    }
    return null;
  };

  if (options.solvedOnly) {
    return pickFrom(sorted.filter((s) => s.status === 'correct'));
  }
  if (options.preferSolved) {
    const solvedPick = pickFrom(sorted.filter((s) => s.status === 'correct'));
    if (solvedPick) return solvedPick;
  }
  return pickFrom(sorted);
}

export async function resolveCurrentUserProfile(api: HyperskillApiClient): Promise<HyperskillUserInfo> {
  if (typeof api.getCurrentProfile === 'function') {
    return api.getCurrentProfile();
  }
  return api.getCurrentUser();
}

export async function fetchSubmissionsGroupedByStep(
  api: HyperskillApiClient,
  userId: number,
  stepIds: number[],
): Promise<Map<number, StepikBasedSubmission[]>> {
  const uniqueSteps = Array.from(new Set(stepIds.filter((id) => Number.isInteger(id) && id > 0)));
  if (uniqueSteps.length === 0) return new Map();

  const fetchBatch = async (ids: number[]): Promise<StepikBasedSubmission[]> => {
    if (typeof api.getSubmissions === 'function') {
      return api.getSubmissions(userId, ids);
    }
    return api.getSubmissionsForSteps(userId, ids);
  };

  try {
    const subs = await fetchBatch(uniqueSteps);
    if (uniqueSteps.length === 1) {
      return groupSubmissionsByStep(subs, uniqueSteps[0]);
    }
    const missingStepField = subs.some((s) => typeof s.step !== 'number' || s.step <= 0);
    if (!missingStepField) {
      return groupSubmissionsByStep(subs);
    }
  } catch (err) {
    if (!(err instanceof HyperskillApiError && err.status === 400) || uniqueSteps.length <= 1) {
      throw err;
    }
  }

  // Fallback for single-step API backends or responses omitting `step` on multi-step queries
  const combined: StepikBasedSubmission[] = [];
  for (const stepId of uniqueSteps) {
    const perStep = await fetchBatch([stepId]);
    for (const sub of perStep) {
      combined.push(typeof sub.step === 'number' && sub.step > 0 ? sub : { ...sub, step: stepId });
    }
  }
  return groupSubmissionsByStep(combined);
}
