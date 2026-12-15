import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import {
  computeSnapshotUnionDiff,
  createFileEntry,
  generateUnifiedDiff,
  hasLearnerModification,
  isTestFilePath,
  normalizeRelPath,
  resolveCommitHash,
  shouldEncodeBinaryByPath,
  type FileEntry,
  type RestoreOptions,
  type RestoreResult,
  type SnapshotDiffResult,
} from '../storage';
import {
  buildFileEntryForTaskFile,
  getAuthorTemplatesForStage,
  isNonPropagatableFile,
  readTaskWorkspaceFiles,
} from './project';
import { isProjectRootBuildOrConfigFile } from './submissionHelpers';
import type {
  ConflictStrategy,
  LoadedProject,
  LoadedStage,
  StageConflictFile,
  StageSwitchResult,
} from './types';
import { writeTaskInfoFile } from './yaml';

async function writeTaskFileContent(
  taskDirPath: string,
  relPath: string,
  content: string,
  readOnly = false,
): Promise<void> {
  const absPath = path.join(taskDirPath, relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  // Ensure writable if previously marked read-only
  if (fsSync.existsSync(absPath) && process.platform !== 'win32') {
    await fs.chmod(absPath, 0o644).catch(() => undefined);
  }
  if (shouldEncodeBinaryByPath(relPath)) {
    await fs.writeFile(absPath, Buffer.from(content, 'base64'));
  } else {
    await fs.writeFile(absPath, content, 'utf8');
  }
  if (readOnly && process.platform !== 'win32') {
    await fs.chmod(absPath, 0o444).catch(() => undefined);
  }
}

async function removeTaskFileAndCleanParents(taskDirPath: string, relPath: string): Promise<void> {
  const absPath = path.join(taskDirPath, relPath);
  await fs.unlink(absPath).catch(() => undefined);

  // Recursively remove empty parent directories up to (but never including) taskDirPath
  const resolvedRoot = path.resolve(taskDirPath);
  let dir = path.dirname(path.resolve(absPath));
  while (dir.startsWith(resolvedRoot) && dir !== resolvedRoot) {
    try {
      const remaining = await fs.readdir(dir);
      if (remaining.length > 0) break;
      await fs.rmdir(dir);
    } catch {
      break;
    }
    dir = path.dirname(dir);
  }
}

function mapsEqualContent(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (b.get(k) !== v) return false;
  }
  return true;
}

function splitEntriesByPropagatable(
  entries: Map<string, FileEntry>,
  stage: LoadedStage,
  testDirs: string[],
): { propagatable: Map<string, string>; nonPropagatable: Map<string, FileEntry> } {
  const propagatable = new Map<string, string>();
  const nonPropagatable = new Map<string, FileEntry>();
  for (const [rawPath, entry] of entries) {
    const norm = normalizeRelPath(rawPath);
    if (isNonPropagatableFile(norm, stage.taskInfo, testDirs)) {
      nonPropagatable.set(norm, entry);
    } else {
      propagatable.set(norm, entry.content);
    }
  }
  return { propagatable, nonPropagatable };
}

function splitTemplateStringsByPropagatable(
  templates: Map<string, string>,
  stage: LoadedStage,
  testDirs: string[],
): { propagatable: Map<string, string>; nonPropagatable: Map<string, string> } {
  const propagatable = new Map<string, string>();
  const nonPropagatable = new Map<string, string>();
  for (const [rawPath, content] of templates) {
    const norm = normalizeRelPath(rawPath);
    if (isNonPropagatableFile(norm, stage.taskInfo, testDirs)) {
      nonPropagatable.set(norm, content);
    } else {
      propagatable.set(norm, content);
    }
  }
  return { propagatable, nonPropagatable };
}

/**
 * Self-heals `task-info.yaml` (Bug A Fix): ensures every propagatable learner file present on disk
 * or in a restored/loaded snapshot is registered in `stage.taskInfo.files` with `learner_created: true`
 * if not already present (never drops files!).
 */
async function selfHealTaskInfoFiles(
  stage: LoadedStage,
  propagatablePaths: Iterable<string>,
  authorTemplatePaths: Set<string>,
): Promise<boolean> {
  const existing = new Set(stage.taskInfo.files.map((f) => normalizeRelPath(f.name)));
  let changed = false;

  const sortedPaths = Array.from(propagatablePaths)
    .map(normalizeRelPath)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const relPath of sortedPaths) {
    if (isProjectRootBuildOrConfigFile(relPath)) continue;
    if (!existing.has(relPath)) {
      stage.taskInfo.files.push({
        name: relPath,
        visible: true,
        learner_created: !authorTemplatePaths.has(relPath),
      });
      existing.add(relPath);
      changed = true;
    }
  }

  if (changed) {
    await writeTaskInfoFile(stage.dirPath, stage.taskInfo);
  }
  return changed;
}

function buildFullSnapshot(
  stage: LoadedStage,
  propagatable: Map<string, string>,
  nonPropagatable: Map<string, FileEntry>,
  testDirs: string[],
  existingSnapshot?: Map<string, FileEntry> | null,
): Map<string, FileEntry> {
  const full = new Map<string, FileEntry>();
  for (const [relPath, content] of propagatable) {
    const existing = existingSnapshot?.get(relPath);
    const learnerModified = existing ? hasLearnerModification(existing) : false;
    full.set(
      relPath,
      buildFileEntryForTaskFile(relPath, content, stage.taskInfo, testDirs, learnerModified),
    );
  }
  for (const [relPath, entry] of nonPropagatable) {
    full.set(relPath, entry);
  }
  return full;
}

function getParentRefForStage(project: LoadedProject, stageIndex: number): string | null {
  if (stageIndex <= 1) return null;
  return project.stages[stageIndex - 2]?.storageRef ?? null;
}

/**
 * Auto-saves current active stage workspace to `storage_v3` and self-heals `task-info.yaml`.
 */
export async function autoSaveCurrentStage(
  project: LoadedProject,
  message?: string,
): Promise<{ saved: boolean; commitHash: string | null }> {
  const stage = project.stages[project.currentStageIndex - 1];
  if (!stage) {
    throw new Error(`Invalid active stage index: ${project.currentStageIndex}`);
  }
  const testDirs = project.languageSpec.testDirs;
  const diskFiles = await readTaskWorkspaceFiles(project.taskDirPath);
  const authorTemplates = await getAuthorTemplatesForStage(project, stage);

  const propagatable = new Map<string, string>();
  const nonPropagatable = new Map<string, FileEntry>();

  for (const [relPath, content] of diskFiles) {
    if (isProjectRootBuildOrConfigFile(relPath)) continue;
    if (isNonPropagatableFile(relPath, stage.taskInfo, testDirs)) {
      nonPropagatable.set(
        relPath,
        buildFileEntryForTaskFile(relPath, content, stage.taskInfo, testDirs),
      );
    } else {
      propagatable.set(relPath, content);
    }
  }

  // Ensure canonical non-propagatable/test files are present in snapshot even if missing from disk
  for (const [relPath, content] of authorTemplates) {
    if (isNonPropagatableFile(relPath, stage.taskInfo, testDirs) && !nonPropagatable.has(relPath)) {
      nonPropagatable.set(
        relPath,
        buildFileEntryForTaskFile(relPath, content, stage.taskInfo, testDirs),
      );
    }
  }

  await selfHealTaskInfoFiles(stage, propagatable.keys(), new Set(authorTemplates.keys()));

  const existingSnapshot = await project.storage.getSnapshot(stage.storageRef);
  const fullSnapshot = buildFullSnapshot(
    stage,
    propagatable,
    nonPropagatable,
    testDirs,
    existingSnapshot,
  );
  const commitMsg = message ?? `Auto-save changes for '${stage.title}'`;
  const saved = await project.storage.saveSnapshot(
    stage.storageRef,
    fullSnapshot,
    getParentRefForStage(project, stage.index),
    commitMsg,
  );
  const commitHash = await project.storage.resolveRef(stage.storageRef);
  return { saved, commitHash };
}

/**
 * Restores canonical (unmodified) non-learner-created test files before running local checks
 * (mirrors IntelliJ CheckAction.StudyCheckTask.recreateTestFiles()).
 */
export async function recreateCanonicalTestFiles(
  project: LoadedProject,
  stageIndex: number = project.currentStageIndex,
): Promise<string[]> {
  const stage = project.stages[stageIndex - 1];
  if (!stage) return [];
  const testDirs = project.languageSpec.testDirs;
  const templates = await getAuthorTemplatesForStage(project, stage);
  const restored: string[] = [];

  // Fallback to stored snapshot if author DB has no entries for this stage
  let snapshotFallback: Map<string, FileEntry> | null = null;
  if (templates.size === 0) {
    snapshotFallback = await project.storage.getSnapshot(stage.storageRef);
  }

  for (const tf of stage.taskInfo.files) {
    const norm = normalizeRelPath(tf.name);
    if (tf.learner_created) continue;
    if (!isNonPropagatableFile(norm, stage.taskInfo, testDirs)) continue;

    const canonicalContent = templates.get(norm) ?? snapshotFallback?.get(norm)?.content;
    if (canonicalContent === undefined) continue;

    const absPath = path.join(project.taskDirPath, norm);
    let currentOnDisk: string | null = null;
    if (fsSync.existsSync(absPath)) {
      currentOnDisk = shouldEncodeBinaryByPath(norm)
        ? (await fs.readFile(absPath)).toString('base64')
        : await fs.readFile(absPath, 'utf8');
    }
    if (currentOnDisk !== canonicalContent) {
      await writeTaskFileContent(project.taskDirPath, norm, canonicalContent, tf.editable === false);
      restored.push(norm);
    }
  }
  return restored;
}

export interface SwitchStageOptions {
  /** Conflict resolution strategy when both stages have divergent learner edits (default: 'keep') */
  strategy?: ConflictStrategy;
}

/**
 * Lossless FrameworkLesson StageSwitcher (SPEC_FORMAT_AND_STORAGE Section 3.2 + Bug A Fix).
 *
 * Key safety guarantees:
 * 1. NEVER calls IntelliJ's buggy `withoutDeletedTemplateFiles` — zero silent data loss!
 * 2. Self-heals `learner_created: true` in `task-info.yaml` for every learner file on disk or snapshot.
 * 3. Pre-write safety net: commits and verifies current stage snapshot in `storage_v3` before removing any disk file.
 * 4. Full 2x2 merge matrix with `[targetRef, currentRef]` parent ordering and `keep | replace | merge` strategies.
 */
export async function switchStage(
  project: LoadedProject,
  targetStageIndex: number,
  options: SwitchStageOptions = {},
): Promise<StageSwitchResult> {
  const fromStage = project.currentStageIndex;
  if (targetStageIndex < 1 || targetStageIndex > project.stages.length) {
    throw new RangeError(
      `Stage ${targetStageIndex} is out of range (1..${project.stages.length})`,
    );
  }
  if (targetStageIndex === fromStage) {
    const cur = project.stages[fromStage - 1];
    return {
      fromStage,
      toStage: targetStageIndex,
      title: cur.title,
      filesUpdated: [],
      filesPreserved: [],
      conflicts: [],
    };
  }

  const strategy: ConflictStrategy = options.strategy ?? 'keep';
  const testDirs = project.languageSpec.testDirs;
  const filesUpdatedSet = new Set<string>();
  const filesPreservedSet = new Set<string>();
  const allConflicts: StageConflictFile[] = [];

  let propagationActive: boolean | null = null;
  const stepDelta = targetStageIndex > fromStage ? 1 : -1;
  let activeIndex = fromStage;
  const originRef = project.stages[fromStage - 1]?.storageRef ?? null;
  let originModifiedInJump = false;

  while (activeIndex !== targetStageIndex) {
    const nextIndex = activeIndex + stepDelta;
    const currentStage = project.stages[activeIndex - 1];
    const targetStage = project.stages[nextIndex - 1];
    const currentRef = currentStage.storageRef;
    const targetRef = targetStage.storageRef;

    if (stepDelta < 0) {
      propagationActive = null;
    }

    // 1. Read ALL current disk files LOSSLESSLY (NO withoutDeletedTemplateFiles!)
    const diskFiles = await readTaskWorkspaceFiles(project.taskDirPath);
    const currentTemplates = await getAuthorTemplatesForStage(project, currentStage);
    const currentTemplateSplit = splitTemplateStringsByPropagatable(
      currentTemplates,
      currentStage,
      testDirs,
    );

    const diskPropagatable = new Map<string, string>();
    const diskNonPropagatable = new Map<string, FileEntry>();
    for (const [relPath, content] of diskFiles) {
      if (isProjectRootBuildOrConfigFile(relPath)) continue;
      if (isNonPropagatableFile(relPath, currentStage.taskInfo, testDirs)) {
        diskNonPropagatable.set(
          relPath,
          buildFileEntryForTaskFile(relPath, content, currentStage.taskInfo, testDirs),
        );
      } else {
        diskPropagatable.set(relPath, content);
      }
    }

    // Self-heal current stage task-info.yaml BEFORE snapshotting
    await selfHealTaskInfoFiles(
      currentStage,
      diskPropagatable.keys(),
      new Set(currentTemplates.keys()),
    );

    // Build current non-propagatable map (author templates fallback + disk)
    const currentNonPropagatable = new Map<string, FileEntry>(diskNonPropagatable);
    for (const [relPath, content] of currentTemplateSplit.nonPropagatable) {
      if (!currentNonPropagatable.has(relPath)) {
        currentNonPropagatable.set(
          relPath,
          buildFileEntryForTaskFile(relPath, content, currentStage.taskInfo, testDirs),
        );
      }
    }

    // 2. Pristine-template protection + Pre-write safety net commit for currentRef
    const currentHasStorage = await project.storage.hasRef(currentRef);
    const storedCurrentFull = currentHasStorage ? await project.storage.getSnapshot(currentRef) : null;
    const storedCurrentSplit = storedCurrentFull
      ? splitEntriesByPropagatable(storedCurrentFull, currentStage, testDirs)
      : null;

    let effectiveCurrentPropagatable = diskPropagatable;
    if (
      currentHasStorage &&
      storedCurrentSplit &&
      currentTemplateSplit.propagatable.size > 0 &&
      mapsEqualContent(diskPropagatable, currentTemplateSplit.propagatable) &&
      !mapsEqualContent(storedCurrentSplit.propagatable, diskPropagatable)
    ) {
      effectiveCurrentPropagatable = storedCurrentSplit.propagatable;
    } else {
      const fullCurrentSnap = buildFullSnapshot(
        currentStage,
        diskPropagatable,
        currentNonPropagatable,
        testDirs,
        storedCurrentFull,
      );
      const savedOrigin = await project.storage.saveSnapshot(
        currentRef,
        fullCurrentSnap,
        getParentRefForStage(project, currentStage.index),
        `Save changes before navigating from '${currentStage.title}' to '${targetStage.title}'`,
      );
      if (activeIndex === fromStage && savedOrigin) {
        originModifiedInJump = true;
      }
      // Pre-write safety verification: confirm commit exists and is readable
      const verifiedHash = await project.storage.resolveRef(currentRef);
      if (!verifiedHash) {
        throw new Error(`Safety check failed: could not verify commit for ${currentRef}`);
      }
      await project.storage.getCommit(verifiedHash);
    }

    // 3. Load target state (from storage_v3 if visited, else target author templates)
    const targetHasStorage = await project.storage.hasRef(targetRef);
    const targetTemplates = await getAuthorTemplatesForStage(project, targetStage);
    const targetTemplateSplit = splitTemplateStringsByPropagatable(
      targetTemplates,
      targetStage,
      testDirs,
    );

    const storedTargetFull = targetHasStorage ? await project.storage.getSnapshot(targetRef) : null;
    const storedTargetSplit = storedTargetFull
      ? splitEntriesByPropagatable(storedTargetFull, targetStage, testDirs)
      : null;

    // Build target non-propagatable/test files (author templates preferred, fallback to stored snapshot)
    const targetNonPropagatable = new Map<string, FileEntry>();
    for (const [relPath, content] of targetTemplateSplit.nonPropagatable) {
      targetNonPropagatable.set(
        relPath,
        buildFileEntryForTaskFile(relPath, content, targetStage.taskInfo, testDirs),
      );
    }
    if (storedTargetSplit) {
      for (const [relPath, entry] of storedTargetSplit.nonPropagatable) {
        if (!targetNonPropagatable.has(relPath)) {
          targetNonPropagatable.set(relPath, entry);
        }
      }
    }

    // Determine branch
    let isAncestor = targetHasStorage
      ? await project.storage.isRefAncestor(currentRef, targetRef)
      : false;
    if (!isAncestor && targetHasStorage && stepDelta > 0 && originRef && !originModifiedInJump) {
      isAncestor = await project.storage.isRefAncestor(originRef, targetRef);
    }

    const propagate = project.propagateFilesOnNavigation;
    let desiredPropagatable: Map<string, string>;
    let mergeCommitCreated = false;

    if (stepDelta > 0 && propagate && targetHasStorage && !isAncestor) {
      // === BRANCH 1: Forward Propagation into Previously Visited Stage (Merge / Conflict) ===
      const targetPropagatable = storedTargetSplit
        ? new Map(storedTargetSplit.propagatable)
        : new Map(targetTemplateSplit.propagatable);

      // Promoted files: non-propagatable/hidden-non-test in currentStage that become propagatable in targetStage
      const promotedFiles = new Map<string, string>();
      for (const [relPath, content] of targetTemplateSplit.propagatable) {
        const curTf = currentStage.taskInfo.files.find((f) => normalizeRelPath(f.name) === relPath);
        if (
          curTf &&
          (!curTf.visible || curTf.editable === false || curTf.propagatable === false) &&
          !isTestFilePath(relPath, testDirs)
        ) {
          promotedFiles.set(relPath, content);
        }
      }

      if (propagationActive === false) {
        // Chained Keep Shortcut
        desiredPropagatable = targetPropagatable;
        const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
        await project.storage.saveMergeSnapshot(
          targetRef,
          mergeFull,
          [targetRef, currentRef],
          `Merge from '${currentStage.title}': Keep target changes`,
        );
        mergeCommitCreated = true;
      } else {
        const currentHasLearnerChanges = hasStageLearnerChanges(
          effectiveCurrentPropagatable,
          currentTemplateSplit.propagatable,
          storedCurrentFull,
        );
        const targetHasLearnerChanges = hasStageLearnerChanges(
          targetPropagatable,
          targetTemplateSplit.propagatable,
          storedTargetFull,
        );

        const withPromoted = (base: Map<string, string>): Map<string, string> => {
          const out = new Map(base);
          for (const [p, c] of promotedFiles) {
            if (!out.has(p)) out.set(p, c);
          }
          return out;
        };

        if (currentHasLearnerChanges && !targetHasLearnerChanges) {
          desiredPropagatable = withPromoted(effectiveCurrentPropagatable);
          const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
          await project.storage.saveMergeSnapshot(
            targetRef,
            mergeFull,
            [targetRef, currentRef],
            `Merge from '${currentStage.title}': Auto-replace learner changes`,
          );
          mergeCommitCreated = true;
        } else if (!currentHasLearnerChanges && targetHasLearnerChanges) {
          desiredPropagatable = targetPropagatable;
          const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
          await project.storage.saveMergeSnapshot(
            targetRef,
            mergeFull,
            [targetRef, currentRef],
            `Merge from '${currentStage.title}': Auto-keep target learner changes`,
          );
          mergeCommitCreated = true;
        } else if (!currentHasLearnerChanges && !targetHasLearnerChanges) {
          desiredPropagatable = withPromoted(effectiveCurrentPropagatable);
          const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
          await project.storage.saveMergeSnapshot(
            targetRef,
            mergeFull,
            [targetRef, currentRef],
            `Merge from '${currentStage.title}': Auto-replace author updates`,
          );
          mergeCommitCreated = true;
        } else if (targetPropagatable.size === 0) {
          desiredPropagatable = withPromoted(effectiveCurrentPropagatable);
          const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
          await project.storage.saveMergeSnapshot(
            targetRef,
            mergeFull,
            [targetRef, currentRef],
            `Merge from '${currentStage.title}': Auto-replace (target had no user files)`,
          );
          mergeCommitCreated = true;
        } else if (mapsEqualContent(effectiveCurrentPropagatable, targetPropagatable)) {
          desiredPropagatable = withPromoted(targetPropagatable);
        } else {
          // True Conflict: both current and target have divergent learner changes
          const unionKeys = new Set([
            ...effectiveCurrentPropagatable.keys(),
            ...targetPropagatable.keys(),
          ]);
          for (const relPath of Array.from(unionKeys).sort()) {
            const curVal = effectiveCurrentPropagatable.get(relPath) ?? null;
            const tgtVal = targetPropagatable.get(relPath) ?? null;
            if (curVal !== tgtVal) {
              allConflicts.push({
                path: relPath,
                currentContent: curVal,
                targetContent: tgtVal,
                unifiedDiff: generateUnifiedDiff(relPath, tgtVal, curVal),
              });
            }
          }

          if (strategy === 'replace') {
            propagationActive = true;
            desiredPropagatable = withPromoted(effectiveCurrentPropagatable);
            const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
            await project.storage.saveMergeSnapshot(
              targetRef,
              mergeFull,
              [targetRef, currentRef],
              `Merge from '${currentStage.title}': Replace with propagated changes`,
            );
            mergeCommitCreated = true;
          } else if (strategy === 'merge') {
            // Lossless union merge: preserves learner-created files from BOTH stages;
            // on overlapping modified files, prefers current stage's propagated edits.
            desiredPropagatable = withPromoted(targetPropagatable);
            for (const [relPath, content] of effectiveCurrentPropagatable) {
              desiredPropagatable.set(relPath, content);
            }
            const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
            await project.storage.saveMergeSnapshot(
              targetRef,
              mergeFull,
              [targetRef, currentRef],
              `Merge from '${currentStage.title}': Merged propagated and target changes`,
            );
            mergeCommitCreated = true;
          } else {
            // strategy === 'keep' (headless safe default)
            propagationActive = false;
            desiredPropagatable = targetPropagatable;
            const mergeFull = buildFullSnapshot(targetStage, desiredPropagatable, targetNonPropagatable, testDirs);
            await project.storage.saveMergeSnapshot(
              targetRef,
              mergeFull,
              [targetRef, currentRef],
              `Merge from '${currentStage.title}': Keep target changes`,
            );
            mergeCommitCreated = true;
          }
        }
      }
    } else if (stepDelta > 0 && propagate && !targetHasStorage) {
      // === BRANCH 2: First Visit to Next Stage ===
      desiredPropagatable = new Map<string, string>();
      // Carry ALL learner files forward unconditionally (lossless!)
      for (const [relPath, content] of effectiveCurrentPropagatable) {
        desiredPropagatable.set(relPath, content);
      }
      // Add brand-new author files introduced in targetStage that didn't exist in currentStage's template
      for (const [relPath, templateContent] of targetTemplateSplit.propagatable) {
        if (desiredPropagatable.has(relPath)) continue;
        const wasNonPropagatableInCurrent = currentTemplateSplit.nonPropagatable.has(relPath);
        const wasInCurrentTemplate = currentTemplateSplit.propagatable.has(relPath);
        if (wasNonPropagatableInCurrent || !wasInCurrentTemplate) {
          desiredPropagatable.set(relPath, templateContent);
        }
      }
    } else {
      // === BRANCH 3: Backward Navigation, Already-Merged Ancestor, or Non-Propagating Lesson ===
      propagationActive = null;
      desiredPropagatable = storedTargetSplit
        ? new Map(storedTargetSplit.propagatable)
        : new Map(targetTemplateSplit.propagatable);
    }

    // 4. Apply propagatable diff to `<lesson>/task/`
    for (const [relPath, content] of desiredPropagatable) {
      const onDisk = diskPropagatable.get(relPath);
      if (onDisk === undefined || onDisk !== content) {
        await writeTaskFileContent(project.taskDirPath, relPath, content, false);
        filesUpdatedSet.add(relPath);
      } else {
        filesPreservedSet.add(relPath);
      }
    }
    for (const relPath of diskPropagatable.keys()) {
      if (!desiredPropagatable.has(relPath) && !targetNonPropagatable.has(relPath)) {
        await removeTaskFileAndCleanParents(project.taskDirPath, relPath);
        filesUpdatedSet.add(relPath);
      }
    }

    // 5. Recreate target non-propagatable/test files & clean stale current non-propagatable files
    for (const [relPath, entry] of targetNonPropagatable) {
      const existingDisk = diskFiles.get(relPath);
      if (existingDisk !== entry.content) {
        await writeTaskFileContent(
          project.taskDirPath,
          relPath,
          entry.content,
          entry.metadata.editable === false,
        );
        filesUpdatedSet.add(relPath);
      } else {
        filesPreservedSet.add(relPath);
      }
    }
    for (const relPath of diskNonPropagatable.keys()) {
      if (!targetNonPropagatable.has(relPath) && !desiredPropagatable.has(relPath)) {
        await removeTaskFileAndCleanParents(project.taskDirPath, relPath);
        filesUpdatedSet.add(relPath);
      }
    }

    // 6. Self-heal target stage task-info.yaml (adds learner_created: true for all propagated/restored files!)
    const targetAuthorSet = new Set(targetTemplates.keys());
    const targetTaskFileSet = new Set(targetStage.taskInfo.files.map((f) => normalizeRelPath(f.name)));
    let targetYamlDirty = false;
    for (const relPath of Array.from(desiredPropagatable.keys()).sort()) {
      if (!targetTaskFileSet.has(relPath)) {
        targetStage.taskInfo.files.push({
          name: relPath,
          visible: true,
          learner_created: !targetAuthorSet.has(relPath),
        });
        targetTaskFileSet.add(relPath);
        targetYamlDirty = true;
      }
    }
    // Remove learner_created entries that no longer exist in desiredPropagatable (only when explicitly replaced)
    if (strategy === 'replace' && mergeCommitCreated) {
      const beforeLen = targetStage.taskInfo.files.length;
      targetStage.taskInfo.files = targetStage.taskInfo.files.filter((f) => {
        const norm = normalizeRelPath(f.name);
        if (!f.learner_created) return true;
        return desiredPropagatable.has(norm);
      });
      if (targetStage.taskInfo.files.length !== beforeLen) {
        targetYamlDirty = true;
      }
    }
    if (targetYamlDirty) {
      await writeTaskInfoFile(targetStage.dirPath, targetStage.taskInfo);
    }

    // 7. Save target snapshot on forward navigation when no merge commit was created
    if (stepDelta > 0 && !mergeCommitCreated && !(targetHasStorage && isAncestor)) {
      const finalTargetSnap = buildFullSnapshot(
        targetStage,
        desiredPropagatable,
        targetNonPropagatable,
        testDirs,
        storedTargetFull,
      );
      await project.storage.saveSnapshot(
        targetRef,
        finalTargetSnap,
        getParentRefForStage(project, targetStage.index),
        `Navigate to '${targetStage.title}'`,
      );
    }

    // 8. Update HEAD
    await project.storage.setHead(targetRef);
    activeIndex = nextIndex;
    project.currentStageIndex = activeIndex;
  }

  const finalStage = project.stages[project.currentStageIndex - 1];
  return {
    fromStage,
    toStage: project.currentStageIndex,
    title: finalStage.title,
    filesUpdated: Array.from(filesUpdatedSet).sort(),
    filesPreserved: Array.from(filesPreservedSet)
      .filter((p) => !filesUpdatedSet.has(p))
      .sort(),
    conflicts: allConflicts,
  };
}

function hasStageLearnerChanges(
  propagatable: Map<string, string>,
  templatePropagatable: Map<string, string>,
  storedSnapshot: Map<string, FileEntry> | null,
): boolean {
  if (storedSnapshot) {
    for (const entry of storedSnapshot.values()) {
      if (hasLearnerModification(entry)) return true;
    }
  }
  if (templatePropagatable.size > 0) {
    return !mapsEqualContent(propagatable, templatePropagatable);
  }
  // If no author template manifest is available, treat non-empty user files as modified to avoid blind overwrite
  return propagatable.size > 0;
}

/**
 * Bug B Fix: Computes full `(disk ∪ snapshot)` union diff against any historical commit.
 */
export async function diffWorkspaceAgainstCommit(
  project: LoadedProject,
  commitHashOrPrefix: string,
  options: { file?: string; includeTestAndHidden?: boolean } = {},
): Promise<SnapshotDiffResult> {
  const commit = await resolveCommitHash(project.storage, commitHashOrPrefix);
  const snapshotFiles = await project.storage.getSnapshotByHash(commit.snapshotHash);
  const diskFiles = await readTaskWorkspaceFiles(project.taskDirPath);
  const activeStage = project.stages[project.currentStageIndex - 1];

  const hiddenTaskFiles = new Set<string>();
  if (activeStage) {
    for (const tf of activeStage.taskInfo.files) {
      if (!tf.visible) hiddenTaskFiles.add(normalizeRelPath(tf.name));
    }
  }

  return computeSnapshotUnionDiff({
    commit,
    diskFiles,
    snapshotFiles,
    testDirs: project.languageSpec.testDirs,
    hiddenTaskFiles,
    includeTestAndHidden: options.includeTestAndHidden ?? false,
    fileFilter: options.file ? normalizeRelPath(options.file) : undefined,
  });
}

/**
 * Bug B Fix: Non-destructive atomic restore of single file(s) or full snapshot from any commit.
 * Auto-saves current workspace first so the restore is 100% undoable, creates missing parent
 * directories, updates `task-info.yaml`, and writes a new `"Restore from <shortHash>: ..."` commit.
 */
export async function restoreFromCommit(
  project: LoadedProject,
  commitHashOrPrefix: string,
  options: RestoreOptions = {},
): Promise<RestoreResult> {
  const activeStage = project.stages[project.currentStageIndex - 1];
  if (!activeStage) {
    throw new Error(`Invalid active stage index: ${project.currentStageIndex}`);
  }

  const commit = await resolveCommitHash(project.storage, commitHashOrPrefix);
  const snapshotFiles = await project.storage.getSnapshotByHash(commit.snapshotHash);
  const testDirs = project.languageSpec.testDirs;

  // 1. Pre-restore safety checkpoint (auto-save current workspace first!)
  await autoSaveCurrentStage(project, `Auto-save before restore from ${commit.hash.slice(0, 7)}`);

  const authorTemplates = await getAuthorTemplatesForStage(project, activeStage);
  const authorSet = new Set(authorTemplates.keys());
  const restoredFiles: string[] = [];
  const removedFiles: string[] = [];

  const isFullRestore = Boolean(options.all) || !options.files || options.files.length === 0;
  let scopeDescription: string;

  if (!isFullRestore && options.files && options.files.length > 0) {
    // Action 1: Restore specific file(s)
    const normalizedTargets = options.files.map(normalizeRelPath);
    for (const relPath of normalizedTargets) {
      const entry = snapshotFiles.get(relPath);
      if (!entry) {
        throw new Error(
          `File "${relPath}" was not found in commit ${commit.hash.slice(0, 7)}`,
        );
      }
      await writeTaskFileContent(
        project.taskDirPath,
        relPath,
        entry.content,
        entry.metadata.editable === false,
      );
      restoredFiles.push(relPath);
    }
    scopeDescription =
      restoredFiles.length === 1 ? restoredFiles[0] : `${restoredFiles.length} files`;
  } else {
    // Action 2: Full snapshot restore
    const snapshotPropagatable = new Map<string, FileEntry>();
    for (const [rawPath, entry] of snapshotFiles) {
      const norm = normalizeRelPath(rawPath);
      const nonProp = isNonPropagatableFile(norm, activeStage.taskInfo, testDirs);
      if (nonProp && !options.includeTestFiles) continue;
      snapshotPropagatable.set(norm, entry);
      await writeTaskFileContent(
        project.taskDirPath,
        norm,
        entry.content,
        entry.metadata.editable === false,
      );
      restoredFiles.push(norm);
    }

    if (options.removeFilesNotInSnapshot === true) {
      const diskFiles = await readTaskWorkspaceFiles(project.taskDirPath);
      for (const relPath of diskFiles.keys()) {
        if (isNonPropagatableFile(relPath, activeStage.taskInfo, testDirs)) continue;
        if (!snapshotPropagatable.has(relPath)) {
          await removeTaskFileAndCleanParents(project.taskDirPath, relPath);
          removedFiles.push(relPath);
        }
      }
      if (removedFiles.length > 0) {
        const removedSet = new Set(removedFiles);
        activeStage.taskInfo.files = activeStage.taskInfo.files.filter(
          (f) => !removedSet.has(normalizeRelPath(f.name)) || !f.learner_created,
        );
      }
    }
    scopeDescription = 'full snapshot';
  }

  // Update task-info.yaml to ensure all restored files are tracked
  const existingMap = new Set(activeStage.taskInfo.files.map((f) => normalizeRelPath(f.name)));
  for (const relPath of restoredFiles) {
    if (!existingMap.has(relPath)) {
      const snapEntry = snapshotFiles.get(relPath);
      activeStage.taskInfo.files.push({
        name: relPath,
        visible: snapEntry?.metadata.visible !== false,
        learner_created: !authorSet.has(relPath),
      });
      existingMap.add(relPath);
    }
  }
  await writeTaskInfoFile(activeStage.dirPath, activeStage.taskInfo);

  // Save a new non-destructive restore commit on currentRef
  const finalDisk = await readTaskWorkspaceFiles(project.taskDirPath);
  const fullSnap = new Map<string, FileEntry>();
  for (const [relPath, content] of finalDisk) {
    fullSnap.set(relPath, buildFileEntryForTaskFile(relPath, content, activeStage.taskInfo, testDirs));
  }

  const restoreMsg = `Restore from ${commit.hash.slice(0, 7)}: ${scopeDescription}`;
  const snapshotHash = await project.storage.saveSnapshotEntries(fullSnap);
  const prevTip = await project.storage.resolveRef(activeStage.storageRef);
  const newCommitHash = await project.storage.saveCommitObject(
    snapshotHash,
    prevTip ? [prevTip] : [],
    restoreMsg,
  );
  await project.storage.updateRef(activeStage.storageRef, newCommitHash);

  return {
    restoredFiles: restoredFiles.sort(),
    removedFiles: removedFiles.sort(),
    newCommitHash,
  };
}
