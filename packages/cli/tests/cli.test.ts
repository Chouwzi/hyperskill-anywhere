import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  AuthManager,
  createFileEntry,
  CredentialStore,
  FileBasedStorageV3,
  HyperskillApiClient,
  writeCourseInfoFile,
  writeCourseRemoteInfoFile,
  writeLessonInfoFile,
  writeTaskInfoFile,
  writeTaskRemoteInfoFile,
  type CommandExecutor,
  type FetchLike,
  type FileEntry,
  type StepikBasedSubmission,
} from '@hyperskill-anywhere/core';
import { runCli, type CliEnvelope } from '../src';

const execFileAsync = promisify(execFile);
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

async function createSandboxCliProject(): Promise<{ root: string; initialCommit: string }> {
  const root = await makeTempDir('hs-cli-sandbox-');
  const lessonDir = path.join(root, 'Sandbox Battle');
  const stage1Dir = path.join(lessonDir, 'Create the field');
  const stage2Dir = path.join(lessonDir, 'Place all ships');
  const taskDir = path.join(lessonDir, 'task');
  await fs.mkdir(stage1Dir, { recursive: true });
  await fs.mkdir(stage2Dir, { recursive: true });
  await fs.mkdir(path.join(taskDir, 'src', 'game'), { recursive: true });
  await fs.mkdir(path.join(taskDir, 'test'), { recursive: true });

  await writeCourseInfoFile(root, {
    type: 'hyperskill',
    title: 'Sandbox Battle',
    language: 'English',
    summary: 'Sandbox test project',
    programming_language: 'Java',
    programming_language_version: '11',
    content: ['Sandbox Battle'],
    additional_files: [],
    mode: 'Study',
    yaml_version: 5,
  });

  await writeCourseRemoteInfoFile(root, {
    hyperskill_project: {
      id: 383,
      ide_files: 'https://hyperskill.org/api/projects/383/additional-files/additional_files.json',
      is_template_based: false,
      use_ide: true,
    },
    update_date: 'Sun, 13 Dec 2026 12:00:00 UTC',
    stages: [
      { id: 2281, step: 35304, is_completed: true },
      { id: 2282, step: 35305, is_completed: false },
    ],
    topics: {
      '0': [{ title: 'Arrays', theory_id: 3511 }],
      '1': [{ title: 'Loops', theory_id: 3505 }],
    },
  });

  await writeLessonInfoFile(lessonDir, {
    type: 'framework',
    content: ['Create the field', 'Place all ships'],
    is_template_based: true,
  });

  await writeTaskInfoFile(stage1Dir, {
    type: 'edu',
    files: [
      { name: 'src/game/Main.java', visible: true, learner_created: false },
      { name: 'test/Tests.java', visible: true, learner_created: false },
    ],
    feedback_link: 'https://hyperskill.org/projects/383/stages/2281/implement#comment',
    status: 'Solved',
    record: -1,
  });
  await writeTaskRemoteInfoFile(stage1Dir, { id: 35304 });
  await fs.writeFile(
    path.join(stage1Dir, 'task.html'),
    '<div class="step-text"><h2>Stage 1</h2><p>Create <code>10x10</code> field.</p></div>\n',
    'utf8',
  );

  await writeTaskInfoFile(stage2Dir, {
    type: 'edu',
    files: [
      { name: 'src/game/Main.java', visible: true, learner_created: false },
      { name: 'src/game/Board.java', visible: true, learner_created: true },
      { name: 'test/Tests.java', visible: true, learner_created: false },
    ],
    feedback_link: 'https://hyperskill.org/projects/383/stages/2282/implement#comment',
    status: 'Unchecked',
    record: -1,
  });
  await writeTaskRemoteInfoFile(stage2Dir, { id: 35305 });
  await fs.writeFile(
    path.join(stage2Dir, 'task.html'),
    '<div class="step-text"><h2>Stage 2</h2><p>Place all <strong>5</strong> ships.</p></div>\n',
    'utf8',
  );

  // Materialize Stage 2 files and save initial snapshot WITH Board.java
  const mainContent = 'package game;\npublic class Main {}\n';
  const boardContent = 'package game;\npublic class Board {}\n';
  const testContent = 'public class Tests {}\n';
  await fs.writeFile(path.join(taskDir, 'src', 'game', 'Main.java'), mainContent, 'utf8');
  await fs.writeFile(path.join(taskDir, 'src', 'game', 'Board.java'), boardContent, 'utf8');
  await fs.writeFile(path.join(taskDir, 'test', 'Tests.java'), testContent, 'utf8');

  const storage = FileBasedStorageV3.forProject(root);
  await storage.init();
  await storage.saveSnapshot(
    'stage_2281',
    new Map<string, FileEntry>([
      ['src/game/Main.java', createFileEntry(mainContent)],
      ['test/Tests.java', createFileEntry(testContent, { editable: false, propagatable: false })],
    ]),
    null,
    'Initial stage 1',
  );
  await storage.saveSnapshot(
    'stage_2282',
    new Map<string, FileEntry>([
      ['src/game/Main.java', createFileEntry(mainContent)],
      ['src/game/Board.java', createFileEntry(boardContent)],
      ['test/Tests.java', createFileEntry(testContent, { editable: false, propagatable: false })],
    ]),
    'stage_2281',
    'Auto-save with Board.java',
  );
  await storage.setHead('stage_2282');
  const initialCommit = (await storage.resolveRef('stage_2282'))!;

  // Delete Board.java from disk to verify `diff` and `restore` JSON contracts!
  await fs.unlink(path.join(taskDir, 'src', 'game', 'Board.java'));

  return { root, initialCommit };
}

async function execJsonCli(
  args: string[],
  auth?: AuthManager,
  api?: HyperskillApiClient,
): Promise<{ exitCode: number; json: CliEnvelope; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outcome = await runCli([...args, '--json'], {
    stdout: (s) => { stdout += s; },
    stderr: (s) => { stderr += s; },
    isTty: false,
    auth,
    api,
  });
  // Verify stdout is strictly a single valid JSON object!
  const parsed = JSON.parse(stdout.trim()) as CliEnvelope;
  return { exitCode: outcome.exitCode, json: parsed, stderr };
}

describe('CLI --json contract tests', () => {
  it('validates status, stages, desc, history, diff (with DELETED file), restore, switch, and doctor JSON contracts', async () => {
    const { root, initialCommit } = await createSandboxCliProject();
    const cfgDir = await makeTempDir('hs-cli-cfg-');
    const auth = new AuthManager({ store: new CredentialStore(cfgDir) });

    // 1. status --json
    const statusRes = await execJsonCli(['status', '--cwd', root], auth);
    assert.equal(statusRes.exitCode, 0);
    assert.equal(statusRes.json.ok, true);
    if (statusRes.json.ok) {
      const d = statusRes.json.data as Record<string, unknown>;
      assert.equal(d.projectTitle, 'Sandbox Battle');
      assert.equal(d.projectId, 383);
      assert.equal(d.language, 'Java');
      assert.equal(d.latestActiveStage, 2);
      assert.equal(d.storageCommit, initialCommit);
      const cur = d.currentStage as Record<string, unknown>;
      assert.equal(cur.index, 2);
      assert.equal(cur.total, 2);
      assert.equal(cur.id, 2282);
      assert.equal(cur.stepId, 35305);
      const files = d.files as Array<{ path: string; exists: boolean; learnerCreated: boolean }>;
      assert.equal(files.find((f) => f.path === 'src/game/Board.java')?.exists, false);
    }

    // 2. stages --json
    const stagesRes = await execJsonCli(['stages', '--cwd', root], auth);
    assert.equal(stagesRes.exitCode, 0);
    assert.equal(stagesRes.json.ok, true);
    if (stagesRes.json.ok) {
      const d = stagesRes.json.data as { currentStageIndex: number; stages: Array<{ index: number; completed: boolean }> };
      assert.equal(d.currentStageIndex, 2);
      assert.equal(d.stages.length, 2);
      assert.equal(d.stages[0].completed, true);
    }

    // 3. desc --json
    const descRes = await execJsonCli(['desc', '--cwd', root], auth);
    assert.equal(descRes.exitCode, 0);
    assert.equal(descRes.json.ok, true);
    if (descRes.json.ok) {
      const d = descRes.json.data as { stageIndex: number; markdown: string; topics: Array<{ id: number; url: string }> };
      assert.equal(d.stageIndex, 2);
      assert.ok(d.markdown.includes('## Stage 2'));
      assert.ok(d.markdown.includes('**5**'));
      assert.equal(d.topics[0].id, 3505);
      assert.equal(d.topics[0].url, 'https://hyperskill.org/learn/step/3505');
    }

    // 4. history --json
    const histRes = await execJsonCli(['history', '--limit', '1', '--cwd', root], auth);
    assert.equal(histRes.exitCode, 0);
    assert.equal(histRes.json.ok, true);
    if (histRes.json.ok) {
      const d = histRes.json.data as { ref: string; nextCursor: string | null; commits: Array<{ hash: string; shortHash: string; timestamp: number }> };
      assert.equal(d.ref, 'stage_2282');
      assert.equal(d.commits.length, 1);
      assert.equal(d.commits[0].hash, initialCommit);
      assert.equal(d.commits[0].shortHash, initialCommit.slice(0, 7));
      assert.equal(typeof d.commits[0].timestamp, 'number');
      assert.ok(d.nextCursor);

      // Page 2 via --cursor
      const page2 = await execJsonCli(['history', '--limit', '5', '--cursor', d.nextCursor!, '--cwd', root], auth);
      assert.equal(page2.json.ok, true);
      if (page2.json.ok) {
        const d2 = page2.json.data as { commits: Array<{ message: string }> };
        assert.equal(d2.commits.length, 1);
        assert.equal(d2.commits[0].message, 'Initial stage 1');
      }
    }

    // 5. diff <shortHash> --json (Bug B fix via CLI!)
    const diffRes = await execJsonCli(['diff', initialCommit.slice(0, 7), '--cwd', root], auth);
    assert.equal(diffRes.exitCode, 0);
    assert.equal(diffRes.json.ok, true);
    if (diffRes.json.ok) {
      const d = diffRes.json.data as {
        commitHash: string;
        summary: { deleted: number; added: number; modified: number; unchanged: number };
        files: Array<{ path: string; status: string; unifiedDiff: string }>;
      };
      assert.equal(d.commitHash, initialCommit);
      assert.equal(d.summary.deleted, 1);
      const boardDiff = d.files.find((f) => f.path === 'src/game/Board.java');
      assert.equal(boardDiff?.status, 'DELETED');
      assert.ok(boardDiff?.unifiedDiff.includes('--- a/src/game/Board.java'));
    }

    // 6. restore <shortHash> --file src/game/Board.java --json
    const restoreRes = await execJsonCli(
      ['restore', initialCommit.slice(0, 7), '--file', 'src/game/Board.java', '--cwd', root],
      auth,
    );
    assert.equal(restoreRes.exitCode, 0);
    assert.equal(restoreRes.json.ok, true);
    if (restoreRes.json.ok) {
      const d = restoreRes.json.data as { restoredFiles: string[]; newCommitHash: string };
      assert.deepEqual(d.restoredFiles, ['src/game/Board.java']);
      assert.ok(d.newCommitHash.length === 64);
      assert.equal(fsSync.existsSync(path.join(root, 'Sandbox Battle', 'task', 'src', 'game', 'Board.java')), true);
    }

    // 7. prev / next --json aliases
    const prevRes = await execJsonCli(['prev', '--cwd', root], auth);
    assert.equal(prevRes.exitCode, 0);
    assert.equal(prevRes.json.ok, true);
    if (prevRes.json.ok) {
      const d = prevRes.json.data as { fromStage: number; toStage: number };
      assert.equal(d.fromStage, 2);
      assert.equal(d.toStage, 1);
    }

    const nextRes = await execJsonCli(['next', '--strategy', 'keep', '--cwd', root], auth);
    assert.equal(nextRes.exitCode, 0);
    assert.equal(nextRes.json.ok, true);
    if (nextRes.json.ok) {
      const d = nextRes.json.data as { fromStage: number; toStage: number };
      assert.equal(d.fromStage, 1);
      assert.equal(d.toStage, 2);
    }

    // 8. login --manual --json, whoami --json, logout --json
    const manualRes = await execJsonCli(['login', '--manual'], auth);
    assert.equal(manualRes.exitCode, 0);
    assert.equal(manualRes.json.ok, true);
    if (manualRes.json.ok) {
      const d = manualRes.json.data as { status: string; authUrl: string; state: string; redirectUri: string };
      assert.equal(d.status, 'pending');
      assert.ok(d.authUrl.startsWith('https://hyperskill.org/oauth2/authorize/'));
      assert.equal(d.redirectUri, 'http://127.0.0.1:63342/api/hyperskill/oauth');
    }

    const whoamiRes = await execJsonCli(['whoami'], auth);
    assert.equal(whoamiRes.json.ok, true);
    if (whoamiRes.json.ok) {
      assert.equal((whoamiRes.json.data as { authenticated: boolean }).authenticated, false);
    }

    const logoutRes = await execJsonCli(['logout'], auth);
    assert.equal(logoutRes.json.ok, true);
    if (logoutRes.json.ok) {
      assert.equal((logoutRes.json.data as { loggedOut: boolean }).loggedOut, true);
    }

    // 9. doctor --json
    const doctorRes = await execJsonCli(['doctor', '--cwd', root], auth);
    assert.equal(doctorRes.exitCode, 0);
    assert.equal(doctorRes.json.ok, true);
    if (doctorRes.json.ok) {
      const d = doctorRes.json.data as { node: string; platform: string; isTermux: boolean; project: { found: boolean } };
      assert.equal(d.node, process.version);
      assert.equal(d.platform, process.platform);
      assert.equal(typeof d.isTermux, 'boolean');
      assert.equal(d.project.found, true);
    }

    // 10. Error envelope contract on missing project
    const emptyDir = await makeTempDir('hs-empty-');
    const errRes = await execJsonCli(['status', '--cwd', emptyDir], auth);
    assert.equal(errRes.exitCode, 1);
    assert.equal(errRes.json.ok, false);
    if (!errRes.json.ok) {
      assert.equal(errRes.json.error.code, 'PROJECT_NOT_FOUND');
    }
  });

  it('spawns compiled CLI binary (dist/bin.js) directly end-to-end', async () => {
    const { root } = await createSandboxCliProject();
    const binPath = path.resolve(__dirname, '..', '..', 'dist', 'bin.js');
    const { stdout } = await execFileAsync(process.execPath, [binPath, 'status', '--cwd', root, '--json'], {
      env: { ...process.env, HYPERSKILL_CONFIG_DIR: await makeTempDir('hs-bin-cfg-') },
    });
    const parsed = JSON.parse(stdout.trim()) as CliEnvelope;
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal((parsed.data as { projectTitle: string }).projectTitle, 'Sandbox Battle');
    }
  });

  it('runs status, stages, desc, history, diff, doctor against a read-only sandbox copy of a real Hyperskill project', async (t) => {
    const LIVE_PROJECT = process.env.HYPERSKILL_FIXTURE_PROJECT ?? '';
    if (!LIVE_PROJECT || !fsSync.existsSync(path.join(LIVE_PROJECT, 'course-info.yaml'))) {
      t.skip('Set HYPERSKILL_FIXTURE_PROJECT to run optional live project CLI sandbox test');
      return;
    }

    // Copy only YAML, task.html, task/src, task/test, and .idea/frameworkLessonHistory/storage_v3 into temp sandbox
    const sandbox = await makeTempDir('hs-real-cli-sandbox-');
    const courseRaw = await fs.readFile(path.join(LIVE_PROJECT, 'course-info.yaml'), 'utf8');
    await fs.writeFile(path.join(sandbox, 'course-info.yaml'), courseRaw, 'utf8');
    if (fsSync.existsSync(path.join(LIVE_PROJECT, 'course-remote-info.yaml'))) {
      await fs.copyFile(path.join(LIVE_PROJECT, 'course-remote-info.yaml'), path.join(sandbox, 'course-remote-info.yaml'));
    }
    const storageSrc = path.join(LIVE_PROJECT, '.idea', 'frameworkLessonHistory', 'storage_v3');
    if (fsSync.existsSync(storageSrc)) {
      await fs.cp(storageSrc, path.join(sandbox, '.idea', 'frameworkLessonHistory', 'storage_v3'), {
        recursive: true,
      });
    }

    const contentMatch = courseRaw.match(/content:\s*\n\s*-\s*(.+)/);
    const lessonName = contentMatch ? contentMatch[1].trim().replace(/^["']|["']$/g, '') : '';
    assert.ok(lessonName, 'Fixture course-info.yaml must declare a lesson in content');

    const lessonSrc = path.join(LIVE_PROJECT, lessonName);
    const lessonDst = path.join(sandbox, lessonName);
    await fs.mkdir(lessonDst, { recursive: true });
    await fs.copyFile(path.join(lessonSrc, 'lesson-info.yaml'), path.join(lessonDst, 'lesson-info.yaml'));
    const lessonEntries = await fs.readdir(lessonSrc, { withFileTypes: true });
    for (const entry of lessonEntries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'task') {
        await fs.mkdir(path.join(lessonDst, 'task'), { recursive: true });
        for (const sub of ['src', 'test']) {
          const subSrc = path.join(lessonSrc, 'task', sub);
          if (fsSync.existsSync(subSrc)) {
            await fs.cp(subSrc, path.join(lessonDst, 'task', sub), { recursive: true });
          }
        }
      } else {
        await fs.cp(path.join(lessonSrc, entry.name), path.join(lessonDst, entry.name), { recursive: true });
      }
    }

    const cfgDir = await makeTempDir('hs-real-cli-cfg-');
    const auth = new AuthManager({ store: new CredentialStore(cfgDir) });

    const st = await execJsonCli(['status', '--cwd', sandbox], auth);
    assert.equal(st.exitCode, 0);
    assert.equal(st.json.ok, true);
    if (st.json.ok) {
      const d = st.json.data as { projectTitle: string; currentStage: { total: number } };
      assert.ok(d.projectTitle.length > 0);
      assert.ok(d.currentStage.total >= 1);
    }

    const hist = await execJsonCli(['history', '--stage', 'all', '--limit', '100', '--cwd', sandbox], auth);
    assert.equal(hist.exitCode, 0);
    assert.equal(hist.json.ok, true);
    let sampleHash = '';
    if (hist.json.ok) {
      const d = hist.json.data as { commits: Array<{ hash: string; shortHash: string }> };
      assert.ok(d.commits.length >= 1);
      sampleHash = d.commits[0].shortHash;
    }

    const desc = await execJsonCli(['desc', '--stage', '1', '--cwd', sandbox], auth);
    assert.equal(desc.exitCode, 0);
    assert.equal(desc.json.ok, true);

    if (sampleHash) {
      const diff = await execJsonCli(['diff', sampleHash, '--cwd', sandbox], auth);
      assert.equal(diff.exitCode, 0);
      assert.equal(diff.json.ok, true);
    }

    const doc = await execJsonCli(['doctor', '--cwd', sandbox], auth);
    assert.equal(doc.exitCode, 0);
    assert.equal(doc.json.ok, true);
  });

  it('validates open, switch latest, latest, pull-submission (pull), and sync --pull-submissions --latest CLI JSON contracts', async () => {
    const stages = [
      { id: 2281, step: 35304, title: 'Stage 1' },
      { id: 2282, step: 35305, title: 'Stage 2' },
      { id: 2283, step: 35306, title: 'Stage 3' },
      { id: 2284, step: 35307, title: 'Stage 4' },
      { id: 2285, step: 35308, title: 'Stage 5' },
      { id: 2286, step: 35309, title: 'Stage 6' },
    ];
    let completedFlags = [true, true, true, true, true, false];
    const submissions: StepikBasedSubmission[] = [
      {
        id: 5001,
        attempt: 501,
        step: 35308,
        status: 'correct',
        time: '2026-12-14T10:00:00Z',
        reply: {
          score: '1',
          solution: [
            { name: 'src/game/Main.java', text: 'package game;\nclass Main { /* s5 */ }\n', is_visible: true },
            { name: 'src/game/Board.java', text: 'package game;\nclass Board { /* s5 */ }\n', is_visible: true },
          ],
        },
      },
      {
        id: 6001,
        attempt: 601,
        step: 35309,
        status: 'correct',
        time: '2026-12-15T01:00:00Z',
        reply: {
          score: '1',
          solution: [
            { name: 'src/game/Main.java', text: 'package game;\nclass Main { /* s6-correct */ }\n', is_visible: true },
            { name: 'src/game/Board.java', text: 'package game;\nclass Board { /* s6-correct */ }\n', is_visible: true },
          ],
        },
      },
      {
        id: 6002,
        attempt: 602,
        step: 35309,
        status: 'rejected',
        time: '2026-12-15T02:00:00Z',
        reply: {
          score: '0',
          solution: [
            { name: 'src/game/Main.java', text: 'package game;\nclass Main { /* s6-wip */ }\n', is_visible: true },
            { name: 'src/game/Board.java', text: 'package game;\nclass Board { /* s6-wip */ }\n', is_visible: true },
            { name: 'src/game/Player.java', text: 'package game;\nclass Player { /* s6-wip */ }\n', is_visible: true },
            { name: 'test/Tests.java', text: '// should never overwrite\n', is_visible: false },
          ],
        },
      },
    ];

    const cfgDir = await makeTempDir('hs-cli-remote-cfg-');
    const store = new CredentialStore(cfgDir);
    await store.saveCredentials({
      accessToken: 'cli-mock-tok',
      refreshToken: 'cli-mock-ref',
      expiresAt: Math.floor(Date.now() / 1000) + 7200,
      user: { id: 777, fullname: 'CLI Learner', username: 'clilearner' },
    });

    const fetchImpl: FetchLike = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/profiles/current') {
        return new Response(
          JSON.stringify({ profiles: [{ id: 777, fullname: 'CLI Learner', email: 'c@example.com', is_guest: false, project: 383 }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/projects/383') {
        return new Response(
          JSON.stringify({
            projects: [{
              id: 383,
              title: 'CLI Battle',
              description: 'CLI test project',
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
            stages: stages.map((s, idx) => ({ ...s, is_completed: completedFlags[idx] })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/steps') {
        return new Response(
          JSON.stringify({
            meta: { page: 1, has_next: false, has_previous: false },
            steps: stages.map((s, idx) => ({
              id: s.step,
              position: idx + 1,
              lesson: 1,
              progress: null,
              cost: 0,
              updated_at: '2026-12-15T00:00:00Z',
              title: s.title,
              check_profile: null,
              is_next: false,
              is_completed: completedFlags[idx],
              is_recommended: false,
              is_remote_tested: false,
              framework: null,
              topic: null,
              topic_theory: null,
              block: {
                name: 'pycharm',
                text: `<p>${s.title}</p>`,
                video: null,
                feedback_correct: null,
                feedback_wrong: null,
                options: {
                  task_type: 'edu',
                  files: [
                    { name: 'src/game/Main.java', is_visible: true, text: `// starter ${s.id}\n` },
                    { name: 'test/Tests.java', is_visible: true, text: `// canonical tests ${s.id}\n` },
                  ],
                },
              },
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname.endsWith('/additional_files.json')) {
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
        const stepSet = new Set(
          (url.searchParams.get('step') ?? '')
            .split(',')
            .map((v) => Number.parseInt(v, 10))
            .filter((n) => !Number.isNaN(n)),
        );
        return new Response(
          JSON.stringify({
            meta: { page: 1, has_next: false, has_previous: false },
            submissions: submissions.filter((s) => typeof s.step === 'number' && stepSet.has(s.step)),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      const m = url.pathname.match(/^\/api\/submissions\/(\d+)$/);
      if (m) {
        const sub = submissions.find((s) => s.id === Number.parseInt(m[1], 10));
        if (!sub) return new Response('Not found', { status: 404 });
        return new Response(JSON.stringify({ submissions: [sub] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const auth = new AuthManager({ store, fetchImpl });
    const api = new HyperskillApiClient({ auth, fetchImpl });

    // 1. `open` auto-selects Stage 6 and loads latest submission #6002
    const openDir = await makeTempDir('hs-cli-open-auto-');
    const openRes = await execJsonCli(['open', '383', '--dir', openDir], auth, api);
    assert.equal(openRes.exitCode, 0);
    assert.equal(openRes.json.ok, true);
    if (openRes.json.ok) {
      const d = openRes.json.data as {
        projectId: number;
        currentStage: number;
        totalStages: number;
        loadedSubmissionId: number | null;
        restoredFiles: string[];
      };
      assert.equal(d.projectId, 383);
      assert.equal(d.currentStage, 6);
      assert.equal(d.totalStages, 6);
      assert.equal(d.loadedSubmissionId, 6002);
      assert.deepEqual(d.restoredFiles, ['src/game/Board.java', 'src/game/Main.java', 'src/game/Player.java']);
    }

    // 2. `open --no-submissions --stage 1` starts on Stage 1 with blank template
    const openNoSubDir = await makeTempDir('hs-cli-open-nosub-');
    const openNoSubRes = await execJsonCli(
      ['open', '383', '--dir', openNoSubDir, '--stage', '1', '--no-submissions'],
      auth,
      api,
    );
    assert.equal(openNoSubRes.exitCode, 0);
    assert.equal(openNoSubRes.json.ok, true);
    if (openNoSubRes.json.ok) {
      const d = openNoSubRes.json.data as {
        currentStage: number;
        loadedSubmissionId: number | null;
        restoredFiles: string[];
      };
      assert.equal(d.currentStage, 1);
      assert.equal(d.loadedSubmissionId, null);
      assert.deepEqual(d.restoredFiles, []);
    }

    // 3. `status` reports currentStage=1 and latestActiveStage=6
    const stRes = await execJsonCli(['status', '--cwd', openNoSubDir], auth, api);
    assert.equal(stRes.exitCode, 0);
    assert.equal(stRes.json.ok, true);
    if (stRes.json.ok) {
      const d = stRes.json.data as { currentStage: { index: number }; latestActiveStage: number };
      assert.equal(d.currentStage.index, 1);
      assert.equal(d.latestActiveStage, 6);
    }

    // 4. `switch latest` jumps cleanly from Stage 1 -> Stage 6 in ONE call!
    const swLatestRes = await execJsonCli(['switch', 'latest', '--cwd', openNoSubDir], auth, api);
    assert.equal(swLatestRes.exitCode, 0);
    assert.equal(swLatestRes.json.ok, true);
    if (swLatestRes.json.ok) {
      const d = swLatestRes.json.data as { fromStage: number; toStage: number };
      assert.equal(d.fromStage, 1);
      assert.equal(d.toStage, 6);
    }

    // Switch back to Stage 1 and verify `latest` command alias jumps 1 -> 6 too
    await execJsonCli(['switch', '1', '--cwd', openNoSubDir], auth, api);
    const latestAliasRes = await execJsonCli(['latest', '--cwd', openNoSubDir], auth, api);
    assert.equal(latestAliasRes.exitCode, 0);
    assert.equal(latestAliasRes.json.ok, true);
    if (latestAliasRes.json.ok) {
      const d = latestAliasRes.json.data as { fromStage: number; toStage: number };
      assert.equal(d.fromStage, 1);
      assert.equal(d.toStage, 6);
    }

    // 5. `pull-submission` and `pull` alias JSON contract
    const pullRes = await execJsonCli(['pull-submission', '--cwd', openNoSubDir], auth, api);
    assert.equal(pullRes.exitCode, 0);
    assert.equal(pullRes.json.ok, true);
    if (pullRes.json.ok) {
      const d = pullRes.json.data as {
        submissionId: number;
        stageIndex: number;
        fromStageIndex: number;
        status: string;
        time: string;
        filesWritten: string[];
        backupCommitHash: string | null;
        newCommitHash: string;
      };
      assert.equal(d.submissionId, 6002);
      assert.equal(d.stageIndex, 6);
      assert.equal(d.fromStageIndex, 6);
      assert.equal(d.status, 'rejected');
      assert.equal(d.time, '2026-12-15T02:00:00Z');
      assert.deepEqual(d.filesWritten, ['src/game/Board.java', 'src/game/Main.java', 'src/game/Player.java']);
      assert.ok(d.backupCommitHash && d.backupCommitHash.length === 64);
      assert.equal(d.newCommitHash.length, 64);
    }

    // `pull --solved-only` selects #6001
    const pullSolvedRes = await execJsonCli(['pull', '--solved-only', '--cwd', openNoSubDir], auth, api);
    assert.equal(pullSolvedRes.exitCode, 0);
    assert.equal(pullSolvedRes.json.ok, true);
    if (pullSolvedRes.json.ok) {
      const d = pullSolvedRes.json.data as { submissionId: number; status: string };
      assert.equal(d.submissionId, 6001);
      assert.equal(d.status, 'correct');
    }

    // 6. `sync --pull-submissions --latest` from Stage 1 jumps to Stage 6 and pulls submission #6002
    completedFlags = [false, false, false, false, false, false];
    const syncDir = await makeTempDir('hs-cli-sync-');
    await execJsonCli(['open', '383', '--dir', syncDir, '--no-submissions'], auth, api);
    completedFlags = [true, true, true, true, true, false];

    const syncRes = await execJsonCli(
      ['sync', '--pull-submissions', '--latest', '--cwd', syncDir],
      auth,
      api,
    );
    assert.equal(syncRes.exitCode, 0);
    assert.equal(syncRes.json.ok, true);
    if (syncRes.json.ok) {
      const d = syncRes.json.data as {
        updatedStages: number[];
        latestActiveStage: number;
        switchedToStage: number | null;
        pulledSubmissionId: number | null;
        filesWritten: string[];
        message: string;
      };
      // Stages 1..5 completed via API flag; Stage 6 also marked completed via submission #6001 (status='correct')
      assert.deepEqual(d.updatedStages, [1, 2, 3, 4, 5, 6]);
      assert.equal(d.latestActiveStage, 6);
      assert.equal(d.switchedToStage, 6);
      assert.equal(d.pulledSubmissionId, 6002);
      assert.deepEqual(d.filesWritten, ['src/game/Board.java', 'src/game/Main.java', 'src/game/Player.java']);
      assert.ok(d.message.includes('Synced'));
    }
  });

  it('check defaults to local-only, honors --submit and --no-submit, and reports server rejection & runner Error cleanly', async () => {
    const { root } = await createSandboxCliProject();
    const taskDir = path.join(root, 'Sandbox Battle', 'task');
    const xmlDir = path.join(taskDir, 'build', 'test-results', 'test');
    const cfgDir = await makeTempDir('hs-cli-check-cfg-');
    const store = new CredentialStore(cfgDir);
    await store.saveCredentials({
      accessToken: 'cli-check-tok',
      refreshToken: 'cli-check-ref',
      expiresAt: Math.floor(Date.now() / 1000) + 7200,
      user: { id: 777, fullname: 'CLI Learner', username: 'clilearner' },
    });

    let submissionPosts = 0;
    const fetchImpl: FetchLike = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/attempts') {
        return new Response(
          JSON.stringify({ attempts: [{ id: 9101, step: 35305, user: 777, status: 'active' }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/submissions') {
        submissionPosts++;
        return new Response(
          JSON.stringify({
            submissions: [
              {
                id: 77001,
                attempt: 9101,
                status: 'rejected',
                hint: "Can't post a submission for this stage. Upgrade your subscription.",
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
    };

    const auth = new AuthManager({ store, fetchImpl });
    const api = new HyperskillApiClient({ auth, fetchImpl });

    const passExecutor: CommandExecutor = async () => {
      await fs.mkdir(xmlDir, { recursive: true });
      await fs.writeFile(
        path.join(xmlDir, 'TEST-Tests.xml'),
        '<?xml version="1.0"?><testsuite name="Tests" tests="1" failures="0"><testcase name="start" classname="Tests" time="0.1"/></testsuite>',
        'utf8',
      );
      return { exitCode: 0, stdout: 'BUILD SUCCESSFUL', stderr: '', durationMs: 50 };
    };
    const enoentExecutor: CommandExecutor = async () => ({
      exitCode: 127,
      stdout: '',
      stderr: 'spawn gradle ENOENT',
      durationMs: 4,
    });

    // 1. Default `check` is local-only even when authenticated!
    let out1 = '';
    const checkDefault = await runCli(['check', '--cwd', root, '--json'], {
      stdout: (s) => { out1 += s; },
      stderr: () => {},
      isTty: false,
      auth,
      api,
      commandExecutor: passExecutor,
    });
    assert.equal(checkDefault.exitCode, 0);
    assert.equal(submissionPosts, 0, 'Default `hyperskill check` must not submit remotely');
    const parsed1 = JSON.parse(out1.trim()) as CliEnvelope<{ passed: boolean; submitted: boolean; localPassed: boolean }>;
    assert.equal(parsed1.ok, true);
    if (parsed1.ok) {
      assert.equal(parsed1.data.passed, true);
      assert.equal(parsed1.data.submitted, false);
      assert.equal(parsed1.data.localPassed, true);
    }

    // 2. Backwards-compatible `--no-submit` remains accepted
    let out2 = '';
    const checkNoSubmit = await runCli(['check', '--no-submit', '--cwd', root, '--json'], {
      stdout: (s) => { out2 += s; },
      stderr: () => {},
      isTty: false,
      auth,
      api,
      commandExecutor: passExecutor,
    });
    assert.equal(checkNoSubmit.exitCode, 0);
    assert.equal(submissionPosts, 0);

    // 3. `check --submit` submits and cleanly surfaces rejection in human & JSON output
    let humanOut = '';
    const checkSubmitHuman = await runCli(['check', '--submit', '--cwd', root], {
      stdout: (s) => { humanOut += s; },
      stderr: () => {},
      isTty: false,
      auth,
      api,
      commandExecutor: passExecutor,
    });
    assert.equal(checkSubmitHuman.exitCode, 0);
    assert.equal(submissionPosts, 1);
    assert.ok(humanOut.includes('Hyperskill rejected submission #77001'));
    assert.ok(humanOut.includes('Upgrade your subscription.'));
    assert.ok(!humanOut.includes('Submitted to Hyperskill'));

    // 4. `submit --json` surfaces submissionRejected, submissionRejectionReason, localPassed, and details
    let submitJsonOut = '';
    const submitRes = await runCli(['submit', '--cwd', root, '--json'], {
      stdout: (s) => { submitJsonOut += s; },
      stderr: () => {},
      isTty: false,
      auth,
      api,
      commandExecutor: passExecutor,
    });
    assert.equal(submitRes.exitCode, 0);
    assert.equal(submissionPosts, 2);
    const parsedSub = JSON.parse(submitJsonOut.trim()) as CliEnvelope<{
      submissionId: number | null;
      status: string;
      submitted: boolean;
      submissionRejected: boolean;
      submissionRejectionReason: string;
      localPassed: boolean;
      details: string;
    }>;
    assert.equal(parsedSub.ok, true);
    if (parsedSub.ok) {
      assert.equal(parsedSub.data.submissionId, 77001);
      assert.equal(parsedSub.data.status, 'Unchecked');
      assert.equal(parsedSub.data.submitted, false);
      assert.equal(parsedSub.data.submissionRejected, true);
      assert.ok(parsedSub.data.submissionRejectionReason.includes('Upgrade your subscription.'));
      assert.equal(parsedSub.data.localPassed, true);
      assert.ok(parsedSub.data.details.includes('Congratulations!'));
    }

    // 5. `submit` on runner ENOENT Error does NOT POST /api/submissions
    let errJsonOut = '';
    const errSub = await runCli(['submit', '--cwd', root, '--json'], {
      stdout: (s) => { errJsonOut += s; },
      stderr: () => {},
      isTty: false,
      auth,
      api,
      commandExecutor: enoentExecutor,
    });
    assert.equal(errSub.exitCode, 0);
    assert.equal(submissionPosts, 2, 'Runner Error must never trigger remote submission');
    const parsedErr = JSON.parse(errJsonOut.trim()) as CliEnvelope<{ status: string; submitted: boolean; submissionId: number | null }>;
    assert.equal(parsedErr.ok, true);
    if (parsedErr.ok) {
      assert.equal(parsedErr.data.status, 'Error');
      assert.equal(parsedErr.data.submitted, false);
      assert.equal(parsedErr.data.submissionId, null);
    }
  });
});
