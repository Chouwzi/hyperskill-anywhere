import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import { parseProjectIdOrUrl, type HyperskillApiClient } from '../api/client';
import {
  resolveLanguageSpec,
  type HyperskillStepSource,
  type RawEduFile,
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
    editable: tf ? tf.editable !== false : !isTest,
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
    const firstUnsolved = stages.find((s) => s.taskInfo.status !== 'Solved');
    currentStageIndex = firstUnsolved ? firstUnsolved.index : Math.max(1, stages.length);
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

function collectStepRawFiles(step: HyperskillStepSource): RawEduFile[] {
  const opts = step.block?.options;
  const files: RawEduFile[] = [];
  if (Array.isArray(opts?.files)) files.push(...opts.files);
  if (Array.isArray(opts?.hyperskill?.files)) {
    const seen = new Set(files.map((f) => normalizeRelPath(f.name)));
    for (const f of opts.hyperskill.files) {
      if (!seen.has(normalizeRelPath(f.name))) {
        files.push(f);
      }
    }
  }
  return files;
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
  isTermux?: boolean;
  fetchTopics?: boolean;
}

export interface ScaffoldProjectResult {
  projectDir: string;
  projectId: number;
  title: string;
  language: string;
  currentStage: number;
  totalStages: number;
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

  // Fetch & migrate additional project files
  let additionalFiles: RawEduFile[] = [];
  let solutionsHidden = false;
  try {
    const extra = await api.getAdditionalFiles(parsed.projectId, projectMeta.ide_files);
    additionalFiles = extra.additional_files ?? [];
    solutionsHidden = Boolean(extra.solutions_hidden);
  } catch {
    additionalFiles = [];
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

  // Determine initial active stage
  let initialStageIdx = options.initialStage ?? 1;
  if (!options.initialStage && parsed.stageId) {
    const foundIdx = remoteStages.findIndex((s) => s.id === parsed.stageId);
    if (foundIdx >= 0) initialStageIdx = foundIdx + 1;
  }
  initialStageIdx = Math.min(Math.max(1, initialStageIdx), remoteStages.length);

  // Create every stage metadata directory
  const stageDirNames: string[] = [];
  const usedDirNames = new Set<string>();
  const stageRawFilesList: RawEduFile[][] = [];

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

    const rawFiles = step ? collectStepRawFiles(step) : [];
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
      status: st.is_completed ? 'Solved' : 'Unchecked',
      record: -1,
    };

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
    // Fallback when node:sqlite is unavailable: store inline `text` on non-active stages so
    // switching never loses canonical tests/templates!
    for (let i = 0; i < remoteStages.length; i++) {
      const stageDirPath = path.join(lessonDirPath, stageDirNames[i]);
      const ti = await readTaskInfoFile(stageDirPath);
      const rawByName = new Map(stageRawFilesList[i].map((f) => [normalizeRelPath(f.name), f.text]));
      for (const tf of ti.files) {
        const text = rawByName.get(normalizeRelPath(tf.name));
        if (text !== undefined) tf.text = text;
      }
      await writeTaskInfoFile(stageDirPath, ti);
    }
  }

  // Materialize initial active stage into `<lesson>/task/`
  const activeStageFiles = stageRawFilesList[initialStageIdx - 1] ?? [];
  const initialSnapshotEntries = new Map<string, FileEntry>();
  for (const f of activeStageFiles) {
    const norm = normalizeRelPath(f.name);
    const isBin = Boolean(f.is_binary) || shouldEncodeBinaryByPath(norm);
    const absPath = path.join(taskDirPath, norm);
    await writeFileBytes(absPath, f.text, isBin);
    if (f.is_editable === false && process.platform !== 'win32') {
      await fs.chmod(absPath, 0o444).catch(() => undefined);
    }
    const isTest = isTestFilePath(norm, langSpec.testDirs);
    initialSnapshotEntries.set(
      norm,
      createFileEntry(f.text, {
        visible: f.is_visible !== false,
        editable: f.is_editable !== false && !isTest,
        propagatable: f.is_propagatable !== false && !isTest,
      }),
    );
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
    stages: remoteStages.map((s) => ({
      id: s.id,
      step: s.step,
      is_completed: Boolean(s.is_completed),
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

  // Initialize storage_v3 with initial stage commit and HEAD
  const storage = FileBasedStorageV3.forProject(projectDir);
  await storage.init();
  const initialStage = remoteStages[initialStageIdx - 1];
  const initialRef = getStorageRefName({
    courseType: 'hyperskill',
    stages: remoteStages,
    taskIndex: initialStageIdx,
    taskId: initialStage.step,
  });
  await storage.saveSnapshot(initialRef, initialSnapshotEntries, null, 'Initial stage');
  await storage.setHead(initialRef);

  const loaded = await loadProject(projectDir);
  return {
    projectDir,
    projectId: projectMeta.id,
    title: projectMeta.title,
    language: langSpec.displayName,
    currentStage: loaded.currentStageIndex,
    totalStages: loaded.stages.length,
    project: loaded,
  };
}

export interface SyncProjectResult {
  updatedStages: number[];
  message: string;
}

/**
 * Syncs stage metadata, descriptions, completion flags, and canonical tests from Hyperskill API
 * while obeying Bug A safety rule #3 (never overwrites or deletes learner-modified files).
 */
export async function syncProjectWithRemote(
  api: HyperskillApiClient,
  project: LoadedProject,
): Promise<SyncProjectResult> {
  const projectId = project.courseRemoteInfo?.hyperskill_project.id;
  if (!projectId) {
    throw new Error('Cannot sync: course-remote-info.yaml is missing hyperskill_project.id');
  }

  const remoteStages = await api.getStages(projectId);
  const stepIds = remoteStages.map((s) => s.step);
  const steps = await api.getSteps(stepIds);
  const stepById = new Map(steps.map((s) => [s.id, s]));

  const updatedStages: number[] = [];
  const authorUpdates = new Map<string, Buffer | string>();

  for (let i = 0; i < Math.min(remoteStages.length, project.stages.length); i++) {
    const remote = remoteStages[i];
    const localStage = project.stages[i];
    const step = stepById.get(remote.step);
    let stageChanged = false;

    if (project.courseRemoteInfo && project.courseRemoteInfo.stages[i]) {
      if (project.courseRemoteInfo.stages[i].is_completed !== remote.is_completed) {
        project.courseRemoteInfo.stages[i].is_completed = remote.is_completed;
        stageChanged = true;
      }
    }

    if (remote.is_completed && localStage.taskInfo.status !== 'Solved') {
      localStage.taskInfo.status = 'Solved';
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
        await writeTaskInfoFile(localStage.dirPath, localStage.taskInfo);
        await writeTaskRemoteInfoFile(localStage.dirPath, {
          id: step.id,
          update_date: step.updated_at
            ? formatHyperskillDate(new Date(step.updated_at))
            : formatHyperskillDate(),
        });
      }
    }

    if (stageChanged) {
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

  return {
    updatedStages,
    message:
      updatedStages.length > 0
        ? `Synced ${updatedStages.length} stage(s) with Hyperskill`
        : 'Project is already up to date with Hyperskill',
  };
}
