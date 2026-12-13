import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AuthorContentsStorage,
  createFileEntry,
  diffWorkspaceAgainstCommit,
  FileBasedStorageV3,
  formatCourseInfoYaml,
  formatCourseRemoteInfoYaml,
  formatLessonInfoYaml,
  formatTaskInfoYaml,
  getCommitHistoryPage,
  loadProject,
  migrateBuildGradle,
  migrateGradleAdditionalFiles,
  migrateSettingsGradle,
  parseCourseInfoYaml,
  parseLessonInfoYaml,
  parseTaskInfoYaml,
  restoreFromCommit,
  switchStage,
  writeCourseInfoFile,
  writeCourseRemoteInfoFile,
  writeLessonInfoFile,
  writeTaskInfoFile,
  writeTaskRemoteInfoFile,
  type FileEntry,
} from '../src';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/**
 * Helper to create a synthetic 5-stage Hyperskill Java framework project on disk.
 */
async function createSyntheticBattleshipProject(): Promise<string> {
  const root = await makeTempDir('hs-bugs-project-');
  const lessonDir = path.join(root, 'Demo Project');
  const taskDir = path.join(lessonDir, 'task');
  await fs.mkdir(path.join(taskDir, 'src', 'game'), { recursive: true });
  await fs.mkdir(path.join(taskDir, 'test'), { recursive: true });

  const stageNames = ['Stage 1', 'Stage 2', 'Stage 3', 'Stage 4', 'Stage 5'];
  const authorEntries = new Map<string, string>();

  for (let i = 0; i < stageNames.length; i++) {
    const sDir = path.join(lessonDir, stageNames[i]);
    await fs.mkdir(sDir, { recursive: true });
    const mainTemplate = `package game;\npublic class Main { // template stage ${i + 1}\n}\n`;
    const testTemplate = `public class Tests { // tests for stage ${i + 1}\n}\n`;

    authorEntries.set(`Demo Project/${stageNames[i]}/src/game/Main.java`, mainTemplate);
    authorEntries.set(`Demo Project/${stageNames[i]}/test/Tests.java`, testTemplate);

    await writeTaskInfoFile(sDir, {
      type: 'edu',
      files: [
        { name: 'src/game/Main.java', visible: true, learner_created: false },
        { name: 'test/Tests.java', visible: true, learner_created: false },
      ],
      feedback_link: `https://hyperskill.org/projects/999/stages/${1001 + i}/implement#comment`,
      status: 'Unchecked',
      record: -1,
    });
    await writeTaskRemoteInfoFile(sDir, { id: 5001 + i });
    await fs.writeFile(
      path.join(sDir, 'task.html'),
      `<div class="step-text"><h2>${stageNames[i]}</h2><p>Implement stage ${i + 1}.</p></div>\n`,
      'utf8',
    );
  }

  const authorDb = new AuthorContentsStorage(root);
  await authorDb.setEntries(authorEntries);

  await writeCourseInfoFile(root, {
    type: 'hyperskill',
    title: 'Demo Project',
    language: 'English',
    summary: 'Demo summary',
    programming_language: 'Java',
    programming_language_version: '11',
    content: ['Demo Project'],
    additional_files: [{ name: 'build.gradle', visible: true }],
    mode: 'Study',
    yaml_version: 5,
  });

  await writeCourseRemoteInfoFile(root, {
    hyperskill_project: {
      id: 999,
      ide_files: 'https://hyperskill.org/api/projects/999/additional-files/additional_files.json',
      is_template_based: false,
      use_ide: true,
    },
    update_date: 'Sun, 13 Dec 2026 12:00:00 UTC',
    stages: stageNames.map((_, i) => ({ id: 1001 + i, step: 5001 + i, is_completed: false })),
    topics: { '0': [{ title: 'Java basics', theory_id: 3500 }] },
  });

  await writeLessonInfoFile(lessonDir, {
    type: 'framework',
    content: stageNames,
    is_template_based: true,
  });

  // Start user at Stage 1 with initial storage_v3 snapshot
  const storage = FileBasedStorageV3.forProject(root);
  await storage.init();
  const s1Main = 'package game;\npublic class Main { // template stage 1\n}\n';
  const s1Test = 'public class Tests { // tests for stage 1\n}\n';
  await fs.writeFile(path.join(taskDir, 'src', 'game', 'Main.java'), s1Main, 'utf8');
  await fs.writeFile(path.join(taskDir, 'test', 'Tests.java'), s1Test, 'utf8');

  await storage.saveSnapshot(
    'stage_1001',
    new Map<string, FileEntry>([
      ['src/game/Main.java', createFileEntry(s1Main)],
      ['test/Tests.java', createFileEntry(s1Test, { editable: false, propagatable: false })],
    ]),
    null,
    'Initial stage',
  );
  await storage.setHead('stage_1001');
  return root;
}

describe('Bug A, B, C regression tests', () => {
  it('Bug A Regression: preserves all 9 learner-created files across Stage 5 -> Stage 1 -> Stage 5 round-trip without learnerModified metadata', async () => {
    const root = await createSyntheticBattleshipProject();
    let project = await loadProject(root);
    assert.equal(project.propagateFilesOnNavigation, true);

    // Jump forward from Stage 1 to Stage 5 first
    await switchStage(project, 5);
    assert.equal(project.currentStageIndex, 5);

    // Create 9 learner-created files on Stage 5 (NOT listed in Stage 1 or Stage 5 task-info.yaml!)
    const learnerFiles = [
      'BattleShip.java',
      'Board.java',
      'CellState.java',
      'Player.java',
      'Ship.java',
      'ShipStatus.java',
      'ShipType.java',
      'ShootMsg.java',
      'ShootResult.java',
    ];
    for (const file of learnerFiles) {
      await fs.writeFile(
        path.join(project.taskDirPath, 'src', 'game', file),
        `package game;\npublic class ${file.replace('.java', '')} {}\n`,
        'utf8',
      );
    }

    // Explicitly save a snapshot WITHOUT learnerModified metadata (exact condition that triggered IntelliJ Bug A)
    const stage5Entries = new Map<string, FileEntry>([
      ['src/game/Main.java', createFileEntry('package game;\npublic class Main { /* solved */ }\n')],
      ['test/Tests.java', createFileEntry('public class Tests { // tests for stage 5\n}\n', { editable: false, propagatable: false })],
    ]);
    await fs.writeFile(
      path.join(project.taskDirPath, 'src', 'game', 'Main.java'),
      'package game;\npublic class Main { /* solved */ }\n',
      'utf8',
    );
    for (const file of learnerFiles) {
      stage5Entries.set(
        `src/game/${file}`,
        createFileEntry(`package game;\npublic class ${file.replace('.java', '')} {}\n`),
      );
    }
    await project.storage.saveSnapshot('stage_1005', stage5Entries, 'stage_1004', 'Auto-save without learnerModified');

    // Switch BACKWARD Stage 5 -> Stage 1 (where Stage 1 task-info.yaml only lists Main.java + Tests.java!)
    await switchStage(project, 1);
    assert.equal(project.currentStageIndex, 1);

    // Switch FORWARD Stage 1 -> Stage 5 (default strategy: keep)
    await switchStage(project, 5, { strategy: 'keep' });
    assert.equal(project.currentStageIndex, 5);

    // Reload from disk and assert ALL 9 learner-created files exist on disk AND are self-healed in task-info.yaml!
    project = await loadProject(root);
    const stage5 = project.stages[4];
    for (const file of learnerFiles) {
      const rel = `src/game/${file}`;
      const abs = path.join(project.taskDirPath, rel);
      assert.equal(fsSync.existsSync(abs), true, `Learner file lost: ${rel}`);
      const content = await fs.readFile(abs, 'utf8');
      assert.ok(content.includes(`class ${file.replace('.java', '')}`));

      const yamlEntry = stage5.taskInfo.files.find((f) => f.name === rel);
      assert.ok(yamlEntry, `Expected self-healed task-info.yaml entry for ${rel}`);
      assert.equal(yamlEntry!.learner_created, true);
      assert.equal(yamlEntry!.visible, true);
    }
  });

  it('Bug B Regression: full (disk ∪ snapshot) union diff exposes 9 DELETED files and restores single file + full snapshot', async () => {
    const root = await createSyntheticBattleshipProject();
    const project = await loadProject(root);

    // Create 9 learner files and save snapshot
    const learnerFiles = Array.from({ length: 9 }, (_, i) => `src/game/Extra${i + 1}.java`);
    for (const rel of learnerFiles) {
      await fs.writeFile(
        path.join(project.taskDirPath, rel),
        `package game;\npublic class Extra { // ${rel}\n}\n`,
        'utf8',
      );
    }

    // Switch to stage 2 (saves stage 1 & propagates all 9 files to stage 2)
    await switchStage(project, 2);
    const goodCommitHash = (await project.storage.resolveRef('stage_1002'))!;
    assert.ok(goodCommitHash);

    // Simulate IntelliJ wiping all 9 learner files from disk (leaving only Main.java!)
    for (const rel of learnerFiles) {
      await fs.unlink(path.join(project.taskDirPath, rel));
    }

    // Union diff against goodCommitHash MUST report 9 DELETED (NEVER "Contents are identical"!)
    const diff = await diffWorkspaceAgainstCommit(project, goodCommitHash.slice(0, 7));
    assert.equal(diff.isIdentical, false);
    assert.equal(diff.summary.deleted, 9);
    assert.equal(diff.summary.added, 0);
    assert.equal(diff.summary.modified, 0);
    const deletedPaths = diff.files.filter((f) => f.status === 'DELETED').map((f) => f.path);
    assert.deepEqual(deletedPaths, [...learnerFiles].sort());
    assert.ok(diff.files.find((f) => f.path === learnerFiles[0])!.unifiedDiff.includes('--- a/src/game/Extra1.java'));

    // Single-file restore recreates Extra1.java and writes non-destructive restore commit
    const singleRestore = await restoreFromCommit(project, goodCommitHash.slice(0, 7), {
      files: ['src/game/Extra1.java'],
    });
    assert.deepEqual(singleRestore.restoredFiles, ['src/game/Extra1.java']);
    assert.equal(fsSync.existsSync(path.join(project.taskDirPath, 'src/game/Extra1.java')), true);
    const singleCommit = await project.storage.getCommit(singleRestore.newCommitHash);
    assert.ok(singleCommit.message.startsWith(`Restore from ${goodCommitHash.slice(0, 7)}:`));

    // Full snapshot restore recreates all 9 files + updates task-info.yaml
    const fullRestore = await restoreFromCommit(project, goodCommitHash, { all: true });
    assert.ok(fullRestore.restoredFiles.length >= 10); // Main.java + 9 Extra*.java
    for (const rel of learnerFiles) {
      assert.equal(fsSync.existsSync(path.join(project.taskDirPath, rel)), true);
    }

    // Verify diff is now identical!
    const diffAfter = await diffWorkspaceAgainstCommit(project, goodCommitHash);
    assert.equal(diffAfter.isIdentical, true);
    assert.equal(diffAfter.summary.deleted, 0);
  });

  it('Bug C Regression: unbounded max-heap DAG pagination traverses 160+ commits with 10 merges to root', async () => {
    const dir = await makeTempDir('hs-bug-c-dag-');
    const storage = new FileBasedStorageV3(dir);
    await storage.init();

    // Build a synthetic DAG with 160 commits including 10 merge commits (well past IntelliJ's depth-20 cutoff!)
    let mainTip: string | null = null;
    let sideTip: string | null = null;
    const baseTs = 1700000000000;
    const expectedHashes: string[] = [];

    for (let i = 1; i <= 160; i++) {
      const snap = await storage.saveSnapshotEntries(
        new Map([['src/Main.java', createFileEntry(`// commit #${i}\n`)]]),
      );
      let parents: string[];
      if (i % 15 === 0 && sideTip && mainTip) {
        // 10 merge commits combining mainTip and sideTip (at i = 15, 30, ..., 150)
        parents = [mainTip, sideTip];
        sideTip = null;
      } else if (i % 15 === 7 && i < 150 && mainTip) {
        // 10 side branch commits that each merge back at the next multiple of 15
        const sideHash = await storage.saveCommitObject(snap, [mainTip], `Side commit #${i}`, baseTs + i * 1000);
        sideTip = sideHash;
        expectedHashes.push(sideHash);
        continue;
      } else {
        parents = mainTip ? [mainTip] : [];
      }
      const msg = i === 1 ? 'Root commit #1' : `Commit #${i}`;
      const cHash = await storage.saveCommitObject(snap, parents, msg, baseTs + i * 1000);
      mainTip = cHash;
      expectedHashes.push(cHash);
    }

    await storage.updateRef('stage_999', mainTip!);
    await storage.setHead('stage_999');

    // Paginate with pageSize=50 all the way to the root
    const visited: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    let mergeCount = 0;

    while (true) {
      pages++;
      const page = await getCommitHistoryPage(storage, {
        refFilter: 'stage_999',
        pageSize: 50,
        cursor,
      });
      for (const item of page.items) {
        visited.push(item.hash);
        if (item.isMerge) mergeCount++;
      }
      // Verify descending timestamp order within each page
      for (let k = 1; k < page.items.length; k++) {
        assert.ok(page.items[k - 1].timestampMs >= page.items[k].timestampMs);
      }
      if (!page.hasMore || !page.nextCursor) break;
      cursor = page.nextCursor;
      assert.ok(pages < 10, 'Pagination loop safety');
    }

    assert.equal(pages, 4);
    assert.equal(new Set(visited).size, visited.length, 'Zero duplicate commits across pages');
    assert.equal(visited.length, 160, 'All 160 commits including side branch merges reached');
    assert.equal(mergeCount, 10, 'All 10 merge commits preserved with parent links');
    assert.equal(visited[visited.length - 1], expectedHashes[0], 'Reached root commit #1');

    // Search filter finds root commit cleanly even at depth 160
    const searchPage = await getCommitHistoryPage(storage, {
      refFilter: 'stage_999',
      searchQuery: 'Root commit #1',
    });
    assert.equal(searchPage.items.length, 1);
    assert.equal(searchPage.items[0].message, 'Root commit #1');
  });

  it('YAML v5 round-trip & GradleScriptMigration with Termux Foojay guard', () => {
    const courseYaml = formatCourseInfoYaml({
      type: 'hyperskill',
      title: 'Test Course',
      language: 'English',
      summary: 'Line 1\nLine 2',
      programming_language: 'Java',
      programming_language_version: '11',
      content: ['Test Course'],
      additional_files: [{ name: 'build.gradle', visible: true }],
      mode: 'Study',
      yaml_version: 5,
    });
    const parsedCourse = parseCourseInfoYaml(courseYaml);
    assert.equal(parsedCourse.yaml_version, 5);
    assert.equal(parsedCourse.programming_language_version, '11');

    // Lesson omits is_template_based when true, writes false when explicitly false
    const lessonTrue = formatLessonInfoYaml({
      type: 'framework',
      content: ['Stage 1'],
      is_template_based: true,
    });
    assert.ok(!lessonTrue.includes('is_template_based'));
    assert.equal(parseLessonInfoYaml(lessonTrue).is_template_based, true);

    const lessonFalse = formatLessonInfoYaml({
      type: 'framework',
      content: ['Stage 1'],
      is_template_based: false,
    });
    assert.ok(lessonFalse.includes('is_template_based: false'));
    assert.equal(parseLessonInfoYaml(lessonFalse).is_template_based, false);

    // Task YAML preserves record: -1 and always emits learner_created
    const taskYaml = formatTaskInfoYaml({
      type: 'edu',
      files: [{ name: 'src/Main.java', visible: true, learner_created: false }],
      status: 'Unchecked',
      record: -1,
    });
    assert.ok(taskYaml.includes('learner_created: false'));
    assert.ok(taskYaml.includes('record: -1'));
    assert.equal(parseTaskInfoYaml(taskYaml).record, -1);

    // GradleScriptMigration Rule 1
    const oldBuild = `dependencies { testImplementation project(':util').sourceSets.main.output }`;
    assert.equal(
      migrateBuildGradle(oldBuild),
      `dependencies { testImplementation rootProject.project(':util').sourceSets.main.output }`,
    );
    // Idempotent when already prefixed with rootProject.
    assert.equal(
      migrateBuildGradle(`rootProject.project(':util').sourceSets.main.output`),
      `rootProject.project(':util').sourceSets.main.output`,
    );

    // GradleScriptMigration Rule 2: Desktop injects Foojay, Termux skips Foojay & adds auto-download=false
    const rawSettings = `buildscript {\n  dependencies {\n    classpath 'com.github.hyperskill:hs-gradle-plugin:release-SNAPSHOT'\n  }\n}\nrootProject.name = 'demo'\n`;
    const desktopSettings = migrateSettingsGradle(rawSettings, { isTermux: false });
    assert.ok(desktopSettings.includes("id 'org.gradle.toolchains.foojay-resolver-convention' version '1.0.0'"));

    const termuxFiles = migrateGradleAdditionalFiles(
      [
        { name: 'build.gradle', is_visible: true, text: oldBuild },
        { name: 'settings.gradle', is_visible: true, text: rawSettings },
      ],
      { isTermux: true },
    );
    const termuxSettings = termuxFiles.find((f) => f.name === 'settings.gradle')!.text;
    assert.ok(!termuxSettings.includes('foojay-resolver-convention'), 'Termux must skip Foojay auto-download');
    const termuxProps = termuxFiles.find((f) => f.name === 'gradle.properties');
    assert.ok(termuxProps && termuxProps.text.includes('org.gradle.java.installations.auto-download=false'));
  });

  it('StageSwitcher conflict strategies (keep, replace, merge) preserve [targetRef, currentRef] merge parent order', async () => {
    const root = await createSyntheticBattleshipProject();
    let project = await loadProject(root);

    // Stage 1 -> Stage 2 (first visit)
    await switchStage(project, 2);
    // Edit Main.java and add Stage2Helper.java on Stage 2
    await fs.writeFile(path.join(project.taskDirPath, 'src/game/Main.java'), '// Stage 2 edit\n', 'utf8');
    await fs.writeFile(path.join(project.taskDirPath, 'src/game/Stage2Helper.java'), 'class Stage2Helper {}\n', 'utf8');

    // Go back to Stage 1, edit Main.java differently and add Stage1Helper.java
    await switchStage(project, 1);
    await fs.writeFile(path.join(project.taskDirPath, 'src/game/Main.java'), '// Stage 1 divergent edit\n', 'utf8');
    await fs.writeFile(path.join(project.taskDirPath, 'src/game/Stage1Helper.java'), 'class Stage1Helper {}\n', 'utf8');

    const tip2Before = (await project.storage.resolveRef('stage_1002'))!;
    // Switch forward Stage 1 -> Stage 2 using `merge` strategy
    const res = await switchStage(project, 2, { strategy: 'merge' });
    assert.ok(res.conflicts.length >= 1, 'Expected conflict to be reported');

    // Merge commit MUST have parentHashes = [targetRefPriorCommit, currentRefCommit]
    const tip1Now = (await project.storage.resolveRef('stage_1001'))!;
    const tip2Now = (await project.storage.resolveRef('stage_1002'))!;
    const mergeCommit = await project.storage.getCommit(tip2Now);
    assert.deepEqual(mergeCommit.parentHashes, [tip2Before, tip1Now]);

    // Both learner files survive under merge strategy!
    assert.equal(fsSync.existsSync(path.join(project.taskDirPath, 'src/game/Stage1Helper.java')), true);
    assert.equal(fsSync.existsSync(path.join(project.taskDirPath, 'src/game/Stage2Helper.java')), true);
    assert.equal(await fs.readFile(path.join(project.taskDirPath, 'src/game/Main.java'), 'utf8'), '// Stage 1 divergent edit\n');

    // Reload verifies HEAD matches stage_1002
    project = await loadProject(root);
    assert.equal(project.currentStageIndex, 2);
  });
});
