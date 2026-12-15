import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { parseProjectIdOrUrl, type HyperskillApiClient } from '../api/client';
import {
  resolveLanguageSpec,
  type HyperskillStepSource,
  type RawEduFile,
  type StepikBasedSubmission,
} from '../api/types';
import {
  AuthorContentsStorage,
  createFileEntry,
  FileBasedStorageV3,
  getStorageRefName,
  isExcludedWorkspacePath,
  isTestFilePath,
  normalizeRelPath,
  shouldEncodeBinaryByPath,
  type FileEntry,
} from '../storage';
import {
  createDefaultHyperskillJavaBuildGradle,
  createDefaultHyperskillSettingsGradle,
  migrateGradleAdditionalFiles,
} from './gradleMigration';
import {
  fetchSubmissionsGroupedByStep,
  getLatestActiveStageIndex,
  isProjectRootBuildOrConfigFile,
  resolveCurrentUserProfile,
  selectSubmissionForStage,
  type SelectedStageSubmission,
} from './submissionHelpers';
import type {
  CourseInfoYaml,
  CourseRemoteInfoYaml,
  LessonInfoYaml,
  LoadedProject,
  LoadedStage,
  TaskFileYaml,
  TaskInfoYaml,
  TaskType,
} from './types';
import {
  formatHyperskillDate,
  readCourseInfoFile,
  readCourseRemoteInfoFile,
  readLessonInfoFile,
  readTaskInfoFile,
  readTaskRemoteInfoFile,
  sanitizeDirectoryName,
  writeCourseInfoFile,
  writeCourseRemoteInfoFile,
  writeLessonInfoFile,
  writeTaskInfoFile,
  writeTaskRemoteInfoFile,
} from './yaml';

/**
 * Walks upward from `startDir` until a directory containing `course-info.yaml` is found.
 */
export async function findProjectRoot(startDir: string = process.cwd()): Promise<string | null> {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, 'course-info.yaml');
    if (fsSync.existsSync(candidate)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

export async function readTaskWorkspaceFiles(taskDirPath: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (!fsSync.existsSync(taskDirPath)) return result;

  const walk = async (absDir: string, relPrefix: string): Promise<void> => {
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const norm = normalizeRelPath(rel);
      if (isExcludedWorkspacePath(norm)) continue;
      const absPath = path.join(absDir, entry.name);
      if (entry.isDirectory()) {
        await walk(absPath, norm);
      } else if (entry.isFile()) {
        if (shouldEncodeBinaryByPath(norm)) {
          const bytes = await fs.readFile(absPath);
          result.set(norm, bytes.toString('base64'));
        } else {
          const text = await fs.readFile(absPath, 'utf8');
          result.set(norm, text);
        }
      }
    }
  };

  await walk(taskDirPath, '');
  return result;
}

export function isNonPropagatableFile(
  relPath: string,
  taskInfo: TaskInfoYaml | null | undefined,
  testDirs: string[],
): boolean {
  const norm = normalizeRelPath(relPath);
  if (isTestFilePath(norm, testDirs)) return true;
  const tf = taskInfo?.files.find((f) => normalizeRelPath(f.name) === norm);
  if (tf && (!tf.visible || tf.editable === false || tf.propagatable === false)) {
    return true;
  }
  return false;
}

export function buildFileEntryForTaskFile(
  relPath: string,
  content: string,
  taskInfo: TaskInfoYaml | null | undefined,
  testDirs: string[],
  learnerModified = false,
): FileEntry {
  const norm = normalizeRelPath(relPath);
  const tf = taskInfo?.files.find((f) => normalizeRelPath(f.name) === norm);
  const isTest = isTestFilePath(norm, testDirs);
  return createFileEntry(content, {
    visible: tf ? tf.visible : !isTest,
    editable: tf ? tf.editable !== false && !isTest : !isTest,
    propagatable: tf ? tf.propagatable !== false && !isTest : !isTest,
    highlightLevel: tf?.highlight_level,
    learnerModified,
  });
}

export async function getAuthorTemplatesForStage(
  project: LoadedProject,
  stage: LoadedStage,
): Promise<Map<string, string>> {
  const prefix = `${project.lessonDirName}/${stage.dirName}/`;
  const rawMap = await project.authorDb.getPrefixMap(prefix);
  const templates = new Map<string, string>();
  for (const [rel, buf] of rawMap) {
    const norm = normalizeRelPath(rel);
    if (shouldEncodeBinaryByPath(norm)) {
      templates.set(norm, buf.toString('base64'));
    } else {
      templates.set(norm, buf.toString('utf8'));
    }
  }

  // Fallback to inline `text` in task-info.yaml (YAML v4 legacy or sqlite-unavailable env)
  for (const tf of stage.taskInfo.files) {
    const norm = normalizeRelPath(tf.name);
    if (!templates.has(norm) && typeof tf.text === 'string') {
      templates.set(norm, tf.text);
    }
  }
  return templates;
}

export async function loadProject(startDir: string = process.cwd()): Promise<LoadedProject> {
  const projectRoot = await findProjectRoot(startDir);
  if (!projectRoot) {
    throw new Error(
      `No Hyperskill project found (missing course-info.yaml walking up from "${path.resolve(startDir)}")`,
    );
  }

  const courseInfo = await readCourseInfoFile(projectRoot);
  const courseRemoteInfo = await readCourseRemoteInfoFile(projectRoot);
  const languageSpec = resolveLanguageSpec(courseInfo.programming_language || 'java');

  // Identify primary FrameworkLesson directory
  const candidates = courseInfo.content ?? [];
  let lessonDirName = candidates[0] ?? sanitizeDirectoryName(courseInfo.title);
  for (const name of candidates) {
    const candidateLessonYaml = path.join(projectRoot, name, 'lesson-info.yaml');
    if (fsSync.existsSync(candidateLessonYaml)) {
      const info = await readLessonInfoFile(path.join(projectRoot, name));
      if (info.type === 'framework') {
        lessonDirName = name;
        break;
      }
      lessonDirName = name;
    }
  }

  const lessonDirPath = path.join(projectRoot, lessonDirName);
  const lessonInfo = await readLessonInfoFile(lessonDirPath);
  const storage = FileBasedStorageV3.forProject(projectRoot);
  const authorDb = new AuthorContentsStorage(projectRoot);

  const stageDirs = lessonInfo.content ?? [];
  const stages: LoadedStage[] = [];
  for (let i = 0; i < stageDirs.length; i++) {
    const dirName = stageDirs[i];
    const dirPath = path.join(lessonDirPath, dirName);
    const taskInfo = await readTaskInfoFile(dirPath);
    const taskRemoteInfo = await readTaskRemoteInfoFile(dirPath);
    const remoteStage = courseRemoteInfo?.stages[i];
    const stageId = remoteStage?.id ?? 0;
    const stepId = taskRemoteInfo.id || remoteStage?.step || 0;
    const index = i + 1;
    const storageRef = getStorageRefName({
      courseType: courseInfo.type,
      stages: courseRemoteInfo?.stages,
      taskIndex: index,
      taskId: stepId,
    });

    stages.push({
      index,
      dirName,
      dirPath,
      id: stageId,
      stepId,
      title: taskInfo.custom_name ?? dirName,
      completed: Boolean(remoteStage?.is_completed) || taskInfo.status === 'Solved',
      taskInfo,
      taskRemoteInfo,
      storageRef,
    });
  }

  // Active stage resolution (SPEC_FORMAT_AND_STORAGE Section 2.4)
  const headRef = await storage.getHead();
  let currentStageIndex = 1;
  if (headRef) {
    const matched = stages.find((s) => s.storageRef === headRef);
    if (matched) {
      currentStageIndex = matched.index;
    }
  }
  if (!headRef || !stages.some((s) => s.storageRef === headRef)) {
    currentStageIndex = getLatestActiveStageIndex(stages);
  }

  const isFramework = lessonInfo.type === 'framework';
  const taskDirPath = isFramework
    ? path.join(lessonDirPath, 'task')
    : (stages[currentStageIndex - 1]?.dirPath ?? path.join(lessonDirPath, 'task'));

  const propagateFilesOnNavigation =
    lessonInfo.is_template_based === false ||
    (courseInfo.type === 'hyperskill' && courseRemoteInfo?.hyperskill_project.is_template_based === false);

  return {
    projectRoot,
    courseInfo,
    courseRemoteInfo,
    lessonDirName,
    lessonDirPath,
    lessonInfo,
    taskDirPath,
    stages,
    currentStageIndex,
    storage,
    authorDb,
    languageSpec,
    propagateFilesOnNavigation,
  };
}

export function resolveTaskTypeFromStep(step: HyperskillStepSource): TaskType {
  const blockName = step.block?.name ?? 'pycharm';
  if (blockName === 'pycharm') {
    if (step.is_remote_tested) return 'remote_edu';
    const taskType = step.block.options?.task_type;
    if (taskType === 'output' || taskType === 'ide' || taskType === 'theory') return taskType;
    return 'edu';
  }
  if (blockName === 'text') return 'theory';
  if (blockName === 'code') return 'code';
  const quizBlocks = new Set([
    'choice', 'matching', 'sorting', 'parsons', 'table', 'number',
    'string', 'math', 'fill-blanks', 'prompt', 'sql', 'dataset', 'html',
  ]);
  if (quizBlocks.has(blockName)) return blockName;
  return 'unsupported';
}

/**
 * Collects stage-level task files strictly from `step.block.options.files` (matching IntelliJ
 * `StepikTaskBuilder.initTaskFiles()`), excluding project-root Gradle/build/wrapper files.
 * Note: `step.block.options.hyperskill.files` holds course-root additional files, NOT task files!
 */
export function collectStepRawFiles(
  step: HyperskillStepSource,
  additionalFileTextsByPath?: ReadonlyMap<string, string>,
): RawEduFile[] {
  const opts = step.block?.options;
  const files: RawEduFile[] = [];
  if (!Array.isArray(opts?.files)) return files;

  const seen = new Set<string>();
  for (const f of opts.files) {
    const norm = normalizeRelPath(f.name);
    if (!norm || seen.has(norm)) continue;
    if (isProjectRootBuildOrConfigFile(norm)) continue;
    if (additionalFileTextsByPath && additionalFileTextsByPath.get(norm) === f.text) {
      continue;
    }
    seen.add(norm);
    files.push(f);
  }
  return files;
}

/**
 * Collects project-root additional files from `step.block.options.hyperskill.files` across steps,
 * matching IntelliJ `HyperskillConnector.Companion.updateAdditionalFiles()`.
 */
export function collectStepAdditionalFiles(steps: readonly HyperskillStepSource[]): RawEduFile[] {
  const collected: RawEduFile[] = [];
  const seen = new Set<string>();
  for (const step of steps) {
    const extraFiles = step.block?.options?.hyperskill?.files;
    if (!Array.isArray(extraFiles)) continue;
    for (const f of extraFiles) {
      const norm = normalizeRelPath(f.name);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      collected.push(f);
    }
  }
  return collected;
}

async function writeFileBytes(absPath: string, content: string, isBinary: boolean): Promise<void> {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  if (isBinary) {
    await fs.writeFile(absPath, Buffer.from(content, 'base64'));
  } else {
    await fs.writeFile(absPath, content, 'utf8');
  }
}

export interface ScaffoldProjectOptions {
  targetDir?: string;
  initialStage?: number;
  /** Alias for `initialStage` (1-based stage index) */
  stage?: number;
  isTermux?: boolean;
  fetchTopics?: boolean;
  /** Fetch and apply latest server submissions into workspace and storage_v3 (default: true) */
  loadSubmissions?: boolean;
}

export interface ScaffoldProjectResult {
  projectDir: string;
  projectId: number;
  title: string;
  language: string;
  currentStage: number;
  totalStages: number;
  loadedSubmissionId: number | null;
  restoredFiles: string[];
  project: LoadedProject;
}

/**
 * Full Hyperskill project scaffolding pipeline (SPEC_FORMAT_AND_STORAGE Section 2.5 + SPEC_API_AND_RUNNERS Section 3.3).
 */
export async function scaffoldProjectFromApi(
  api: HyperskillApiClient,
  projectIdOrUrl: string | number,
  options: ScaffoldProjectOptions = {},
): Promise<ScaffoldProjectResult> {
  const parsed = parseProjectIdOrUrl(projectIdOrUrl);
  const projectMeta = await api.getProject(parsed.projectId);
  const remoteStages = await api.getStages(parsed.projectId);
  if (remoteStages.length === 0) {
    throw new Error(`Project ${parsed.projectId} ("${projectMeta.title}") returned no stages`);
  }

  const stepIds = remoteStages.map((s) => s.step);
  const fetchedSteps = await api.getSteps(stepIds);
  const stepById = new Map<number, HyperskillStepSource>(fetchedSteps.map((s) => [s.id, s]));

  // Best-effort fetch of user's remote submissions across all project stages
  const shouldLoadSubmissions = options.loadSubmissions !== false;
  let submissionsByStep = new Map<number, StepikBasedSubmission[]>();
  if (shouldLoadSubmissions) {
    try {
      const profile = await resolveCurrentUserProfile(api);
      if (profile && !profile.is_guest && profile.id > 0) {
        submissionsByStep = await fetchSubmissionsGroupedByStep(api, profile.id, stepIds);
      }
    } catch {
      // Gracefully continue without remote submissions if unauthenticated or offline
      submissionsByStep = new Map();
    }
  }

  // Derive effective completion per stage (including stages solved via submissions before API flag refresh)
  const effectiveStageCompleted = remoteStages.map((st) => {
    const subs = submissionsByStep.get(st.step) ?? [];
    return Boolean(st.is_completed) || subs.some((s) => s.status === 'correct');
  });

  // Fetch & merge course-root additional files (additional_files.json + step.block.options.hyperskill.files)
  let additionalFiles: RawEduFile[] = [];
  let solutionsHidden = false;
  try {
    const extra = await api.getAdditionalFiles(parsed.projectId, projectMeta.ide_files);
    additionalFiles = [...(extra.additional_files ?? [])];
    solutionsHidden = Boolean(extra.solutions_hidden);
  } catch {
    additionalFiles = [];
  }
  const existingAdditionalNames = new Set(additionalFiles.map((f) => normalizeRelPath(f.name)));
  for (const stepExtra of collectStepAdditionalFiles(fetchedSteps)) {
    const norm = normalizeRelPath(stepExtra.name);
    if (!existingAdditionalNames.has(norm)) {
      additionalFiles.push(stepExtra);
      existingAdditionalNames.add(norm);
    }
  }

  const langSpec = resolveLanguageSpec(projectMeta.language);
  const isJvm = ['JAVA', 'kotlin', 'Scala'].includes(langSpec.id);
  if (isJvm) {
    additionalFiles = migrateGradleAdditionalFiles(additionalFiles, { isTermux: options.isTermux });
    if (!additionalFiles.some((f) => normalizeRelPath(f.name) === 'settings.gradle')) {
      additionalFiles.push({
        name: 'settings.gradle',
        is_visible: true,
        text: createDefaultHyperskillSettingsGradle(projectMeta.title),
      });
    }
    if (
      langSpec.id === 'JAVA' &&
      !additionalFiles.some((f) => normalizeRelPath(f.name) === 'build.gradle')
    ) {
      additionalFiles.push({
        name: 'build.gradle',
        is_visible: true,
        text: createDefaultHyperskillJavaBuildGradle(),
      });
    }
  }
  const additionalFileTextsByPath = new Map<string, string>(
    additionalFiles.map((f) => [normalizeRelPath(f.name), f.text]),
  );

  const safeTitle = sanitizeDirectoryName(projectMeta.title);
  const projectDir = path.resolve(options.targetDir ?? safeTitle);
  const lessonDirName = safeTitle;
  const lessonDirPath = path.join(projectDir, lessonDirName);
  const taskDirPath = path.join(lessonDirPath, 'task');

  await fs.mkdir(lessonDirPath, { recursive: true });
  await fs.mkdir(taskDirPath, { recursive: true });

  // Persist author DB entries for both additional_files and all stage task files
  const authorDb = new AuthorContentsStorage(projectDir);
  const authorEntries = new Map<string, Buffer | string>();

  // Write project root additional files
  for (const file of additionalFiles) {
    const norm = normalizeRelPath(file.name);
    const isBin = Boolean(file.is_binary) || shouldEncodeBinaryByPath(norm);
    const absPath = path.join(projectDir, norm);
    await writeFileBytes(absPath, file.text, isBin);
    authorEntries.set(norm, isBin ? Buffer.from(file.text, 'base64') : file.text);
    if (process.platform !== 'win32' && (norm === 'gradlew' || norm.endsWith('/gradlew'))) {
      await fs.chmod(absPath, 0o755).catch(() => undefined);
    }
  }
  if (isJvm) {
    await fs.mkdir(path.join(projectDir, 'util', 'src'), { recursive: true });
  }

  // Determine initial active stage: explicit option -> URL stage -> latest active stage
  const explicitStage = options.initialStage ?? options.stage;
  let initialStageIdx: number;
  if (explicitStage !== undefined) {
    initialStageIdx = explicitStage;
  } else if (parsed.stageId !== undefined) {
    const foundIdx = remoteStages.findIndex((s) => s.id === parsed.stageId);
    initialStageIdx =
      foundIdx >= 0
        ? foundIdx + 1
        : getLatestActiveStageIndex(remoteStages, submissionsByStep);
  } else {
    initialStageIdx = getLatestActiveStageIndex(remoteStages, submissionsByStep);
  }
  initialStageIdx = Math.min(Math.max(1, initialStageIdx), remoteStages.length);

  // Create every stage metadata directory
  const stageDirNames: string[] = [];
  const usedDirNames = new Set<string>();
  const stageRawFilesList: RawEduFile[][] = [];
  const stageTaskInfos: TaskInfoYaml[] = [];

  for (let i = 0; i < remoteStages.length; i++) {
    const st = remoteStages[i];
    const step = stepById.get(st.step);
    let stageDirName = sanitizeDirectoryName(st.title || `Stage ${i + 1}`);
    if (usedDirNames.has(stageDirName) || stageDirName === 'task') {
      stageDirName = `${stageDirName} (${i + 1})`;
    }
    usedDirNames.add(stageDirName);
    stageDirNames.push(stageDirName);

    const stageDirPath = path.join(lessonDirPath, stageDirName);
    await fs.mkdir(stageDirPath, { recursive: true });

    const rawFiles = step ? collectStepRawFiles(step, additionalFileTextsByPath) : [];
    stageRawFilesList.push(rawFiles);

    const taskFiles: TaskFileYaml[] = rawFiles.map((f) => {
      const norm = normalizeRelPath(f.name);
      const isBin = Boolean(f.is_binary) || shouldEncodeBinaryByPath(norm);
      authorEntries.set(
        `${lessonDirName}/${stageDirName}/${norm}`,
        isBin ? Buffer.from(f.text, 'base64') : f.text,
      );
      const tf: TaskFileYaml = {
        name: norm,
        visible: f.is_visible !== false,
        learner_created: false,
      };
      if (f.is_editable === false) tf.editable = false;
      if (f.is_propagatable === false) tf.propagatable = false;
      if (isBin) tf.is_binary = true;
      return tf;
    });

    const taskType = step ? resolveTaskTypeFromStep(step) : 'edu';
    const taskInfo: TaskInfoYaml = {
      type: taskType,
      files: taskFiles,
      feedback_link: `https://hyperskill.org/projects/${parsed.projectId}/stages/${st.id}/implement#comment`,
      ...(step?.check_profile ? { check_profile: step.check_profile } : {}),
      status: effectiveStageCompleted[i] ? 'Solved' : 'Unchecked',
      record: -1,
    };
    stageTaskInfos.push(taskInfo);

    await writeTaskInfoFile(stageDirPath, taskInfo);
    await writeTaskRemoteInfoFile(stageDirPath, {
      id: st.step,
      update_date: step?.updated_at
        ? formatHyperskillDate(new Date(step.updated_at))
        : formatHyperskillDate(),
    });

    const bodyHtml = step?.block?.text ?? step?.block?.options?.description_text ?? '';
    const wrappedHtml = bodyHtml.includes('class="step-text"')
      ? bodyHtml
      : `<div class="step-text">\n${bodyHtml}\n</div>\n`;
    await fs.writeFile(path.join(stageDirPath, 'task.html'), wrappedHtml, 'utf8');
  }

  // Write SQLite author contents DB (gracefully no-ops if node:sqlite unavailable)
  const sqliteWritten = await authorDb.setEntries(authorEntries);
  if (!sqliteWritten) {
    // Fallback when node:sqlite is unavailable: store inline `text` on stage templates so
    // switching preserves canonical tests/templates.
    for (let i = 0; i < remoteStages.length; i++) {
      const stageDirPath = path.join(lessonDirPath, stageDirNames[i]);
      const ti = stageTaskInfos[i];
      const rawByName = new Map(stageRawFilesList[i].map((f) => [normalizeRelPath(f.name), f.text]));
      for (const tf of ti.files) {
        const text = rawByName.get(normalizeRelPath(tf.name));
        if (text !== undefined) tf.text = text;
      }
      await writeTaskInfoFile(stageDirPath, ti);
    }
  }

  // Select best server submission per stage
  const selectedByStage: Array<SelectedStageSubmission | null> = remoteStages.map((st, i) => {
    if (!shouldLoadSubmissions) return null;
    const stepSubs = submissionsByStep.get(st.step) ?? [];
    if (stepSubs.length === 0) return null;
    const isActiveOrUncompleted = i + 1 === initialStageIdx || !effectiveStageCompleted[i];
    return selectSubmissionForStage(stepSubs, stageTaskInfos[i], langSpec.testDirs, {
      preferSolved: !isActiveOrUncompleted,
    });
  });

  const buildCanonicalEntries = (stageIdx0: number): Map<string, FileEntry> => {
    const entries = new Map<string, FileEntry>();
    for (const f of stageRawFilesList[stageIdx0] ?? []) {
      const norm = normalizeRelPath(f.name);
      const isTest = isTestFilePath(norm, langSpec.testDirs);
      entries.set(
        norm,
        createFileEntry(f.text, {
          visible: f.is_visible !== false,
          editable: f.is_editable !== false && !isTest,
          propagatable: f.is_propagatable !== false && !isTest,
        }),
      );
    }
    return entries;
  };

  const registerExtraSubmissionFiles = async (
    stageIdx0: number,
    submissionFiles: Map<string, string>,
  ): Promise<void> => {
    const ti = stageTaskInfos[stageIdx0];
    const existing = new Set(ti.files.map((f) => normalizeRelPath(f.name)));
    let changed = false;
    for (const relPath of Array.from(submissionFiles.keys()).sort()) {
      if (!existing.has(relPath)) {
        ti.files.push({
          name: relPath,
          visible: true,
          learner_created: true,
        });
        existing.add(relPath);
        changed = true;
      }
    }
    if (changed) {
      await writeTaskInfoFile(path.join(lessonDirPath, stageDirNames[stageIdx0]), ti);
    }
  };

  const buildSubmissionOverlayEntries = (
    stageIdx0: number,
    submissionFiles: Map<string, string>,
  ): Map<string, FileEntry> => {
    const entries = buildCanonicalEntries(stageIdx0);
    const ti = stageTaskInfos[stageIdx0];
    for (const [relPath, content] of submissionFiles) {
      if (isNonPropagatableFile(relPath, ti, langSpec.testDirs)) continue;
      entries.set(
        relPath,
        buildFileEntryForTaskFile(relPath, content, ti, langSpec.testDirs, true),
      );
    }
    return entries;
  };

  // Seed storage_v3 across stages with server submissions and materialize active stage into `<lesson>/task/`
  const storage = FileBasedStorageV3.forProject(projectDir);
  await storage.init();

  let lastSeededRef: string | null = null;
  let activeRef = '';
  let loadedSubmissionId: number | null = null;
  let restoredFiles: string[] = [];

  for (let i = 0; i < remoteStages.length; i++) {
    const st = remoteStages[i];
    const stageIdx1 = i + 1;
    const stageTitle = st.title || `Stage ${stageIdx1}`;
    const stageRef = getStorageRefName({
      courseType: 'hyperskill',
      stages: remoteStages,
      taskIndex: stageIdx1,
      taskId: st.step,
    });

    if (stageIdx1 !== initialStageIdx) {
      const selected = selectedByStage[i];
      if (selected && selected.files.size > 0) {
        await registerExtraSubmissionFiles(i, selected.files);
        const snapEntries = buildSubmissionOverlayEntries(i, selected.files);
        await storage.saveSnapshot(
          stageRef,
          snapEntries,
          lastSeededRef,
          `Load submission from server for '${stageTitle}' (submission #${selected.submission.id})`,
        );
        lastSeededRef = stageRef;
      }
      continue;
    }

    // Active stage: choose own submission, else fallback to highest preceding stage submission
    let activeSelected: SelectedStageSubmission | null = selectedByStage[i];
    if (!activeSelected && shouldLoadSubmissions) {
      for (let prev = i - 1; prev >= 0; prev--) {
        const candidate = selectedByStage[prev];
        if (!candidate) continue;
        const filtered = new Map<string, string>();
        for (const [relPath, content] of candidate.files) {
          if (!isNonPropagatableFile(relPath, stageTaskInfos[i], langSpec.testDirs)) {
            filtered.set(relPath, content);
          }
        }
        if (filtered.size > 0) {
          activeSelected = { submission: candidate.submission, files: filtered };
          break;
        }
      }
    }

    // Write canonical active stage template + test files first
    const activeStageFiles = stageRawFilesList[i] ?? [];
    for (const f of activeStageFiles) {
      const norm = normalizeRelPath(f.name);
      const isBin = Boolean(f.is_binary) || shouldEncodeBinaryByPath(norm);
      const absPath = path.join(taskDirPath, norm);
      await writeFileBytes(absPath, f.text, isBin);
      if (f.is_editable === false && process.platform !== 'win32') {
        await fs.chmod(absPath, 0o444).catch(() => undefined);
      }
    }

    if (activeSelected && activeSelected.files.size > 0) {
      // Overlay visible non-test submission files on top of active stage template + tests
      for (const [relPath, content] of activeSelected.files) {
        if (isNonPropagatableFile(relPath, stageTaskInfos[i], langSpec.testDirs)) continue;
        const absPath = path.join(taskDirPath, relPath);
        await writeFileBytes(absPath, content, false);
      }
      await registerExtraSubmissionFiles(i, activeSelected.files);
      const snapEntries = buildSubmissionOverlayEntries(i, activeSelected.files);
      await storage.saveSnapshot(
        stageRef,
        snapEntries,
        lastSeededRef,
        `Load submission from server for '${stageTitle}' (submission #${activeSelected.submission.id})`,
      );
      loadedSubmissionId = activeSelected.submission.id;
      restoredFiles = Array.from(activeSelected.files.keys()).sort();
    } else {
      const canonicalEntries = buildCanonicalEntries(i);
      await storage.saveSnapshot(stageRef, canonicalEntries, lastSeededRef, 'Initial stage');
      loadedSubmissionId = null;
      restoredFiles = [];
    }

    lastSeededRef = stageRef;
    activeRef = stageRef;
  }

  // Fetch topics per stage (best-effort)
  const topicsByStage: CourseRemoteInfoYaml['topics'] = {};
  if (options.fetchTopics !== false) {
    for (let i = 0; i < remoteStages.length; i++) {
      try {
        const stageTopics = await api.getTopicsForStage(remoteStages[i].id, true);
        topicsByStage[String(i)] = stageTopics.map((t) => ({
          title: t.title,
          theory_id: t.theory,
        }));
      } catch {
        // Non-fatal if offline or rate limited
      }
    }
  }

  const courseInfo: CourseInfoYaml = {
    type: 'hyperskill',
    title: projectMeta.title,
    language: 'English',
    summary: projectMeta.description ?? '',
    programming_language: langSpec.displayName,
    ...(langSpec.defaultVersion ? { programming_language_version: langSpec.defaultVersion } : {}),
    ...(projectMeta.environment ? { environment: projectMeta.environment } : {}),
    ...(solutionsHidden ? { solutions_hidden: true } : {}),
    content: [lessonDirName],
    additional_files: additionalFiles.map((f) => ({
      name: normalizeRelPath(f.name),
      ...(f.is_visible ? { visible: true } : {}),
      ...(f.is_binary || shouldEncodeBinaryByPath(f.name) ? { is_binary: true } : {}),
    })),
    mode: 'Study',
    yaml_version: 5,
  };

  const courseRemoteInfo: CourseRemoteInfoYaml = {
    hyperskill_project: {
      id: projectMeta.id,
      ide_files:
        projectMeta.ide_files ||
        `https://hyperskill.org/api/projects/${projectMeta.id}/additional-files/additional_files.json`,
      is_template_based: Boolean(projectMeta.is_template_based),
      use_ide: projectMeta.use_ide !== false,
    },
    update_date: formatHyperskillDate(),
    stages: remoteStages.map((s, idx) => ({
      id: s.id,
      step: s.step,
      is_completed: effectiveStageCompleted[idx],
    })),
    topics: topicsByStage,
  };

  const lessonInfo: LessonInfoYaml = {
    type: 'framework',
    content: stageDirNames,
    is_template_based: true,
  };

  await writeCourseInfoFile(projectDir, courseInfo);
  await writeCourseRemoteInfoFile(projectDir, courseRemoteInfo);
  await writeLessonInfoFile(lessonDirPath, lessonInfo);

  await storage.setHead(activeRef);

  const loaded = await loadProject(projectDir);
  return {
    projectDir,
    projectId: projectMeta.id,
    title: projectMeta.title,
    language: langSpec.displayName,
    currentStage: loaded.currentStageIndex,
    totalStages: loaded.stages.length,
    loadedSubmissionId,
    restoredFiles,
    project: loaded,
  };
}
