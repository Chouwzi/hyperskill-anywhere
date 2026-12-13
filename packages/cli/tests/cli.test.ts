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
  writeCourseInfoFile,
  writeCourseRemoteInfoFile,
  writeLessonInfoFile,
  writeTaskInfoFile,
  writeTaskRemoteInfoFile,
  type FileEntry,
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

async function execJsonCli(args: string[], auth?: AuthManager): Promise<{ exitCode: number; json: CliEnvelope; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outcome = await runCli([...args, '--json'], {
    stdout: (s) => { stdout += s; },
    stderr: (s) => { stderr += s; },
    isTty: false,
    auth,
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
});
