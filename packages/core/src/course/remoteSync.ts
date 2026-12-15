import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import type { HyperskillApiClient } from '../api/client';
import type { StepikBasedSubmission } from '../api/types';
import {
  hasLearnerModification,
  normalizeRelPath,
  shouldEncodeBinaryByPath,
  type FileEntry,
} from '../storage';
import {
  buildFileEntryForTaskFile,
  collectStepRawFiles,
  getAuthorTemplatesForStage,
  isNonPropagatableFile,
  readTaskWorkspaceFiles,
} from './project';
import { switchStage } from './stageSwitcher';
import {
  extractSubmissionVisibleFiles,
  fetchSubmissionsGroupedByStep,
  getLatestActiveStageIndex,
  isProjectRootBuildOrConfigFile,
  resolveCurrentUserProfile,
  selectSubmissionForStage,
} from './submissionHelpers';
import type { ConflictStrategy, LoadedProject, LoadedStage } from './types';
import {
  formatHyperskillDate,
  writeCourseRemoteInfoFile,
  writeTaskInfoFile,
  writeTaskRemoteInfoFile,
} from './yaml';

export class NoRemoteSubmissionsError extends Error {
  readonly code = 'NO_SUBMISSIONS';
  constructor(message: string) {
    super(message);
    this.name = 'NoRemoteSubmissionsError';
  }
}

export interface PullSubmissionOptions {
  submissionId?: number;
  stageIndex?: number;
  solvedOnly?: boolean;
}

export interface PullSubmissionResult {
  submissionId: number;
  stageIndex: number;
  fromStageIndex: number;
  status: string;
  time: string;
  filesWritten: string[];
  backupCommitHash: string | null;
  newCommitHash: string;
}

async function writeTextWorkspaceFile(taskDirPath: string, relPath: string, content: string): Promise<void> {
  const absPath = path.join(taskDirPath, relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  if (fsSync.existsSync(absPath) && process.platform !== 'win32') {
    await fs.chmod(absPath, 0o644).catch(() => undefined);
  }
  await fs.writeFile(absPath, content, 'utf8');
}

async function savePrePullBackupCommit(
  project: LoadedProject,
  stage: LoadedStage,
  submissionId: number,
): Promise<string> {
  const testDirs = project.languageSpec.testDirs;
  const diskFiles = await readTaskWorkspaceFiles(project.taskDirPath);
  const authorTemplates = await getAuthorTemplatesForStage(project, stage);
  const existingSnapshot = await project.storage.getSnapshot(stage.storageRef);

  const fullSnap = new Map<string, FileEntry>();
  for (const [relPath, content] of diskFiles) {
    if (isProjectRootBuildOrConfigFile(relPath)) continue;
    const existing = existingSnapshot?.get(relPath);
    const learnerModified = existing ? hasLearnerModification(existing) : false;
    fullSnap.set(
      relPath,
      buildFileEntryForTaskFile(relPath, content, stage.taskInfo, testDirs, learnerModified),
    );
  }
  for (const [relPath, content] of authorTemplates) {
    if (isNonPropagatableFile(relPath, stage.taskInfo, testDirs) && !fullSnap.has(relPath)) {
      fullSnap.set(
        relPath,
        buildFileEntryForTaskFile(relPath, content, stage.taskInfo, testDirs, false),
      );
    }
  }

  await project.storage.init();
  const snapshotHash = await project.storage.saveSnapshotEntries(fullSnap);
  let parentHash = await project.storage.resolveRef(stage.storageRef);
  if (!parentHash && stage.index > 1) {
    const prevRef = project.stages[stage.index - 2]?.storageRef;
    if (prevRef) {
      parentHash = await project.storage.resolveRef(prevRef);
    }
  }

  const backupMsg = `Auto-save before pulling submission #${submissionId}`;
  const backupCommitHash = await project.storage.saveCommitObject(
    snapshotHash,
    parentHash ? [parentHash] : [],
    backupMsg,
  );
  await project.storage.updateRef(stage.storageRef, backupCommitHash);
  return backupCommitHash;
}

/**
 * Pulls a Hyperskill remote submission into the active stage workspace safely:
 * 1. Saves a pre-pull backup commit to `storage_v3`.
 * 2. Writes visible non-test files from `reply.solution` (or `reply.code`) to `<lesson>/task/`.
 * 3. Registers newly added learner-created files in `task-info.yaml`.
 * 4. Saves a new `storage_v3` commit with `learnerModified: true` on learner source files.
 */
export async function pullSubmissionFromRemote(
  api: HyperskillApiClient,
  project: LoadedProject,
  options: PullSubmissionOptions = {},
): Promise<PullSubmissionResult> {
  const activeStage = project.stages[project.currentStageIndex - 1];
  if (!activeStage) {
    throw new RangeError(`Invalid active stage index: ${project.currentStageIndex}`);
  }

  const sourceStageIndex = options.stageIndex ?? project.currentStageIndex;
  if (sourceStageIndex < 1 || sourceStageIndex > project.stages.length) {
    throw new RangeError(
      `Stage ${sourceStageIndex} is out of range (1..${project.stages.length})`,
    );
  }
  const sourceStage = project.stages[sourceStageIndex - 1];
  const testDirs = project.languageSpec.testDirs;

  let selectedSub: StepikBasedSubmission | null = null;
  let extractedFiles = new Map<string, string>();
  let fromStageIndex = sourceStageIndex;

  if (options.submissionId !== undefined) {
    // 1. Direct lookup via GET /api/submissions/{id}
    if (typeof api.getSubmission === 'function') {
      try {
        selectedSub = await api.getSubmission(options.submissionId);
      } catch {
        selectedSub = null;
      }
    }

    // 2. Fallback lookup via GET /api/submissions?user=...&step=...
    if (!selectedSub) {
      const profile = await resolveCurrentUserProfile(api);
      if (profile && !profile.is_guest && profile.id > 0) {
        const stageGrouped = await fetchSubmissionsGroupedByStep(api, profile.id, [sourceStage.stepId]);
        selectedSub =
          (stageGrouped.get(sourceStage.stepId) ?? []).find((s) => s.id === options.submissionId) ?? null;

        if (!selectedSub) {
          const allStepIds = project.stages.map((s) => s.stepId).filter((id) => id > 0);
          const allGrouped = await fetchSubmissionsGroupedByStep(api, profile.id, allStepIds);
          for (const subs of allGrouped.values()) {
            const match = subs.find((s) => s.id === options.submissionId);
            if (match) {
              selectedSub = match;
              break;
            }
          }
        }
      }
    }

    if (!selectedSub) {
      throw new Error(`Submission #${options.submissionId} not found`);
    }

    if (typeof selectedSub.step === 'number' && selectedSub.step > 0) {
      const matchedStage = project.stages.find((s) => s.stepId === selectedSub!.step);
      if (matchedStage) {
        fromStageIndex = matchedStage.index;
      }
    }

    extractedFiles = extractSubmissionVisibleFiles(selectedSub, activeStage.taskInfo, testDirs);
    if (extractedFiles.size === 0) {
      throw new Error(
        `Submission #${options.submissionId} contains no visible non-test files to pull`,
      );
    }
  } else {
    const profile = await resolveCurrentUserProfile(api);
    if (!profile || profile.is_guest || profile.id <= 0) {
      throw new Error('Authenticated Hyperskill account is required to pull submissions');
    }

    const grouped = await fetchSubmissionsGroupedByStep(api, profile.id, [sourceStage.stepId]);
    const directPick = selectSubmissionForStage(
      grouped.get(sourceStage.stepId) ?? [],
      activeStage.taskInfo,
      testDirs,
      { solvedOnly: options.solvedOnly },
    );

    if (directPick) {
      selectedSub = directPick.submission;
      extractedFiles = directPick.files;
      fromStageIndex = sourceStageIndex;
    } else if (sourceStageIndex > 1) {
      const precedingStages = project.stages.slice(0, sourceStageIndex - 1);
      const precedingStepIds = precedingStages.map((s) => s.stepId).filter((id) => id > 0);
      const prevGrouped = await fetchSubmissionsGroupedByStep(api, profile.id, precedingStepIds);

      for (let i = precedingStages.length - 1; i >= 0; i--) {
        const prevStage = precedingStages[i];
        const pick = selectSubmissionForStage(
          prevGrouped.get(prevStage.stepId) ?? [],
          activeStage.taskInfo,
          testDirs,
          { solvedOnly: options.solvedOnly, preferSolved: true },
        );
        if (pick) {
          selectedSub = pick.submission;
          extractedFiles = pick.files;
          fromStageIndex = prevStage.index;
          break;
        }
      }
    }

    if (!selectedSub || extractedFiles.size === 0) {
      throw new NoRemoteSubmissionsError(
        options.solvedOnly
          ? `No solved remote submissions with visible source files found for stage ${sourceStageIndex}`
          : `No remote submissions with visible source files found for stage ${sourceStageIndex}`,
      );
    }
  }

  // 1. Pre-pull non-destructive backup commit in storage_v3
  const backupCommitHash = await savePrePullBackupCommit(project, activeStage, selectedSub.id);

  // 2. Write all visible non-test files to `<lesson>/task/` (never overwrite canonical test/non-propagatable files)
  const filesWritten: string[] = [];
  for (const relPath of Array.from(extractedFiles.keys()).sort()) {
    if (isNonPropagatableFile(relPath, activeStage.taskInfo, testDirs)) continue;
    const content = extractedFiles.get(relPath)!;
    await writeTextWorkspaceFile(project.taskDirPath, relPath, content);
    filesWritten.push(relPath);
  }

  // 3. Sync active stage `task-info.yaml` adding any new learner-created files
  const authorTemplates = await getAuthorTemplatesForStage(project, activeStage);
  const authorSet = new Set(authorTemplates.keys());
  const existingTaskFiles = new Set(
    activeStage.taskInfo.files.map((f) => normalizeRelPath(f.name)),
  );
  let taskInfoDirty = false;
  for (const relPath of filesWritten) {
    if (!existingTaskFiles.has(relPath)) {
      activeStage.taskInfo.files.push({
        name: relPath,
        visible: true,
        learner_created: !authorSet.has(relPath),
      });
      existingTaskFiles.add(relPath);
      taskInfoDirty = true;
    }
  }
  if (taskInfoDirty) {
    await writeTaskInfoFile(activeStage.dirPath, activeStage.taskInfo);
  }

  // 4. Save new storage_v3 commit with `learnerModified: true` on all learner source files
  const finalDisk = await readTaskWorkspaceFiles(project.taskDirPath);
  const fullSnap = new Map<string, FileEntry>();
  for (const [relPath, content] of finalDisk) {
    if (isProjectRootBuildOrConfigFile(relPath)) continue;
    const nonProp = isNonPropagatableFile(relPath, activeStage.taskInfo, testDirs);
    fullSnap.set(
      relPath,
      buildFileEntryForTaskFile(relPath, content, activeStage.taskInfo, testDirs, !nonProp),
    );
  }
  for (const [relPath, content] of authorTemplates) {
    if (isNonPropagatableFile(relPath, activeStage.taskInfo, testDirs) && !fullSnap.has(relPath)) {
      fullSnap.set(
        relPath,
        buildFileEntryForTaskFile(relPath, content, activeStage.taskInfo, testDirs, false),
      );
    }
  }

  const snapshotHash = await project.storage.saveSnapshotEntries(fullSnap);
  const loadMsg = `Load submission from server for '${activeStage.title}' (submission #${selectedSub.id})`;
  const newCommitHash = await project.storage.saveCommitObject(
    snapshotHash,
    [backupCommitHash],
    loadMsg,
  );
  await project.storage.updateRef(activeStage.storageRef, newCommitHash);
  await project.storage.setHead(activeStage.storageRef);

  return {
    submissionId: selectedSub.id,
    stageIndex: activeStage.index,
    fromStageIndex,
    status: selectedSub.status ?? 'unknown',
    time: selectedSub.time ?? '',
    filesWritten,
    backupCommitHash,
    newCommitHash,
  };
}

export interface SyncProjectOptions {
  pullSubmissions?: boolean;
  jumpToLatest?: boolean;
  strategy?: ConflictStrategy;
}

export interface SyncProjectResult {
  updatedStages: number[];
  latestActiveStage: number;
  switchedToStage: number | null;
  pulledSubmissionId: number | null;
  filesWritten: string[];
  message: string;
}

/**
 * Syncs stage metadata, descriptions, completion flags, and canonical tests from Hyperskill API.
 * Optionally jumps to the latest active stage (`jumpToLatest`) and/or pulls the latest remote
 * submission (`pullSubmissions`) while preserving local work in `storage_v3`.
 */
export async function syncProjectWithRemote(
  api: HyperskillApiClient,
  project: LoadedProject,
  options: SyncProjectOptions = {},
): Promise<SyncProjectResult> {
  const projectId = project.courseRemoteInfo?.hyperskill_project.id;
  if (!projectId) {
    throw new Error('Cannot sync: course-remote-info.yaml is missing hyperskill_project.id');
  }

  const remoteStages = await api.getStages(projectId);
  const stepIds = remoteStages.map((s) => s.step);
  const steps = await api.getSteps(stepIds);
  const stepById = new Map(steps.map((s) => [s.id, s]));

  // Best-effort check of submissions so stages with `status === 'correct'` are reflected immediately
  let submissionsByStep = new Map<number, StepikBasedSubmission[]>();
  try {
    const profile = await resolveCurrentUserProfile(api);
    if (profile && !profile.is_guest && profile.id > 0) {
      submissionsByStep = await fetchSubmissionsGroupedByStep(api, profile.id, stepIds);
    }
  } catch {
    submissionsByStep = new Map();
  }

  const updatedStages: number[] = [];
  const authorUpdates = new Map<string, Buffer | string>();

  for (let i = 0; i < Math.min(remoteStages.length, project.stages.length); i++) {
    const remote = remoteStages[i];
    const localStage = project.stages[i];
    const step = stepById.get(remote.step);
    const stepSubs = submissionsByStep.get(remote.step) ?? [];
    const effectiveCompleted =
      Boolean(remote.is_completed) || stepSubs.some((s) => s.status === 'correct');
    let stageChanged = false;

    if (project.courseRemoteInfo && project.courseRemoteInfo.stages[i]) {
      if (project.courseRemoteInfo.stages[i].is_completed !== effectiveCompleted) {
        project.courseRemoteInfo.stages[i].is_completed = effectiveCompleted;
        stageChanged = true;
      }
    }

    if (localStage.completed !== effectiveCompleted) {
      localStage.completed = effectiveCompleted;
    }

    if (effectiveCompleted && localStage.taskInfo.status !== 'Solved') {
      localStage.taskInfo.status = 'Solved';
      localStage.completed = true;
      stageChanged = true;
    }

    if (step) {
      const bodyHtml = step.block?.text ?? step.block?.options?.description_text ?? '';
      if (bodyHtml) {
        const wrappedHtml = bodyHtml.includes('class="step-text"')
          ? bodyHtml
          : `<div class="step-text">\n${bodyHtml}\n</div>\n`;
        const htmlPath = path.join(localStage.dirPath, 'task.html');
        const oldHtml = await fs.readFile(htmlPath, 'utf8').catch(() => '');
        if (oldHtml !== wrappedHtml) {
          await fs.writeFile(htmlPath, wrappedHtml, 'utf8');
          stageChanged = true;
        }
      }

      const rawFiles = collectStepRawFiles(step);
      for (const f of rawFiles) {
        const norm = normalizeRelPath(f.name);
        const isBin = Boolean(f.is_binary) || shouldEncodeBinaryByPath(norm);
        authorUpdates.set(
          `${project.lessonDirName}/${localStage.dirName}/${norm}`,
          isBin ? Buffer.from(f.text, 'base64') : f.text,
        );
      }

      if (stageChanged) {
        await writeTaskRemoteInfoFile(localStage.dirPath, {
          id: step.id,
          update_date: step.updated_at
            ? formatHyperskillDate(new Date(step.updated_at))
            : formatHyperskillDate(),
        });
      }
    }

    if (stageChanged) {
      await writeTaskInfoFile(localStage.dirPath, localStage.taskInfo);
      updatedStages.push(localStage.index);
    }
  }

  if (authorUpdates.size > 0) {
    await project.authorDb.setEntries(authorUpdates);
  }

  if (project.courseRemoteInfo) {
    project.courseRemoteInfo.update_date = formatHyperskillDate();
    await writeCourseRemoteInfoFile(project.projectRoot, project.courseRemoteInfo);
  }

  const latestActiveStage = getLatestActiveStageIndex(project.stages, submissionsByStep);

  let switchedToStage: number | null = null;
  if (options.jumpToLatest && latestActiveStage !== project.currentStageIndex) {
    await switchStage(project, latestActiveStage, { strategy: options.strategy ?? 'keep' });
    switchedToStage = latestActiveStage;
  }

  let pulledSubmissionId: number | null = null;
  let filesWritten: string[] = [];
  let noSubmissionsNote = false;

  if (options.pullSubmissions) {
    try {
      const pullRes = await pullSubmissionFromRemote(api, project);
      pulledSubmissionId = pullRes.submissionId;
      filesWritten = pullRes.filesWritten;
    } catch (err) {
      if (err instanceof NoRemoteSubmissionsError) {
        noSubmissionsNote = true;
      } else {
        throw err;
      }
    }
  }

  const parts: string[] = [
    updatedStages.length > 0
      ? `Synced ${updatedStages.length} stage(s) with Hyperskill`
      : 'Project is already up to date with Hyperskill',
  ];
  if (switchedToStage !== null) {
    parts.push(`switched to stage ${switchedToStage}`);
  } else if (latestActiveStage !== project.currentStageIndex) {
    parts.push(`stage ${latestActiveStage} is active`);
  }
  if (pulledSubmissionId !== null) {
    parts.push(`pulled submission #${pulledSubmissionId} (${filesWritten.length} file(s))`);
  } else if (noSubmissionsNote) {
    parts.push('no remote submissions found to pull');
  }

  return {
    updatedStages,
    latestActiveStage,
    switchedToStage,
    pulledSubmissionId,
    filesWritten,
    message: parts.join('; '),
  };
}
