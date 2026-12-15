import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AuthManager,
  CredentialStore,
  getLatestActiveStageIndex,
  hasLearnerModification,
  HyperskillApiClient,
  loadProject,
  pullSubmissionFromRemote,
  restoreFromCommit,
  scaffoldProjectFromApi,
  switchStage,
  syncProjectWithRemote,
  type FetchLike,
  type StepikBasedSubmission,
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

interface MockBattleshipApiOptions {
  stagesCompleted?: boolean[];
  submissions?: StepikBasedSubmission[];
  failProfile?: boolean;
  failSubmissions?: boolean;
}

const BATTLESHIP_STAGES = [
  { id: 2281, step: 35304, title: 'Take position!' },
  { id: 2282, step: 35305, title: 'Ready to fire!' },
  { id: 2283, step: 35306, title: 'The fog of war' },
  { id: 2284, step: 35307, title: 'End of the war' },
  { id: 2285, step: 35308, title: 'Add multiplayer' },
  { id: 2286, step: 35309, title: 'Friend or foe' },
];

const LEARNER_10_CLASSES = [
  'BattleShip.java',
  'Board.java',
  'CellState.java',
  'Coordinate.java',
  'GameLoop.java',
  'Player.java',
  'Ship.java',
  'ShipStatus.java',
  'ShipType.java',
  'ShootResult.java',
];

function makeSolutionFiles(stageLabel: string, extraClasses: string[]): Array<{ name: string; text: string; is_visible: boolean }> {
  const files: Array<{ name: string; text: string; is_visible: boolean }> = [
    {
      name: 'src/battleship/Main.java',
      text: `package battleship;\npublic class Main { // ${stageLabel}\n}\n`,
      is_visible: true,
    },
    ...extraClasses.map((cls) => ({
      name: `src/battleship/${cls}`,
      text: `package battleship;\npublic class ${cls.replace('.java', '')} { // ${stageLabel}\n}\n`,
      is_visible: true,
    })),
    {
      name: 'test/Tests.java',
      text: `// submission tampered test for ${stageLabel}\n`,
      is_visible: false,
    },
  ];
  return files;
}

async function createMockBattleshipApi(
  opts: MockBattleshipApiOptions = {},
): Promise<HyperskillApiClient> {
  const cfgDir = await makeTempDir('hs-mock-auth-');
  const store = new CredentialStore(cfgDir);
  await store.saveCredentials({
    accessToken: 'mock-access-token',
    refreshToken: 'mock-refresh-token',
    expiresAt: Math.floor(Date.now() / 1000) + 7200,
    user: { id: 777, fullname: 'Test Learner', username: 'learner777' },
  });

  const completedFlags = opts.stagesCompleted ?? [true, true, true, true, true, false];
  const submissions = opts.submissions ?? [];

  const fetchImpl: FetchLike = async (input) => {
    const url = new URL(String(input));
    const pathname = url.pathname;

    if (pathname === '/api/profiles/current') {
      if (opts.failProfile) {
        return new Response('Unauthorized', { status: 401 });
      }
      return new Response(
        JSON.stringify({
          profiles: [{ id: 777, fullname: 'Test Learner', email: 'test@example.com', is_guest: false, project: 383 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (pathname === '/api/projects/383') {
      return new Response(
        JSON.stringify({
          projects: [
            {
              id: 383,
              title: 'Battleship with Java',
              description: 'Battleship console game.',
              ide_files: 'https://hyperskill.org/api/projects/383/additional-files/additional_files.json',
              use_ide: true,
              language: 'java',
              environment: null,
              is_template_based: false,
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (pathname === '/api/stages') {
      return new Response(
        JSON.stringify({
          meta: { page: 1, has_next: false, has_previous: false },
          stages: BATTLESHIP_STAGES.map((st, idx) => ({
            id: st.id,
            title: st.title,
            step: st.step,
            is_completed: completedFlags[idx] ?? false,
          })),
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (pathname === '/api/steps') {
      const requestedIds = (url.searchParams.get('ids') ?? '')
        .split(',')
        .map((s) => Number.parseInt(s, 10))
        .filter((n) => !Number.isNaN(n));
      const steps = BATTLESHIP_STAGES.filter((st) => requestedIds.includes(st.step)).map((st, i) => ({
        id: st.step,
        position: i + 1,
        lesson: 99,
        progress: null,
        cost: 0,
        updated_at: '2026-12-15T00:00:00Z',
        title: st.title,
        check_profile: null,
        is_next: false,
        is_completed: completedFlags[BATTLESHIP_STAGES.findIndex((x) => x.step === st.step)] ?? false,
        is_recommended: false,
        is_remote_tested: false,
        framework: null,
        topic: null,
        topic_theory: null,
        block: {
          name: 'pycharm',
          text: `<h2>${st.title}</h2><p>Stage ${st.id}</p>`,
          video: null,
          feedback_correct: null,
          feedback_wrong: null,
          options: {
            task_type: 'edu',
            files: [
              {
                name: 'src/battleship/Main.java',
                is_visible: true,
                text: `package battleship;\npublic class Main { // starter template ${st.id}\n}\n`,
              },
              {
                name: 'test/Tests.java',
                is_visible: true,
                text: `public class Tests { // canonical tests for stage ${st.id}\n}\n`,
              },
            ],
          },
        },
      }));
      return new Response(
        JSON.stringify({ meta: { page: 1, has_next: false, has_previous: false }, steps }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (pathname.endsWith('/additional_files.json')) {
      return new Response(
        JSON.stringify({
          additional_files: [
            { name: 'build.gradle', is_visible: true, text: 'plugins { id "java" }\n' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (pathname === '/api/topics') {
      return new Response(
        JSON.stringify({ meta: { page: 1, has_next: false, has_previous: false }, topics: [] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    if (pathname === '/api/submissions') {
      if (opts.failSubmissions) {
        return new Response('Server error', { status: 500 });
      }
      const stepParam = url.searchParams.get('step') ?? '';
      const stepSet = new Set(
        stepParam
          .split(',')
          .map((s) => Number.parseInt(s, 10))
          .filter((n) => !Number.isNaN(n)),
      );
      const filtered = submissions.filter((s) => typeof s.step === 'number' && stepSet.has(s.step));
      return new Response(
        JSON.stringify({
          meta: { page: 1, has_next: false, has_previous: false },
          submissions: filtered,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }

    const singleSubMatch = pathname.match(/^\/api\/submissions\/(\d+)$/);
    if (singleSubMatch) {
      const subId = Number.parseInt(singleSubMatch[1], 10);
      const found = submissions.find((s) => s.id === subId);
      if (!found) {
        return new Response('Not found', { status: 404 });
      }
      return new Response(JSON.stringify({ submissions: [found] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const auth = new AuthManager({ store, fetchImpl });
  return new HyperskillApiClient({ auth, fetchImpl });
}

describe('getLatestActiveStageIndex', () => {
  it('returns first uncompleted stage, last stage if all completed, 1 if none completed, and respects correct submissions', () => {
    // Stages 1..5 completed, Stage 6 uncompleted -> 6
    assert.equal(
      getLatestActiveStageIndex([
        { is_completed: true },
        { is_completed: true },
        { is_completed: true },
        { is_completed: true },
        { is_completed: true },
        { is_completed: false },
      ]),
      6,
    );

    // All completed -> last stage (6)
    assert.equal(
      getLatestActiveStageIndex([
        { is_completed: true },
        { is_completed: true },
        { is_completed: true },
        { is_completed: true },
        { is_completed: true },
        { is_completed: true },
      ]),
      6,
    );

    // None completed -> 1
    assert.equal(
      getLatestActiveStageIndex([
        { is_completed: false },
        { is_completed: false },
        { is_completed: false },
      ]),
      1,
    );

    // Empty stages -> 1
    assert.equal(getLatestActiveStageIndex([]), 1);

    // status === 'Solved' / taskInfo.status === 'Solved'
    assert.equal(
      getLatestActiveStageIndex([
        { status: 'Solved' },
        { taskInfo: { status: 'Solved' } },
        { status: 'Unchecked' },
      ]),
      3,
    );

    // Submission-derived completion: stage 5 API flag still false, but has status='correct' submission -> 6
    const stages = BATTLESHIP_STAGES.map((st, idx) => ({
      step: st.step,
      is_completed: idx < 4, // 1..4 completed, 5..6 false
    }));
    const subs: StepikBasedSubmission[] = [
      { id: 500, attempt: 50, step: 35308, status: 'correct', time: '2026-12-15T01:00:00Z' },
    ];
    assert.equal(getLatestActiveStageIndex(stages, subs), 6);

    // Map form of submissions
    const subMap = new Map<number, StepikBasedSubmission[]>([[35308, subs]]);
    assert.equal(getLatestActiveStageIndex(stages, subMap), 6);
  });
});

describe('scaffoldProjectFromApi with automatic stage selection and remote submissions', () => {
  it('auto-selects Stage 6 and loads Stage 6 rejected WIP submission (11 files, learner_created, HEAD=stage_2286, learnerModified=true)', async () => {
    const submissions: StepikBasedSubmission[] = [
      {
        id: 5005,
        attempt: 505,
        step: 35308,
        status: 'correct',
        time: '2026-12-14T10:00:00Z',
        reply: {
          score: '1',
          solution: makeSolutionFiles('stage5-solved', LEARNER_10_CLASSES.slice(0, 8)),
        },
      },
      {
        id: 6001,
        attempt: 601,
        step: 35309,
        status: 'wrong',
        time: '2026-12-15T01:00:00Z',
        reply: {
          score: '0',
          solution: makeSolutionFiles('stage6-older-wip', LEARNER_10_CLASSES.slice(0, 5)),
        },
      },
      {
        id: 6006,
        attempt: 606,
        step: 35309,
        status: 'rejected',
        time: '2026-12-15T02:00:00Z',
        reply: {
          score: '0',
          solution: makeSolutionFiles('stage6-latest-rejected', LEARNER_10_CLASSES),
        },
      },
    ];

    const api = await createMockBattleshipApi({
      stagesCompleted: [true, true, true, true, true, false],
      submissions,
    });
    const targetDir = await makeTempDir('hs-open-stage6-');

    const res = await scaffoldProjectFromApi(api, 383, {
      targetDir,
      fetchTopics: false,
    });

    assert.equal(res.currentStage, 6);
    assert.equal(res.totalStages, 6);
    assert.equal(res.loadedSubmissionId, 6006);
    assert.equal(res.restoredFiles.length, 11);

    // HEAD must be stage_2286
    const head = await res.project.storage.getHead();
    assert.equal(head, 'stage_2286');

    // All 11 visible source files exist on disk with Stage 6 latest submission content
    const mainDisk = await fs.readFile(path.join(res.project.taskDirPath, 'src/battleship/Main.java'), 'utf8');
    assert.ok(mainDisk.includes('stage6-latest-rejected'));
    for (const cls of LEARNER_10_CLASSES) {
      const content = await fs.readFile(path.join(res.project.taskDirPath, 'src/battleship', cls), 'utf8');
      assert.ok(content.includes('stage6-latest-rejected'));
    }

    // Canonical test/Tests.java for Stage 6 is preserved (NOT overwritten by submission's test file)
    const testDisk = await fs.readFile(path.join(res.project.taskDirPath, 'test/Tests.java'), 'utf8');
    assert.ok(testDisk.includes('canonical tests for stage 2286'));
    assert.ok(!testDisk.includes('tampered'));

    // Stage 6 task-info.yaml registers all 10 extra learner files with visible: true, learner_created: true
    const reloaded = await loadProject(targetDir);
    const stage6 = reloaded.stages[5];
    assert.equal(reloaded.currentStageIndex, 6);
    for (const cls of LEARNER_10_CLASSES) {
      const tf = stage6.taskInfo.files.find((f) => f.name === `src/battleship/${cls}`);
      assert.ok(tf, `Missing task-info.yaml entry for ${cls}`);
      assert.equal(tf!.visible, true);
      assert.equal(tf!.learner_created, true);
    }

    // storage_v3 commit for stage_2286 has expected message & learnerModified: true on source files
    const commitHash = (await reloaded.storage.resolveRef('stage_2286'))!;
    const commit = await reloaded.storage.getCommit(commitHash);
    assert.equal(commit.message, "Load submission from server for 'Friend or foe' (submission #6006)");

    const snap = (await reloaded.storage.getSnapshot('stage_2286'))!;
    assert.equal(hasLearnerModification(snap.get('src/battleship/Main.java')!), true);
    assert.equal(hasLearnerModification(snap.get('src/battleship/Board.java')!), true);
    assert.equal(hasLearnerModification(snap.get('test/Tests.java')!), false);

    // Stage 5 ref was also seeded cleanly
    const stage5Hash = await reloaded.storage.resolveRef('stage_2285');
    assert.ok(stage5Hash);
    const stage5Commit = await reloaded.storage.getCommit(stage5Hash!);
    assert.equal(stage5Commit.message, "Load submission from server for 'Add multiplayer' (submission #5005)");
  });

  it('propagates Stage 5 submission onto Stage 6 when Stage 6 has no submission yet', async () => {
    const submissions: StepikBasedSubmission[] = [
      {
        id: 5005,
        attempt: 505,
        step: 35308,
        status: 'correct',
        time: '2026-12-14T10:00:00Z',
        reply: {
          score: '1',
          solution: makeSolutionFiles('stage5-carried-forward', LEARNER_10_CLASSES.slice(0, 9)),
        },
      },
    ];

    const api = await createMockBattleshipApi({
      stagesCompleted: [true, true, true, true, true, false],
      submissions,
    });
    const targetDir = await makeTempDir('hs-open-stage5-fallback-');

    const res = await scaffoldProjectFromApi(api, 383, {
      targetDir,
      fetchTopics: false,
    });

    assert.equal(res.currentStage, 6);
    assert.equal(res.loadedSubmissionId, 5005);
    assert.equal(res.restoredFiles.length, 10); // Main.java + 9 learner classes

    // Stage 5's visible files are materialized into Stage 6 workspace
    const boardDisk = await fs.readFile(path.join(res.project.taskDirPath, 'src/battleship/Board.java'), 'utf8');
    assert.ok(boardDisk.includes('stage5-carried-forward'));

    // Canonical Stage 6 tests are preserved
    const testDisk = await fs.readFile(path.join(res.project.taskDirPath, 'test/Tests.java'), 'utf8');
    assert.ok(testDisk.includes('canonical tests for stage 2286'));

    // Stage 6 task-info.yaml has learner_created: true for propagated files
    const reloaded = await loadProject(targetDir);
    assert.equal(await reloaded.storage.getHead(), 'stage_2286');
    const stage6 = reloaded.stages[5];
    assert.equal(
      stage6.taskInfo.files.find((f) => f.name === 'src/battleship/Board.java')?.learner_created,
      true,
    );
  });

  it('gracefully continues when unauthenticated/offline or when loadSubmissions is false', async () => {
    const api = await createMockBattleshipApi({
      stagesCompleted: [true, true, true, true, true, false],
      failProfile: true,
    });
    const targetDir = await makeTempDir('hs-open-unauth-');

    const res = await scaffoldProjectFromApi(api, 383, {
      targetDir,
      fetchTopics: false,
    });

    assert.equal(res.currentStage, 6);
    assert.equal(res.loadedSubmissionId, null);
    assert.deepEqual(res.restoredFiles, []);

    const mainDisk = await fs.readFile(path.join(res.project.taskDirPath, 'src/battleship/Main.java'), 'utf8');
    assert.ok(mainDisk.includes('starter template 2286'));
  });

  it('jumps cleanly from Stage 1 to Stage 6 in one switchStage call without losing seeded submission files', async () => {
    const submissions: StepikBasedSubmission[] = [
      {
        id: 1001,
        attempt: 101,
        step: 35304,
        status: 'correct',
        time: '2026-12-10T10:00:00Z',
        reply: { score: '1', solution: makeSolutionFiles('stage1-solved', ['Board.java']) },
      },
      {
        id: 6006,
        attempt: 606,
        step: 35309,
        status: 'rejected',
        time: '2026-12-15T02:00:00Z',
        reply: { score: '0', solution: makeSolutionFiles('stage6-wip', LEARNER_10_CLASSES) },
      },
    ];

    const api = await createMockBattleshipApi({
      stagesCompleted: [true, true, true, true, true, false],
      submissions,
    });
    const targetDir = await makeTempDir('hs-open-switch-1-to-6-');

    // Open explicitly on Stage 1
    const res = await scaffoldProjectFromApi(api, 383, {
      targetDir,
      initialStage: 1,
      fetchTopics: false,
    });
    assert.equal(res.currentStage, 1);

    // Jump directly to Stage 6 in a single call
    const project = await loadProject(targetDir);
    const sw = await switchStage(project, 6);
    assert.equal(sw.fromStage, 1);
    assert.equal(sw.toStage, 6);
    assert.equal(sw.conflicts.length, 0);

    // All 11 Stage 6 files and Stage 6 canonical tests are on disk
    const mainDisk = await fs.readFile(path.join(project.taskDirPath, 'src/battleship/Main.java'), 'utf8');
    assert.ok(mainDisk.includes('stage6-wip'));
    for (const cls of LEARNER_10_CLASSES) {
      assert.equal(fsSync.existsSync(path.join(project.taskDirPath, 'src/battleship', cls)), true);
    }
    const testDisk = await fs.readFile(path.join(project.taskDirPath, 'test/Tests.java'), 'utf8');
    assert.ok(testDisk.includes('canonical tests for stage 2286'));
  });
});

describe('pullSubmissionFromRemote and syncProjectWithRemote', () => {
  it('creates a pre-pull backup commit, writes visible files, preserves test/Tests.java, updates task-info.yaml, and saves a learnerModified commit', async () => {
    const submissions: StepikBasedSubmission[] = [
      {
        id: 6010,
        attempt: 610,
        step: 35309,
        status: 'correct',
        time: '2026-12-15T01:00:00Z',
        reply: {
          score: '1',
          solution: makeSolutionFiles('stage6-solved', ['Board.java']),
        },
      },
      {
        id: 6011,
        attempt: 611,
        step: 35309,
        status: 'rejected',
        time: '2026-12-15T03:00:00Z',
        reply: {
          score: '0',
          solution: [
            ...makeSolutionFiles('stage6-newer-wip', ['Board.java', 'Player.java']),
            // Even if a server payload marks a test file visible or uses traversal, both must be skipped
            { name: 'test/Tests.java', text: '// evil overwrite', is_visible: true },
            { name: '../escaped.txt', text: 'nope', is_visible: true },
          ],
        },
      },
    ];

    const api = await createMockBattleshipApi({
      stagesCompleted: [true, true, true, true, true, false],
      submissions,
    });
    const targetDir = await makeTempDir('hs-pull-sub-');

    // Open without submissions first
    await scaffoldProjectFromApi(api, 383, {
      targetDir,
      fetchTopics: false,
      loadSubmissions: false,
    });

    const project = await loadProject(targetDir);
    assert.equal(project.currentStageIndex, 6);

    // Make a local edit that must be preserved in the pre-pull backup commit
    const localWork = 'package battleship;\npublic class Main { // precious local edit\n}\n';
    await fs.writeFile(path.join(project.taskDirPath, 'src/battleship/Main.java'), localWork, 'utf8');

    // Pull latest submission (should pick #6011 WIP)
    const pullRes = await pullSubmissionFromRemote(api, project);
    assert.equal(pullRes.submissionId, 6011);
    assert.equal(pullRes.stageIndex, 6);
    assert.equal(pullRes.fromStageIndex, 6);
    assert.equal(pullRes.status, 'rejected');
    assert.deepEqual(pullRes.filesWritten, [
      'src/battleship/Board.java',
      'src/battleship/Main.java',
      'src/battleship/Player.java',
    ]);
    assert.ok(pullRes.backupCommitHash);
    assert.ok(pullRes.newCommitHash);
    assert.notEqual(pullRes.backupCommitHash, pullRes.newCommitHash);

    // Verify backup commit message & recoverability
    const backupCommit = await project.storage.getCommit(pullRes.backupCommitHash!);
    assert.equal(backupCommit.message, 'Auto-save before pulling submission #6011');
    const backupSnap = await project.storage.getSnapshotByHash(backupCommit.snapshotHash);
    assert.equal(backupSnap.get('src/battleship/Main.java')?.content, localWork);

    // Verify new commit message, parent link, and learnerModified metadata
    const newCommit = await project.storage.getCommit(pullRes.newCommitHash);
    assert.equal(newCommit.message, "Load submission from server for 'Friend or foe' (submission #6011)");
    assert.deepEqual(newCommit.parentHashes, [pullRes.backupCommitHash]);
    const newSnap = await project.storage.getSnapshotByHash(newCommit.snapshotHash);
    assert.equal(hasLearnerModification(newSnap.get('src/battleship/Main.java')!), true);
    assert.equal(hasLearnerModification(newSnap.get('src/battleship/Player.java')!), true);
    assert.equal(hasLearnerModification(newSnap.get('test/Tests.java')!), false);

    // Canonical test/Tests.java untouched and path traversal blocked
    const testContent = await fs.readFile(path.join(project.taskDirPath, 'test/Tests.java'), 'utf8');
    assert.ok(testContent.includes('canonical tests for stage 2286'));
    assert.equal(fsSync.existsSync(path.join(project.lessonDirPath, 'escaped.txt')), false);

    // task-info.yaml updated with learner_created: true for Board.java and Player.java
    const reloaded = await loadProject(targetDir);
    const s6 = reloaded.stages[5];
    assert.equal(s6.taskInfo.files.find((f) => f.name === 'src/battleship/Board.java')?.learner_created, true);
    assert.equal(s6.taskInfo.files.find((f) => f.name === 'src/battleship/Player.java')?.learner_created, true);

    // Verify --solved-only selects #6010 instead of #6011
    const solvedPull = await pullSubmissionFromRemote(api, reloaded, { solvedOnly: true });
    assert.equal(solvedPull.submissionId, 6010);
    assert.equal(solvedPull.status, 'correct');

    // Verify local edit can still be restored from the pre-pull backup commit
    await restoreFromCommit(reloaded, pullRes.backupCommitHash!, { files: ['src/battleship/Main.java'] });
    const restoredMain = await fs.readFile(path.join(reloaded.taskDirPath, 'src/battleship/Main.java'), 'utf8');
    assert.equal(restoredMain, localWork);
  });

  it('syncProjectWithRemote jumps to latest active stage and pulls submission when jumpToLatest and pullSubmissions are enabled', async () => {
    // Initially open with only Stage 1 uncompleted (no submissions)
    const initialApi = await createMockBattleshipApi({
      stagesCompleted: [false, false, false, false, false, false],
      submissions: [],
    });
    const targetDir = await makeTempDir('hs-sync-latest-pull-');
    await scaffoldProjectFromApi(initialApi, 383, {
      targetDir,
      fetchTopics: false,
      loadSubmissions: false,
    });

    const project = await loadProject(targetDir);
    assert.equal(project.currentStageIndex, 1);

    // Now server reports stages 1..5 completed and stage 6 has a submission
    const updatedApi = await createMockBattleshipApi({
      stagesCompleted: [true, true, true, true, true, false],
      submissions: [
        {
          id: 6099,
          attempt: 699,
          step: 35309,
          status: 'wrong',
          time: '2026-12-15T04:00:00Z',
          reply: {
            score: '0',
            solution: makeSolutionFiles('stage6-from-sync', ['Board.java', 'Ship.java']),
          },
        },
      ],
    });

    const syncRes = await syncProjectWithRemote(updatedApi, project, {
      jumpToLatest: true,
      pullSubmissions: true,
    });

    assert.deepEqual(syncRes.updatedStages, [1, 2, 3, 4, 5]);
    assert.equal(syncRes.latestActiveStage, 6);
    assert.equal(syncRes.switchedToStage, 6);
    assert.equal(syncRes.pulledSubmissionId, 6099);
    assert.deepEqual(syncRes.filesWritten, [
      'src/battleship/Board.java',
      'src/battleship/Main.java',
      'src/battleship/Ship.java',
    ]);

    const reloaded = await loadProject(targetDir);
    assert.equal(reloaded.currentStageIndex, 6);
    const shipContent = await fs.readFile(path.join(reloaded.taskDirPath, 'src/battleship/Ship.java'), 'utf8');
    assert.ok(shipContent.includes('stage6-from-sync'));
  });

  it('pullSubmissionFromRemote falls back to preceding stage when target stage has no submission and supports explicit submissionId and CodeTask reply.code', async () => {
    const submissions: StepikBasedSubmission[] = [
      {
        id: 5050,
        attempt: 550,
        step: 35308,
        status: 'correct',
        time: '2026-12-14T12:00:00Z',
        reply: {
          score: '1',
          solution: makeSolutionFiles('stage5-fallback-pull', ['Board.java']),
        },
      },
      {
        id: 5051,
        attempt: 551,
        step: 35308,
        status: 'correct',
        time: '2026-12-14T11:00:00Z',
        reply: {
          code: 'package battleship;\npublic class Main { // code-task-reply\n}\n',
          language: 'java17',
          version: 21,
        },
      },
    ];

    const api = await createMockBattleshipApi({
      stagesCompleted: [true, true, true, true, true, false],
      submissions,
    });
    const targetDir = await makeTempDir('hs-pull-fallback-');
    await scaffoldProjectFromApi(api, 383, {
      targetDir,
      fetchTopics: false,
      loadSubmissions: false,
    });

    const project = await loadProject(targetDir);
    assert.equal(project.currentStageIndex, 6);

    // Stage 6 has no submission -> falls back to Stage 5 (#5050) and reports fromStageIndex=5
    const fallbackRes = await pullSubmissionFromRemote(api, project);
    assert.equal(fallbackRes.submissionId, 5050);
    assert.equal(fallbackRes.stageIndex, 6);
    assert.equal(fallbackRes.fromStageIndex, 5);
    assert.deepEqual(fallbackRes.filesWritten, ['src/battleship/Board.java', 'src/battleship/Main.java']);

    // Explicit submissionId with CodeTask reply.code (#5051)
    const codeRes = await pullSubmissionFromRemote(api, project, { submissionId: 5051 });
    assert.equal(codeRes.submissionId, 5051);
    assert.equal(codeRes.stageIndex, 6);
    assert.equal(codeRes.fromStageIndex, 5);
    assert.deepEqual(codeRes.filesWritten, ['src/battleship/Main.java']);
    const mainDisk = await fs.readFile(path.join(project.taskDirPath, 'src/battleship/Main.java'), 'utf8');
    assert.ok(mainDisk.includes('code-task-reply'));
  });

  it('never writes build.gradle, settings.gradle, or root Gradle files into <lesson>/task/, task-info.yaml, or storage_v3', async () => {
    const rootBuildGradle = [
      "apply plugin: 'hyperskill'",
      'subprojects { apply plugin: "java" }',
      'wrapper { gradleVersion = hs.gradle.version }',
    ].join('\n');
    const rootSettingsGradle = [
      'buildscript {',
      '  dependencies {',
      '    classpath "com.github.hyperskill:hs-gradle-plugin:release-SNAPSHOT"',
      '  }',
      '}',
      "include 'util'",
    ].join('\n');

    const cfgDir = await makeTempDir('hs-gradle-leak-auth-');
    const store = new CredentialStore(cfgDir);
    await store.saveCredentials({
      accessToken: 'tok',
      refreshToken: 'ref',
      expiresAt: Math.floor(Date.now() / 1000) + 7200,
      user: { id: 777, fullname: 'Test Learner', username: 'learner777' },
    });

    const submissions: StepikBasedSubmission[] = [
      {
        id: 8801,
        attempt: 881,
        step: 35309,
        status: 'rejected',
        time: '2026-12-15T05:00:00Z',
        reply: {
          score: '0',
          solution: [
            { name: 'src/battleship/Main.java', text: 'package battleship;\npublic class Main {}\n', is_visible: true },
            { name: 'src/battleship/Board.java', text: 'package battleship;\npublic class Board {}\n', is_visible: true },
            // Simulate a server submission polluted with root build files
            { name: 'build.gradle', text: rootBuildGradle, is_visible: true },
            { name: 'settings.gradle', text: rootSettingsGradle, is_visible: true },
            { name: 'gradle.properties', text: 'org.gradle.jvmargs=-Xmx512m\n', is_visible: true },
            { name: 'gradlew', text: '#!/bin/sh\n', is_visible: true },
            { name: 'gradle/wrapper/gradle-wrapper.properties', text: 'distributionUrl=...\n', is_visible: true },
            { name: 'util/src/Helper.java', text: 'class Helper {}\n', is_visible: true },
            { name: 'pom.xml', text: '<project/>\n', is_visible: true },
          ],
        },
      },
    ];

    const fetchImpl: FetchLike = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/profiles/current') {
        return new Response(
          JSON.stringify({ profiles: [{ id: 777, fullname: 'Test Learner', email: 't@e.com', is_guest: false, project: 383 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/projects/383') {
        return new Response(
          JSON.stringify({
            projects: [{
              id: 383,
              title: 'Battleship with Java',
              description: 'Desc',
              ide_files: 'https://hyperskill.org/api/projects/383/additional-files/additional_files.json',
              use_ide: true,
              language: 'java',
              environment: null,
              is_template_based: false,
            }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/stages') {
        return new Response(
          JSON.stringify({
            meta: { page: 1, has_next: false, has_previous: false },
            stages: [
              { id: 2285, step: 35308, title: 'Stage 5', is_completed: true },
              { id: 2286, step: 35309, title: 'Stage 6', is_completed: false },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/steps') {
        return new Response(
          JSON.stringify({
            meta: { page: 1, has_next: false, has_previous: false },
            steps: [35308, 35309].map((stepId, idx) => ({
              id: stepId,
              position: idx + 1,
              lesson: 99,
              progress: null,
              cost: 0,
              updated_at: '2026-12-15T00:00:00Z',
              title: `Stage ${idx + 5}`,
              check_profile: 'hyperskill_java',
              is_next: false,
              is_completed: idx === 0,
              is_recommended: false,
              is_remote_tested: false,
              framework: null,
              topic: null,
              topic_theory: null,
              block: {
                name: 'pycharm',
                text: `<p>Stage ${idx + 5}</p>`,
                video: null,
                feedback_correct: null,
                feedback_wrong: null,
                options: {
                  task_type: 'edu',
                  files: [
                    { name: 'src/battleship/Main.java', is_visible: true, text: 'package battleship;\nclass Main {}\n' },
                    { name: 'test/Tests.java', is_visible: false, text: 'class Tests {}\n' },
                    // Even if step.block.options.files unexpectedly includes build.gradle, it must be excluded from task/
                    { name: 'build.gradle', is_visible: true, text: rootBuildGradle },
                  ],
                  // Hyperskill API puts project-root Gradle files under options.hyperskill.files
                  hyperskill: {
                    files: [
                      { name: 'build.gradle', is_visible: true, text: rootBuildGradle },
                      { name: 'settings.gradle', is_visible: true, text: rootSettingsGradle },
                    ],
                  },
                },
              },
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname.endsWith('/additional_files.json')) {
        // Simulate additional_files.json returning empty so step.block.options.hyperskill.files populates project root
        return new Response(JSON.stringify({ additional_files: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/topics') {
        return new Response(
          JSON.stringify({ meta: { page: 1, has_next: false, has_previous: false }, topics: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/submissions') {
        return new Response(
          JSON.stringify({ meta: { page: 1, has_next: false, has_previous: false }, submissions }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const auth = new AuthManager({ store, fetchImpl });
    const api = new HyperskillApiClient({ auth, fetchImpl });
    const targetDir = await makeTempDir('hs-gradle-no-leak-');

    const res = await scaffoldProjectFromApi(api, 383, { targetDir, fetchTopics: false });
    assert.equal(res.currentStage, 2);
    assert.equal(res.loadedSubmissionId, 8801);
    assert.deepEqual(res.restoredFiles, ['src/battleship/Board.java', 'src/battleship/Main.java']);

    // Root directory MUST have migrated build.gradle and settings.gradle (from hyperskill.files)
    assert.equal(fsSync.existsSync(path.join(targetDir, 'build.gradle')), true);
    assert.equal(fsSync.existsSync(path.join(targetDir, 'settings.gradle')), true);
    const rootSettingsOnDisk = await fs.readFile(path.join(targetDir, 'settings.gradle'), 'utf8');
    assert.ok(rootSettingsOnDisk.includes('foojay-resolver-convention'));

    // <lesson>/task/ MUST NOT contain build.gradle, settings.gradle, gradle.properties, gradlew, gradle/, util/, or pom.xml
    for (const forbidden of [
      'build.gradle',
      'settings.gradle',
      'gradle.properties',
      'gradlew',
      'gradle/wrapper/gradle-wrapper.properties',
      'util/src/Helper.java',
      'pom.xml',
    ]) {
      assert.equal(
        fsSync.existsSync(path.join(res.project.taskDirPath, forbidden)),
        false,
        `Forbidden root build file leaked into task/: ${forbidden}`,
      );
    }

    // No stage task-info.yaml or storage_v3 snapshot may list build.gradle / settings.gradle
    const reloaded = await loadProject(targetDir);
    for (const st of reloaded.stages) {
      assert.equal(
        st.taskInfo.files.some((f) => f.name === 'build.gradle' || f.name === 'settings.gradle'),
        false,
        `Stage ${st.index} task-info.yaml must not list build.gradle or settings.gradle`,
      );
    }
    const snap = (await reloaded.storage.getSnapshot('stage_2286'))!;
    assert.equal(snap.has('build.gradle'), false);
    assert.equal(snap.has('settings.gradle'), false);

    // Explicit pullSubmissionFromRemote also blocks polluted root build files
    const pullRes = await pullSubmissionFromRemote(api, reloaded);
    assert.deepEqual(pullRes.filesWritten, ['src/battleship/Board.java', 'src/battleship/Main.java']);
    assert.equal(fsSync.existsSync(path.join(reloaded.taskDirPath, 'build.gradle')), false);
    assert.equal(fsSync.existsSync(path.join(reloaded.taskDirPath, 'settings.gradle')), false);
  });
});
