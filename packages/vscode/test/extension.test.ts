import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Module from 'node:module';
import {
  AuthManager,
  CredentialStore,
  createFileEntry,
  FileBasedStorageV3,
  getCommitHistoryPage,
  HyperskillApiClient,
  loadProject,
  writeCourseInfoFile,
  writeCourseRemoteInfoFile,
  writeLessonInfoFile,
  writeTaskInfoFile,
  writeTaskRemoteInfoFile,
  type CommandExecutor,
  type FileEntry,
  type LoadedProject,
  type StepikBasedSubmission,
} from '@hyperskill-anywhere/core';
import { applyCompilerDiagnostics, parseCompilerDiagnostics } from '../src/diagnostics';
import {
  buildSnapshotUriString,
  buildSubmissionUriString,
  parseSnapshotUri,
  parseSubmissionUri,
  SnapshotContentProvider,
} from '../src/providers/snapshotContentProvider';
import { StagesTreeProvider } from '../src/providers/stagesTreeProvider';
import {
  formatDiffSummaryLine,
  HistoryTreeProvider,
} from '../src/providers/historyTreeProvider';
import {
  extractSubmissionFiles,
  SubmissionsTreeProvider,
} from '../src/providers/submissionsTreeProvider';
import { renderTaskPanelHtml, sanitizeTaskHtml } from '../src/webview/taskPanel';
import { createMockVsCode, type MockVsCodeHarness } from './vscodeMock';

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function loadExtensionWithMock(harness: MockVsCodeHarness): {
  createHyperskillController: (
    vscodeApi?: unknown,
    deps?: { auth?: AuthManager; api?: HyperskillApiClient; commandExecutor?: CommandExecutor },
  ) => {
    register: (ctx: { subscriptions: Array<{ dispose(): void }> }) => void;
    detectAndLoadProject: () => Promise<LoadedProject | null>;
    getProject: () => LoadedProject | null;
    getConfig: () => { autoSubmitOnPass: boolean };
    dispose: () => void;
  };
  restore: () => void;
} {
  const extPath = require.resolve('../src/extension');
  const modInternals = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = modInternals._load;
  modInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
    if (request === 'vscode') return harness.vscode;
    return origLoad.call(this, request, parent, isMain);
  };
  delete require.cache[extPath];
  const extMod = require(extPath) as {
    createHyperskillController: (
      vscodeApi?: unknown,
      deps?: { auth?: AuthManager; api?: HyperskillApiClient; commandExecutor?: CommandExecutor },
    ) => {
      register: (ctx: { subscriptions: Array<{ dispose(): void }> }) => void;
      detectAndLoadProject: () => Promise<LoadedProject | null>;
      getProject: () => LoadedProject | null;
      getConfig: () => { autoSubmitOnPass: boolean };
      dispose: () => void;
    };
  };
  return {
    createHyperskillController: extMod.createHyperskillController,
    restore: () => {
      modInternals._load = origLoad;
      delete require.cache[extPath];
    },
  };
}

async function createTempHyperskillProject(commitCount = 65): Promise<{
  rootDir: string;
  project: LoadedProject;
  targetCommitHash: string;
  cleanup: () => Promise<void>;
}> {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-test-'));
  const lessonName = 'Sample Project';
  const lessonDir = path.join(rootDir, lessonName);
  const taskDir = path.join(lessonDir, 'task');
  const stageNames = ['Stage One', 'Stage Two', 'Stage Three'];

  await fs.mkdir(path.join(taskDir, 'src', 'app'), { recursive: true });
  await fs.mkdir(path.join(taskDir, 'test'), { recursive: true });

  await writeCourseInfoFile(rootDir, {
    type: 'hyperskill',
    title: lessonName,
    language: 'English',
    summary: 'Sample Hyperskill project for VS Code extension tests.',
    programming_language: 'Java',
    programming_language_version: '17',
    content: [lessonName],
    additional_files: [],
    mode: 'Study',
    yaml_version: 5,
  });

  await writeCourseRemoteInfoFile(rootDir, {
    hyperskill_project: {
      id: 999,
      ide_files: 'https://hyperskill.org/api/projects/999/additional-files/additional_files.json',
      is_template_based: false,
      use_ide: true,
    },
    update_date: 'Sun, 13 Dec 2026 12:00:00 UTC',
    stages: [
      { id: 1001, step: 20001, is_completed: true },
      { id: 1002, step: 20002, is_completed: false },
      { id: 1003, step: 20003, is_completed: false },
    ],
    topics: {
      '0': [{ title: 'Intro to Java', theory_id: 3500 }],
      '1': [
        { title: 'Arrays', theory_id: 3511 },
        { title: 'OOP Classes', theory_id: 3512 },
      ],
    },
  });

  await writeLessonInfoFile(lessonDir, {
    type: 'framework',
    content: stageNames,
  });

  for (let i = 0; i < stageNames.length; i++) {
    const stageDir = path.join(lessonDir, stageNames[i]);
    await fs.mkdir(stageDir, { recursive: true });
    await writeTaskInfoFile(stageDir, {
      type: 'edu',
      files: [
        { name: 'src/app/Main.java', visible: true, learner_created: false, text: 'class Main {}\n' },
        {
          name: 'test/Tests.java',
          visible: false,
          editable: false,
          propagatable: false,
          learner_created: false,
          text: `class TestsStage${i + 1} {}\n`,
        },
      ],
      status: i === 0 ? 'Solved' : i === 1 ? 'Failed' : 'Unchecked',
      ...(i === 1 ? { feedback: { message: 'Wrong answer in test #2' } } : {}),
      record: -1,
    });
    await writeTaskRemoteInfoFile(stageDir, { id: 20001 + i });
    await fs.writeFile(
      path.join(stageDir, 'task.html'),
      `<div class="step-text"><h2>${stageNames[i]}</h2><p>Solve stage ${i + 1}.</p></div>\n`,
      'utf8',
    );
  }

  // Seed storage_v3 with `commitCount` commits (> 20 to verify Bug C fix!)
  const storage = FileBasedStorageV3.forProject(rootDir);
  await storage.init();

  let prevHash: string | null = null;
  let targetCommitHash = '';
  const baseTs = Date.UTC(2026, 0, 1, 0, 0, 0);

  for (let c = 1; c <= commitCount; c++) {
    const entries = new Map<string, FileEntry>();
    entries.set('src/app/Main.java', createFileEntry(`class Main { int v = ${c}; }\n`));
    entries.set('src/app/Board.java', createFileEntry(`class Board { int rev = ${c}; }\n`));
    entries.set('src/app/Shared.java', createFileEntry('class Shared {}\n'));
    entries.set(
      'test/Tests.java',
      createFileEntry('class TestsStage2 {}\n', {
        visible: false,
        editable: false,
        propagatable: false,
      }),
    );

    const snapHash = await storage.saveSnapshotEntries(entries);
    const commitHash = await storage.saveCommitObject(
      snapHash,
      prevHash ? [prevHash] : [],
      `Auto-save #${c}`,
      baseTs + c * 60_000,
    );
    prevHash = commitHash;
    if (c === commitCount) {
      targetCommitHash = commitHash;
    }
  }

  await storage.updateRef('stage_1001', prevHash!);
  await storage.updateRef('stage_1002', prevHash!);
  await storage.setHead('stage_1002');

  // Disk workspace:
  // - Main.java is MODIFIED compared to targetCommitHash
  // - Board.java is DELETED from disk (still exists in targetCommitHash!)
  // - Shared.java is UNCHANGED
  // - Extra.java is ADDED on disk (absent in targetCommitHash!)
  await fs.writeFile(path.join(taskDir, 'src', 'app', 'Main.java'), 'class Main { int v = 999; }\n', 'utf8');
  await fs.writeFile(path.join(taskDir, 'src', 'app', 'Shared.java'), 'class Shared {}\n', 'utf8');
  await fs.writeFile(path.join(taskDir, 'src', 'app', 'Extra.java'), 'class Extra {}\n', 'utf8');
  await fs.writeFile(path.join(taskDir, 'test', 'Tests.java'), 'class TestsStage2 {}\n', 'utf8');

  const project = await loadProject(rootDir);
  return {
    rootDir,
    project,
    targetCommitHash,
    cleanup: () => fs.rm(rootDir, { recursive: true, force: true }),
  };
}

describe('Multi-language compiler diagnostics parser', () => {
  it('parses Java, Kotlin, Rust, Go, Python, TypeScript, and C++ errors cleanly', () => {
    const combined = [
      '/work/task/src/battleship/Main.java:42: error: \';\' expected',
      'C:\\proj\\task\\src\\Helper.java:10:5: warning: unchecked conversion',
      'e: file:///work/task/src/Main.kt:12:5 Unresolved reference: foo',
      'error[E0425]: cannot find value `ship` in this scope',
      ' --> src/main.rs:19:9',
      './main.go:15:2: undefined: PrintBoard',
      '  File "src/app.py", line 14, in <module>',
      '    if True',
      '           ^',
      'SyntaxError: expected \':\'',
      'src/index.ts(10,5): error TS2304: Cannot find name \'board\'.',
      'src/view.ts:22:3 - error TS2322: Type \'number\' is not assignable to type \'string\'.',
      'src/engine.cpp:20:10: fatal error: missing.hpp: No such file or directory',
    ].join('\n');

    const diags = parseCompilerDiagnostics(combined);
    assert.equal(diags.length, 9);

    assert.equal(diags[0].source, 'javac');
    assert.equal(diags[0].line, 41);
    assert.equal(diags[0].severity, 'error');

    assert.equal(diags[1].source, 'javac');
    assert.equal(diags[1].severity, 'warning');
    assert.equal(diags[1].line, 9);
    assert.equal(diags[1].column, 4);

    assert.equal(diags[2].source, 'kotlinc');
    assert.equal(diags[2].line, 11);
    assert.equal(diags[2].column, 4);

    assert.equal(diags[3].source, 'rustc');
    assert.equal(diags[3].code, 'E0425');
    assert.equal(diags[3].line, 18);
    assert.equal(diags[3].column, 8);

    assert.equal(diags[4].source, 'go');
    assert.equal(diags[4].line, 14);
    assert.equal(diags[4].column, 1);

    assert.equal(diags[5].source, 'python');
    assert.equal(diags[5].line, 13);
    assert.ok(diags[5].message.includes('SyntaxError'));

    assert.equal(diags[6].source, 'tsc');
    assert.equal(diags[6].code, 'TS2304');
    assert.equal(diags[7].source, 'tsc');
    assert.equal(diags[7].code, 'TS2322');

    assert.equal(diags[8].source, 'cc');
    assert.equal(diags[8].line, 19);
    assert.equal(diags[8].column, 9);
  });

  it('applies parsed diagnostics to a VS Code DiagnosticCollection', () => {
    const harness = createMockVsCode();
    const collection = harness.vscode.languages.createDiagnosticCollection('hyperskill');
    const parsed = applyCompilerDiagnostics(
      harness.vscode,
      collection,
      'src/Main.java:8: error: cannot find symbol\nsrc/Main.java:12: warning: deprecated API',
      { taskDirPath: '/tmp/task' },
    );

    assert.equal(parsed.length, 2);
    assert.equal(harness.diagnosticsMap.size, 1);
    const list = Array.from(harness.diagnosticsMap.values())[0];
    assert.equal(list.length, 2);
    assert.equal(list[0].severity, harness.vscode.DiagnosticSeverity.Error);
    assert.equal(list[1].severity, harness.vscode.DiagnosticSeverity.Warning);
  });
});

describe('Snapshot & Submission URI encoding and content provider', () => {
  it('round-trips snapshot and submission URIs including spaces and modes', () => {
    const snapStr = buildSnapshotUriString('0b7759c1234', 'src/my package/Main.java', 'snapshot');
    assert.ok(snapStr.startsWith('hyperskill-snapshot:/'));
    const parsed = parseSnapshotUri(snapStr);
    assert.deepEqual(parsed, {
      commitHash: '0b7759c1234',
      relPath: 'src/my package/Main.java',
      mode: 'snapshot',
    });

    const emptyStr = buildSnapshotUriString('0b7759c', 'src/Board.java', 'empty');
    assert.equal(parseSnapshotUri(emptyStr).mode, 'empty');

    const subStr = buildSubmissionUriString(4242, 'src/battleship/Main.java', 1);
    assert.deepEqual(parseSubmissionUri(subStr), {
      submissionId: 4242,
      fileName: 'src/battleship/Main.java',
      fileIndex: 1,
    });
  });

  it('serves real storage_v3 historical file content even when deleted on disk', async () => {
    const env = await createTempHyperskillProject(5);
    try {
      const harness = createMockVsCode([env.rootDir]);
      const provider = new SnapshotContentProvider(harness.vscode, () => env.project);

      const deletedUri = harness.vscode.Uri.parse(
        buildSnapshotUriString(env.targetCommitHash, 'src/app/Board.java', 'snapshot'),
      );
      const content = await provider.provideTextDocumentContent(deletedUri);
      assert.equal(content, 'class Board { int rev = 5; }\n');

      const emptyUri = harness.vscode.Uri.parse(
        buildSnapshotUriString(env.targetCommitHash, 'src/app/Board.java', 'empty'),
      );
      assert.equal(await provider.provideTextDocumentContent(emptyUri), '');
      provider.dispose();
    } finally {
      await env.cleanup();
    }
  });
});

describe('TreeView providers (Stages, History pagination + Union Diff, Submissions)', () => {
  it('renders StagesTreeProvider items with pass/fail/current icons and click switch command', async () => {
    const env = await createTempHyperskillProject(3);
    try {
      const harness = createMockVsCode([env.rootDir]);
      const provider = new StagesTreeProvider(harness.vscode, () => env.project);

      const children = provider.getChildren();
      assert.equal(children.length, 3);
      assert.equal(children[1].isCurrent, true);

      const item1 = provider.getTreeItem(children[0]);
      const item2 = provider.getTreeItem(children[1]);
      const item3 = provider.getTreeItem(children[2]);

      assert.equal(item1.label, '1. Stage One');
      assert.equal((item1.iconPath as { id: string }).id, 'pass-filled');
      assert.equal(item2.label, '2. Stage Two');
      assert.ok(String(item2.description).includes('Active'));
      assert.equal((item2.iconPath as { id: string }).id, 'error');
      assert.equal((item3.iconPath as { id: string }).id, 'circle-outline');
      assert.equal(item3.command?.command, 'hyperskill.switchStage');
      provider.dispose();
    } finally {
      await env.cleanup();
    }
  });

  it('HistoryTreeProvider paginates unbounded >20 commits (Bug C) and expands full union diff including DELETED files (Bug B)', async () => {
    const env = await createTempHyperskillProject(65);
    try {
      const harness = createMockVsCode([env.rootDir]);
      const provider = new HistoryTreeProvider(harness.vscode, () => env.project, () => 25);

      // Page 1: 25 commits + 1 "Load more commits..." item
      const page1 = await provider.getChildren();
      assert.equal(page1.length, 26);
      assert.equal(page1[25].kind, 'loadMore');
      const loadMoreTreeItem = provider.getTreeItem(page1[25]);
      assert.equal(loadMoreTreeItem.command?.command, 'hyperskill.loadMoreHistory');

      // Page 2 & Page 3: load all 65 commits with zero truncation
      await provider.loadMore();
      assert.equal(provider.getLoadedCommits().length, 50);
      await provider.loadMore();
      assert.equal(provider.getLoadedCommits().length, 65);
      assert.equal(provider.getHasMore(), false);

      // Expand HEAD commit -> verify full union diff exposes DELETED, MODIFIED, ADDED, UNCHANGED
      const headNode = page1[0];
      assert.equal(headNode.kind, 'commit');
      const commitChildren = await provider.getChildren(headNode);
      assert.equal(commitChildren[0].kind, 'diffSummary');
      if (commitChildren[0].kind === 'diffSummary') {
        assert.equal(commitChildren[0].diff.isIdentical, false);
        assert.deepEqual(commitChildren[0].diff.summary, {
          added: 1,
          deleted: 1,
          modified: 1,
          unchanged: 1,
        });
        assert.equal(
          formatDiffSummaryLine(commitChildren[0].diff),
          '+1 added, ~1 modified, -1 deleted, =1 unchanged',
        );
      }

      const fileNodes = commitChildren.slice(1);
      assert.equal(fileNodes.length, 4);
      const statuses = fileNodes.map((n) => (n.kind === 'diffFile' ? `${n.item.status}:${n.item.path}` : ''));
      assert.deepEqual(statuses, [
        'DELETED:src/app/Board.java',
        'MODIFIED:src/app/Main.java',
        'ADDED:src/app/Extra.java',
        'UNCHANGED:src/app/Shared.java',
      ]);

      // Verify TreeItem icons & contextValues
      const deletedTreeItem = provider.getTreeItem(fileNodes[0]);
      assert.equal((deletedTreeItem.iconPath as { id: string }).id, 'diff-removed');
      assert.equal(deletedTreeItem.contextValue, 'historyFileRestorable');
      assert.equal(deletedTreeItem.command?.command, 'hyperskill.diffCommitFile');

      const addedTreeItem = provider.getTreeItem(fileNodes[2]);
      assert.equal((addedTreeItem.iconPath as { id: string }).id, 'diff-added');
      assert.equal(addedTreeItem.contextValue, 'historyFileAdded');

      provider.dispose();
    } finally {
      await env.cleanup();
    }
  });

  it('SubmissionsTreeProvider prompts login when unauthenticated and lists remote submissions when signed in', async () => {
    const env = await createTempHyperskillProject(2);
    const tmpCfg = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-auth-'));
    try {
      const harness = createMockVsCode([env.rootDir]);
      const store = new CredentialStore(tmpCfg);
      const mockSubs: StepikBasedSubmission[] = [
        {
          id: 501,
          attempt: 11,
          step: 20002,
          status: 'correct',
          time: '2026-12-13T10:00:00Z',
          feedback: { message: 'Congratulations!' },
          reply: {
            solution: [{ name: 'src/app/Main.java', text: 'class Main {}', is_visible: true }],
          },
        },
        {
          id: 500,
          attempt: 10,
          step: 20002,
          status: 'wrong',
          hint: 'Wrong answer in test #1',
          reply: { code: 'print(42)', language: 'python3' },
        },
      ];

      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/api/submissions')) {
          return new Response(JSON.stringify({ meta: { page: 1, has_next: false }, submissions: mockSubs }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ profiles: [{ id: 77, fullname: 'Test Learner', is_guest: false }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const auth = new AuthManager({ store, fetchImpl });
      const api = new HyperskillApiClient({ auth, fetchImpl });
      const provider = new SubmissionsTreeProvider(harness.vscode, () => env.project, () => api);

      // Unauthenticated -> Login prompt item
      const unauthNodes = await provider.getChildren();
      assert.equal(unauthNodes.length, 1);
      assert.equal(unauthNodes[0].kind, 'action');

      // Authenticate and refresh
      await store.saveCredentials({
        accessToken: 'fake-test-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        user: { id: 77, fullname: 'Test Learner' },
      });
      provider.refresh();

      const authNodes = await provider.getChildren();
      assert.equal(authNodes.length, 2);
      assert.equal(authNodes[0].kind, 'submission');
      const subItem = provider.getTreeItem(authNodes[0]);
      assert.equal((subItem.iconPath as { id: string }).id, 'pass-filled');
      assert.equal(subItem.command?.command, 'hyperskill.viewSubmission');

      assert.deepEqual(extractSubmissionFiles(mockSubs[1]), [
        { name: 'solution.py', text: 'print(42)', isVisible: true },
      ]);
      provider.dispose();
    } finally {
      await env.cleanup();
      await fs.rm(tmpCfg, { recursive: true, force: true });
    }
  });
});

describe('Webview HTML sanitizer and Task Panel renderer', () => {
  it('strips scripts, iframes, inline event handlers, and javascript: URIs while keeping safe HTML', () => {
    const dirty = [
      '<h2>Title</h2>',
      '<script>alert("xss")</script>',
      '<iframe src="https://evil.example"></iframe>',
      '<p onclick="steal()" onmouseover="x()">Safe <code>code()</code></p>',
      '<a href="javascript:alert(1)">Bad Link</a>',
      '<a href="/learn/step/3500">Theory</a>',
      '<img src="data:text/html;base64,PHNjcmlwdD4=" onerror="boom()">',
    ].join('\n');

    const clean = sanitizeTaskHtml(dirty);
    assert.ok(!clean.includes('<script'));
    assert.ok(!clean.includes('<iframe'));
    assert.ok(!clean.includes('onclick'));
    assert.ok(!clean.includes('onerror'));
    assert.ok(!clean.includes('javascript:'));
    assert.ok(!clean.includes('data:text/html'));
    assert.ok(clean.includes('<h2>Title</h2>'));
    assert.ok(clean.includes('<code>code()</code>'));
    assert.ok(clean.includes('https://hyperskill.org/learn/step/3500'));
  });

  it('renders strict CSP, escaped titles, all 4 tabs, and union diff restore buttons', async () => {
    const env = await createTempHyperskillProject(3);
    try {
      const harness = createMockVsCode([env.rootDir]);
      const hist = new HistoryTreeProvider(harness.vscode, () => env.project, () => 25);
      const commits = await hist.ensureLoaded();
      const diff = await hist.getCommitDiff(commits[0].hash);

      env.project.courseInfo.title = 'Battleship <script>alert(1)</script>';
      const html = renderTaskPanelHtml(
        {
          project: env.project,
          stage: env.project.stages[1],
          taskHtml: '<p>Stage body</p><script>bad()</script>',
          topics: [{ title: 'Arrays & <Loops>', theory_id: 3511 }],
          submissions: [],
          isAuthenticated: false,
          historyCommits: commits,
          historyHasMore: false,
          selectedCommitDiff: diff,
        },
        { activeTab: 'history', nonce: 'TEST_NONCE_123' },
      );

      assert.ok(html.includes("script-src 'nonce-TEST_NONCE_123'"));
      assert.ok(html.includes('<script nonce="TEST_NONCE_123">'));
      assert.ok(!html.includes('<script>alert(1)</script>'));
      assert.ok(!html.includes('<script>bad()</script>'));
      assert.ok(html.includes('Battleship &lt;script&gt;alert(1)&lt;/script&gt;'));
      assert.ok(html.includes('data-tab="description"'));
      assert.ok(html.includes('data-tab="topics"'));
      assert.ok(html.includes('data-tab="submissions"'));
      assert.ok(html.includes('data-tab="history"'));
      assert.ok(html.includes('data-action="restoreFile"'));
      assert.ok(html.includes('data-action="restoreCommit"'));
      assert.ok(html.includes('src/app/Board.java'));
      hist.dispose();
    } finally {
      await env.cleanup();
    }
  });

  it('renders Latest Stage button only when off latest active stage and renders Pull buttons in Submissions tab with strict CSP', async () => {
    const env = await createTempHyperskillProject(2);
    try {
      const mockSubs: StepikBasedSubmission[] = [
        {
          id: 501,
          attempt: 11,
          step: 20001,
          status: 'correct',
          time: '2026-12-14T10:00:00Z',
          feedback: { message: 'Great <script>alert(1)</script>' },
          reply: {
            solution: [{ name: 'src/app/Main.java', text: 'class Main {}', is_visible: true }],
          },
        },
      ];

      // Viewing Stage 1 while latestActiveStage is 3 -> Latest Stage button visible
      const htmlOffLatest = renderTaskPanelHtml(
        {
          project: env.project,
          stage: env.project.stages[0],
          latestActiveStage: 3,
          taskHtml: '<p>Stage 1 body</p>',
          topics: [],
          submissions: mockSubs,
          isAuthenticated: true,
          historyCommits: [],
          historyHasMore: false,
          selectedCommitDiff: null,
        },
        { activeTab: 'submissions', nonce: 'NONCE_SUBS' },
      );

      assert.ok(htmlOffLatest.includes("default-src 'none'"));
      assert.ok(htmlOffLatest.includes("script-src 'nonce-NONCE_SUBS'"));
      assert.ok(!htmlOffLatest.includes('<script>alert(1)</script>'));
      assert.ok(!htmlOffLatest.includes('onclick='));
      assert.ok(htmlOffLatest.includes('data-action="jumpToLatestStage"'));
      assert.ok(htmlOffLatest.includes('Latest Stage (3)'));
      assert.ok(htmlOffLatest.includes('data-action="pullLatestSubmission"'));
      assert.ok(htmlOffLatest.includes('Pull Latest Submission'));
      assert.ok(htmlOffLatest.includes('data-action="pullSubmission" data-submission-id="501"'));
      assert.ok(htmlOffLatest.includes('Pull to Workspace'));

      // Viewing Stage 2 when latestActiveStage is 2 -> Latest Stage button omitted
      const htmlOnLatest = renderTaskPanelHtml(
        {
          project: env.project,
          stage: env.project.stages[1],
          latestActiveStage: 2,
          taskHtml: '<p>Stage 2 body</p>',
          topics: [],
          submissions: [],
          isAuthenticated: true,
          historyCommits: [],
          historyHasMore: false,
          selectedCommitDiff: null,
        },
        { activeTab: 'submissions', nonce: 'NONCE_LATEST' },
      );

      assert.ok(!htmlOnLatest.includes('data-action="jumpToLatestStage"'));
      assert.ok(htmlOnLatest.includes('data-action="pullLatestSubmission"'));
    } finally {
      await env.cleanup();
    }
  });
});

describe('Remote sync, jumpToLatestStage, pullSubmission, and openProject flows', () => {
  it('jumpToLatestStage switches directly to latest active stage and notifies when already there', async () => {
    const env = await createTempHyperskillProject(3);
    const tmpCfg = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-latest-auth-'));
    const harness = createMockVsCode([env.rootDir]);
    const loadedExt = loadExtensionWithMock(harness);

    try {
      // Mark Stage 2 Solved so Stage 3 is latest active, and move HEAD back to Stage 1
      await writeCourseRemoteInfoFile(env.rootDir, {
        ...env.project.courseRemoteInfo!,
        stages: [
          { id: 1001, step: 20001, is_completed: true },
          { id: 1002, step: 20002, is_completed: true },
          { id: 1003, step: 20003, is_completed: false },
        ],
      });
      await writeTaskInfoFile(env.project.stages[1].dirPath, {
        ...env.project.stages[1].taskInfo,
        status: 'Solved',
      });
      await env.project.storage.setHead('stage_1001');

      const store = new CredentialStore(tmpCfg);
      const auth = new AuthManager({ store });
      const api = new HyperskillApiClient({ auth });
      const controller = loadedExt.createHyperskillController(harness.vscode, { auth, api });
      const context = { subscriptions: [] as Array<{ dispose(): void }> };
      controller.register(context);

      const loaded = await controller.detectAndLoadProject();
      assert.ok(loaded);
      assert.equal(loaded.currentStageIndex, 1);

      // StagesTreeProvider marks Stage 3 as Latest Active while Stage 1 is Active
      const stagesProvider = new StagesTreeProvider(harness.vscode, () => controller.getProject());
      const nodes = stagesProvider.getChildren();
      assert.equal(nodes[0].isCurrent, true);
      assert.equal(nodes[2].isLatestActive, true);
      const stage3Item = stagesProvider.getTreeItem(nodes[2]);
      assert.ok(String(stage3Item.description).includes('Latest Active'));
      stagesProvider.dispose();

      // Jump to latest active stage -> Stage 3
      await harness.vscode.commands.executeCommand('hyperskill.jumpToLatestStage');
      assert.equal(controller.getProject()?.currentStageIndex, 3);
      assert.ok(harness.statusBarText().includes('Stage 3/3'));

      // Invoking again while on Stage 3 notifies user
      const prevInfoLen = harness.infoMessages.length;
      await harness.vscode.commands.executeCommand('hyperskill.jumpToLatestStage');
      assert.ok(harness.infoMessages.length > prevInfoLen);
      assert.ok(harness.infoMessages[harness.infoMessages.length - 1].includes('Already on the latest active stage'));

      controller.dispose();
    } finally {
      loadedExt.restore();
      await env.cleanup();
      await fs.rm(tmpCfg, { recursive: true, force: true });
    }
  });

  it('pullSubmission confirms, backs up workspace in storage_v3, writes visible files, refreshes views/panel, and reports backup commit', async () => {
    const env = await createTempHyperskillProject(3);
    const tmpCfg = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-pull-auth-'));
    const harness = createMockVsCode([env.rootDir]);
    const loadedExt = loadExtensionWithMock(harness);

    try {
      const store = new CredentialStore(tmpCfg);
      await store.saveCredentials({
        accessToken: 'fake-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        user: { id: 77, fullname: 'Test Learner' },
      });

      const sub501: StepikBasedSubmission = {
        id: 501,
        attempt: 12,
        step: 20002,
        status: 'correct',
        time: '2026-12-14T11:30:00Z',
        feedback: { message: 'Passed!' },
        reply: {
          solution: [
            { name: 'src/app/Main.java', text: 'class Main { String src = "server-501"; }\n', is_visible: true },
            { name: 'src/app/ServerHelper.java', text: 'class ServerHelper {}\n', is_visible: true },
            { name: 'test/Tests.java', text: 'class MaliciousTestOverride {}\n', is_visible: false },
          ],
        },
      };

      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/api/submissions/501')) {
          return new Response(JSON.stringify({ submissions: [sub501] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/submissions')) {
          return new Response(
            JSON.stringify({ meta: { page: 1, has_next: false }, submissions: [sub501] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ profiles: [{ id: 77, fullname: 'Test Learner', is_guest: false }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const auth = new AuthManager({ store, fetchImpl });
      const api = new HyperskillApiClient({ auth, fetchImpl });
      const controller = loadedExt.createHyperskillController(harness.vscode, { auth, api });
      controller.register({ subscriptions: [] });
      await controller.detectAndLoadProject();

      // Open Task Panel to ensure pull refreshes webview as well
      await harness.vscode.commands.executeCommand('hyperskill.openTaskPanel');
      assert.equal(harness.webviewPanels.length, 1);
      assert.ok(harness.webviewPanels[0].webview.html.includes('Pull Latest Submission'));
      assert.ok(harness.webviewPanels[0].webview.html.includes('Pull to Workspace'));

      // 1. User cancels confirmation -> nothing written
      harness.nextWarningResponse = undefined;
      await harness.vscode.commands.executeCommand('hyperskill.pullSubmission', {
        kind: 'submission',
        submission: sub501,
        files: [],
      });
      assert.ok(
        harness.warningMessages.some((m) =>
          m.includes('Pull submission #501? Current workspace files will be backed up in History first.'),
        ),
      );
      const unchangedMain = await fs.readFile(path.join(env.project.taskDirPath, 'src/app/Main.java'), 'utf8');
      assert.ok(unchangedMain.includes('999'));

      // 2. User confirms pull of #501 -> visible files written, test untouched, backup commit recorded
      harness.nextWarningResponse = 'Pull Submission';
      await harness.vscode.commands.executeCommand('hyperskill.pullSubmission', {
        kind: 'submission',
        submission: sub501,
        files: [],
      });

      const updatedMain = await fs.readFile(path.join(env.project.taskDirPath, 'src/app/Main.java'), 'utf8');
      const helperContent = await fs.readFile(path.join(env.project.taskDirPath, 'src/app/ServerHelper.java'), 'utf8');
      const testContent = await fs.readFile(path.join(env.project.taskDirPath, 'test/Tests.java'), 'utf8');
      assert.equal(updatedMain, 'class Main { String src = "server-501"; }\n');
      assert.equal(helperContent, 'class ServerHelper {}\n');
      assert.equal(testContent, 'class TestsStage2 {}\n');

      const reloaded = controller.getProject()!;
      const page = await getCommitHistoryPage(reloaded.storage, { refFilter: 'stage_1002', pageSize: 10 });
      assert.ok(page.items.some((c) => c.message.includes('Load submission from server') && c.message.includes('#501')));
      const backupCommit = page.items.find((c) => c.message.includes('Auto-save before pulling submission #501'));
      assert.ok(backupCommit, 'Expected pre-pull backup commit in storage_v3 history');

      const pullInfo = harness.infoMessages[harness.infoMessages.length - 1];
      assert.ok(pullInfo.includes('#501'));
      assert.ok(pullInfo.includes('2 files'));
      assert.ok(pullInfo.includes(backupCommit.shortHash));

      // 3. Task Panel webview message triggers pull latest submission cleanly
      await fs.writeFile(path.join(env.project.taskDirPath, 'src/app/Main.java'), 'class Main { int local = 1; }\n', 'utf8');
      const prevInfoCount = harness.infoMessages.length;
      harness.webviewPanels[0].fireMessage({ type: 'pullSubmission' });
      await waitFor(() => harness.infoMessages.length > prevInfoCount);
      const latestMain = await fs.readFile(path.join(env.project.taskDirPath, 'src/app/Main.java'), 'utf8');
      assert.equal(latestMain, 'class Main { String src = "server-501"; }\n');
      assert.ok(harness.executedCommands.some((c) => c.command === 'hyperskill.pullSubmission'));

      controller.dispose();
    } finally {
      loadedExt.restore();
      await env.cleanup();
      await fs.rm(tmpCfg, { recursive: true, force: true });
    }
  });

  it('Task Panel webview Latest Stage button triggers hyperskill.jumpToLatestStage', async () => {
    const env = await createTempHyperskillProject(2);
    const tmpCfg = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-webview-auth-'));
    const harness = createMockVsCode([env.rootDir]);
    const loadedExt = loadExtensionWithMock(harness);

    try {
      await env.project.storage.setHead('stage_1001');
      const store = new CredentialStore(tmpCfg);
      const auth = new AuthManager({ store });
      const api = new HyperskillApiClient({ auth });
      const controller = loadedExt.createHyperskillController(harness.vscode, { auth, api });
      controller.register({ subscriptions: [] });
      await controller.detectAndLoadProject();
      assert.equal(controller.getProject()?.currentStageIndex, 1);

      await harness.vscode.commands.executeCommand('hyperskill.openTaskPanel');
      const panel = harness.webviewPanels[0];
      assert.ok(panel.webview.html.includes('data-action="jumpToLatestStage"'));
      assert.ok(panel.webview.html.includes('Latest Stage (2)'));

      panel.fireMessage({ type: 'jumpToLatestStage' });
      await waitFor(
        () =>
          controller.getProject()?.currentStageIndex === 2 &&
          panel.title.includes('Stage 2/3'),
      );

      assert.ok(harness.executedCommands.some((c) => c.command === 'hyperskill.jumpToLatestStage'));
      assert.ok(!panel.webview.html.includes('data-action="jumpToLatestStage"'));

      controller.dispose();
    } finally {
      loadedExt.restore();
      await env.cleanup();
      await fs.rm(tmpCfg, { recursive: true, force: true });
    }
  });

  it('openProject reports opened latest active stage and restored server submission files', async () => {
    const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-open-parent-'));
    const tmpCfg = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-open-auth-'));
    const harness = createMockVsCode([]);
    const loadedExt = loadExtensionWithMock(harness);

    try {
      const store = new CredentialStore(tmpCfg);
      await store.saveCredentials({
        accessToken: 'fake-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        user: { id: 88, fullname: 'Learner Open' },
      });

      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/api/projects/999/additional-files/')) {
          return new Response(JSON.stringify({ additional_files: [], solutions_hidden: false }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/api/projects/999')) {
          return new Response(
            JSON.stringify({
              projects: [
                {
                  id: 999,
                  title: 'Demo Sync Project',
                  description: 'Demo description',
                  language: 'python',
                  environment: 'unittest',
                  is_template_based: false,
                  use_ide: true,
                  ide_files: 'https://hyperskill.org/api/projects/999/additional-files/additional_files.json',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/stages')) {
          return new Response(
            JSON.stringify({
              meta: { page: 1, has_next: false },
              stages: [
                { id: 3001, title: 'Stage 1', step: 40001, project: 999, is_completed: true },
                { id: 3002, title: 'Stage 2', step: 40002, project: 999, is_completed: false },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/steps')) {
          return new Response(
            JSON.stringify({
              steps: [
                {
                  id: 40001,
                  title: 'Stage 1',
                  block: {
                    name: 'pycharm',
                    text: '<p>Stage 1</p>',
                    options: {
                      files: [
                        { name: 'app.py', text: 'print("template1")\n', is_visible: true },
                        { name: 'tests.py', text: '# test1\n', is_visible: false },
                      ],
                    },
                  },
                },
                {
                  id: 40002,
                  title: 'Stage 2',
                  block: {
                    name: 'pycharm',
                    text: '<p>Stage 2</p>',
                    options: {
                      files: [
                        { name: 'app.py', text: 'print("template2")\n', is_visible: true },
                        { name: 'tests.py', text: '# test2\n', is_visible: false },
                      ],
                    },
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/profiles/current')) {
          return new Response(
            JSON.stringify({ profiles: [{ id: 88, fullname: 'Learner Open', is_guest: false }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/submissions')) {
          return new Response(
            JSON.stringify({
              meta: { page: 1, has_next: false },
              submissions: [
                {
                  id: 777,
                  attempt: 1,
                  step: 40002,
                  status: 'wrong',
                  time: '2026-12-14T12:00:00Z',
                  reply: {
                    solution: [{ name: 'app.py', text: 'print("restored-from-777")\n', is_visible: true }],
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ meta: { page: 1, has_next: false }, topics: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      };

      const auth = new AuthManager({ store, fetchImpl });
      const api = new HyperskillApiClient({ auth, fetchImpl });
      const controller = loadedExt.createHyperskillController(harness.vscode, { auth, api });
      controller.register({ subscriptions: [] });

      harness.nextInputBoxValue = '999';
      harness.nextOpenDialogPaths = [parentDir];
      harness.nextInfoResponse = undefined;

      await harness.vscode.commands.executeCommand('hyperskill.openProject');

      const openMsg = harness.infoMessages.find((m) => m.includes('Demo Sync Project'));
      assert.ok(openMsg, 'Expected openProject notification message');
      assert.ok(openMsg.includes('Stage 2/2'), `Expected Stage 2/2 in: ${openMsg}`);
      assert.ok(openMsg.includes('submission #777'), `Expected submission #777 in: ${openMsg}`);
      assert.ok(openMsg.includes('1 file'), `Expected 1 file in: ${openMsg}`);

      const restoredAppPy = await fs.readFile(
        path.join(parentDir, 'Demo Sync Project', 'Demo Sync Project', 'task', 'app.py'),
        'utf8',
      );
      assert.equal(restoredAppPy, 'print("restored-from-777")\n');

      controller.dispose();
    } finally {
      loadedExt.restore();
      await fs.rm(parentDir, { recursive: true, force: true });
      await fs.rm(tmpCfg, { recursive: true, force: true });
    }
  });

  it('sync offers Jump to Stage N and Pull Latest Submission buttons and switches when clicked', async () => {
    const env = await createTempHyperskillProject(2);
    const tmpCfg = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-sync-auth-'));
    const harness = createMockVsCode([env.rootDir]);
    const loadedExt = loadExtensionWithMock(harness);

    try {
      const store = new CredentialStore(tmpCfg);
      await store.saveCredentials({
        accessToken: 'fake-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        user: { id: 77, fullname: 'Test Learner' },
      });

      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/api/stages')) {
          return new Response(
            JSON.stringify({
              meta: { page: 1, has_next: false },
              stages: [
                { id: 1001, title: 'Stage One', step: 20001, project: 999, is_completed: true },
                { id: 1002, title: 'Stage Two', step: 20002, project: 999, is_completed: true },
                { id: 1003, title: 'Stage Three', step: 20003, project: 999, is_completed: false },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/steps')) {
          return new Response(
            JSON.stringify({
              steps: [
                { id: 20001, title: 'Stage One', block: { name: 'pycharm', text: '<p>S1</p>', options: { files: [] } } },
                { id: 20002, title: 'Stage Two', block: { name: 'pycharm', text: '<p>S2</p>', options: { files: [] } } },
                { id: 20003, title: 'Stage Three', block: { name: 'pycharm', text: '<p>S3</p>', options: { files: [] } } },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/submissions')) {
          return new Response(
            JSON.stringify({ meta: { page: 1, has_next: false }, submissions: [] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ profiles: [{ id: 77, fullname: 'Test Learner', is_guest: false }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const auth = new AuthManager({ store, fetchImpl });
      const api = new HyperskillApiClient({ auth, fetchImpl });
      const controller = loadedExt.createHyperskillController(harness.vscode, { auth, api });
      controller.register({ subscriptions: [] });
      await controller.detectAndLoadProject();
      assert.equal(controller.getProject()?.currentStageIndex, 2);

      // User clicks "Jump to Stage 3" on sync notification
      harness.nextInfoResponse = 'Jump to Stage 3';
      await harness.vscode.commands.executeCommand('hyperskill.sync');

      const syncCall = harness.infoMessageCalls.find((c) => c.items.includes('Jump to Stage 3'));
      assert.ok(syncCall, 'Expected sync notification to offer Jump to Stage 3');
      assert.ok(syncCall.items.includes('Pull Latest Submission'));
      assert.equal(controller.getProject()?.currentStageIndex, 3);

      controller.dispose();
    } finally {
      loadedExt.restore();
      await env.cleanup();
      await fs.rm(tmpCfg, { recursive: true, force: true });
    }
  });

  it('cmdCheck defaults to local-only, honors autoSubmitOnPass only on pass, skips submit on Error, and logs rejection without losing local details', async () => {
    const env = await createTempHyperskillProject(2);
    const tmpCfg = await fs.mkdtemp(path.join(os.tmpdir(), 'hs-vscode-check-auth-'));
    const harness = createMockVsCode([env.rootDir]);
    const loadedExt = loadExtensionWithMock(harness);

    try {
      // Verify package.json defaults autoSubmitOnPass to false
      const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as {
        contributes: {
          configuration: { properties: { 'hyperskill.autoSubmitOnPass': { default: boolean } } };
        };
      };
      assert.equal(pkg.contributes.configuration.properties['hyperskill.autoSubmitOnPass'].default, false);

      const store = new CredentialStore(tmpCfg);
      await store.saveCredentials({
        accessToken: 'fake-token',
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
        user: { id: 77, fullname: 'Test Learner' },
      });

      let postSubCount = 0;
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes('/api/attempts')) {
          return new Response(
            JSON.stringify({ attempts: [{ id: 8001, step: 20002, user: 77, status: 'active' }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/api/submissions')) {
          postSubCount++;
          return new Response(
            JSON.stringify({
              submissions: [
                {
                  id: 77001,
                  attempt: 8001,
                  status: 'rejected',
                  hint: "Can't post a submission for this stage. Upgrade your subscription.",
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ profiles: [{ id: 77, fullname: 'Test Learner', is_guest: false }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      };

      const xmlDir = path.join(env.project.taskDirPath, 'build', 'test-results', 'test');
      let runnerMode: 'pass' | 'fail' | 'enoent' = 'pass';
      const mockExecutor: CommandExecutor = async () => {
        if (runnerMode === 'enoent') {
          return { exitCode: 127, stdout: '', stderr: 'spawn gradle ENOENT', durationMs: 5 };
        }
        await fs.mkdir(xmlDir, { recursive: true });
        if (runnerMode === 'pass') {
          await fs.writeFile(
            path.join(xmlDir, 'TEST-Tests.xml'),
            '<?xml version="1.0"?><testsuite name="Tests" tests="1" failures="0"><testcase name="start" classname="Tests" time="0.1"/></testsuite>',
            'utf8',
          );
          return { exitCode: 0, stdout: 'BUILD SUCCESSFUL', stderr: '', durationMs: 80 };
        }
        await fs.writeFile(
          path.join(xmlDir, 'TEST-Tests.xml'),
          '<?xml version="1.0"?><testsuite name="Tests" tests="1" failures="1"><testcase name="start" classname="Tests" time="0.1"><failure message="java.lang.AssertionError: Wrong answer in test #1&#10;Missing ship prompt">java.lang.AssertionError: Wrong answer in test #1\nMissing ship prompt\n    at Tests.start(Tests.java:10)</failure></testcase></testsuite>',
          'utf8',
        );
        return { exitCode: 1, stdout: '', stderr: 'Tests > start FAILED', durationMs: 90 };
      };

      const auth = new AuthManager({ store, fetchImpl });
      const api = new HyperskillApiClient({ auth, fetchImpl });
      const controller = loadedExt.createHyperskillController(harness.vscode, {
        auth,
        api,
        commandExecutor: mockExecutor,
      });
      controller.register({ subscriptions: [] });
      await controller.detectAndLoadProject();

      // 1. Default autoSubmitOnPass=false -> Check runs local-only (0 remote submissions)
      assert.equal(controller.getConfig().autoSubmitOnPass, false);
      runnerMode = 'pass';
      await harness.vscode.commands.executeCommand('hyperskill.check');
      assert.equal(postSubCount, 0, 'Default Check must run local-only without submitting');
      assert.ok(harness.infoMessages.some((m) => m.includes('PASSED')));

      // 2. autoSubmitOnPass=true + failing local check -> Check skips remote submission
      harness.configValues.autoSubmitOnPass = true;
      runnerMode = 'fail';
      await harness.vscode.commands.executeCommand('hyperskill.check');
      assert.equal(postSubCount, 0, 'autoSubmitOnPass must not submit when local tests fail');

      // 3. autoSubmitOnPass=true + passing local check + server rejection -> logs rejection, NOT "Submitted to Hyperskill"
      harness.outputLines.length = 0;
      harness.warningMessages.length = 0;
      runnerMode = 'pass';
      await harness.vscode.commands.executeCommand('hyperskill.check');
      assert.equal(postSubCount, 1);
      const outPassRej = harness.outputLines.join('\n');
      assert.ok(outPassRej.includes('Hyperskill rejected submission #77001'));
      assert.ok(outPassRej.includes('Congratulations!'));
      assert.ok(!outPassRej.includes('Submitted to Hyperskill'));
      assert.ok(harness.warningMessages.some((m) => m.includes('Local tests PASSED') && m.includes('#77001')));

      // 4. Explicit Submit on runner Error (ENOENT) -> skips POST /api/submissions cleanly
      harness.outputLines.length = 0;
      runnerMode = 'enoent';
      await harness.vscode.commands.executeCommand('hyperskill.submit');
      assert.equal(postSubCount, 1, 'Must never submit when runner fails with ENOENT Error');
      assert.ok(harness.outputLines.join('\n').includes('Gradle executable not found'));

      // 5. Explicit Submit on failing local check + server rejection -> preserves local details AND logs rejection
      harness.outputLines.length = 0;
      runnerMode = 'fail';
      await harness.vscode.commands.executeCommand('hyperskill.submit');
      assert.equal(postSubCount, 2);
      const outFailRej = harness.outputLines.join('\n');
      assert.ok(outFailRej.includes('Missing ship prompt'), 'Must preserve local test output in OutputChannel');
      assert.ok(outFailRej.includes('Hyperskill rejected submission #77001'));
      assert.ok(!outFailRej.includes('Submitted to Hyperskill'));

      controller.dispose();
    } finally {
      loadedExt.restore();
      await env.cleanup();
      await fs.rm(tmpCfg, { recursive: true, force: true });
    }
  });
});

describe('Bundled dist/extension.js verification', () => {
  it('loads the compiled esbuild bundle cleanly with mocked vscode and executes diff + switch flows', async () => {
    const bundlePath = path.resolve(__dirname, '..', '..', 'dist', 'extension.js');
    assert.ok(
      fsSync.existsSync(bundlePath),
      `Expected compiled bundle at ${bundlePath} — run "npm run build" first`,
    );

    const env = await createTempHyperskillProject(4);
    const harness = createMockVsCode([env.rootDir]);

    // Temporarily intercept require('vscode') to serve our lightweight mock
    const modInternals = Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown;
    };
    const origLoad = modInternals._load;
    modInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
      if (request === 'vscode') return harness.vscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      delete require.cache[bundlePath];
      const ext = require(bundlePath) as {
        activate: (ctx: { subscriptions: Array<{ dispose(): void }> }) => {
          detectAndLoadProject: () => Promise<LoadedProject | null>;
        };
        deactivate: () => void;
      };

      const context = { subscriptions: [] as Array<{ dispose(): void }> };
      const controller = ext.activate(context);
      const loaded = await controller.detectAndLoadProject();
      assert.ok(loaded);
      assert.equal(loaded.currentStageIndex, 2);
      assert.ok(harness.statusBarText().includes('Stage 2/3'));

      // All 18 commands, 3 tree providers, 2 content providers, and URI handler registered
      const expectedCommands = [
        'hyperskill.login',
        'hyperskill.logout',
        'hyperskill.openProject',
        'hyperskill.openTaskPanel',
        'hyperskill.check',
        'hyperskill.submit',
        'hyperskill.nextStage',
        'hyperskill.prevStage',
        'hyperskill.switchStage',
        'hyperskill.jumpToLatestStage',
        'hyperskill.refresh',
        'hyperskill.sync',
        'hyperskill.loadMoreHistory',
        'hyperskill.diffCommitFile',
        'hyperskill.restoreFile',
        'hyperskill.restoreCommit',
        'hyperskill.viewSubmission',
        'hyperskill.pullSubmission',
      ];
      for (const cmd of expectedCommands) {
        assert.ok(harness.registeredCommands.has(cmd), `Missing registered command: ${cmd}`);
      }
      assert.equal(harness.registeredTreeProviders.size, 3);
      assert.equal(harness.registeredContentProviders.size, 2);
      assert.equal(harness.uriHandlers.length, 1);

      // Verify package.json registers toolbar & inline menu contributions for new commands
      const pkgPath = path.resolve(__dirname, '..', '..', 'package.json');
      const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8')) as {
        contributes: {
          commands: Array<{ command: string }>;
          menus: {
            'view/title': Array<{ command: string; when: string; group: string }>;
            'view/item/context': Array<{ command: string; when: string; group: string }>;
          };
        };
      };
      assert.ok(pkg.contributes.commands.some((c) => c.command === 'hyperskill.jumpToLatestStage'));
      assert.ok(pkg.contributes.commands.some((c) => c.command === 'hyperskill.pullSubmission'));
      assert.ok(
        pkg.contributes.menus['view/title'].some(
          (m) => m.command === 'hyperskill.jumpToLatestStage' && m.when.includes('hyperskill.stages'),
        ),
      );
      assert.ok(
        pkg.contributes.menus['view/title'].some(
          (m) => m.command === 'hyperskill.pullSubmission' && m.when.includes('hyperskill.submissions'),
        ),
      );
      assert.ok(
        pkg.contributes.menus['view/item/context'].some(
          (m) =>
            m.command === 'hyperskill.pullSubmission' &&
            m.when.includes('submissionItem') &&
            m.group.startsWith('inline'),
        ),
      );

      // Trigger diffCommitFile on DELETED Board.java -> opens vscode.diff with snapshot vs empty URI
      await harness.vscode.commands.executeCommand('hyperskill.diffCommitFile', {
        commitHash: env.targetCommitHash,
        shortHash: env.targetCommitHash.slice(0, 7),
        item: {
          path: 'src/app/Board.java',
          status: 'DELETED',
          isTestOrHidden: false,
          isBinary: false,
          diskContent: null,
          snapshotContent: 'class Board { int rev = 4; }\n',
          snapshotMetadata: {},
          unifiedDiff: '',
        },
      });
      const diffCall = harness.executedCommands.find((c) => c.command === 'vscode.diff');
      assert.ok(diffCall, 'Expected vscode.diff to be executed');
      assert.ok(String(diffCall.args[0]).includes('mode=snapshot'));
      assert.ok(String(diffCall.args[1]).includes('mode=empty'));
      assert.ok(String(diffCall.args[2]).includes('DELETED'));

      // Switch Stage 2 -> Stage 3 via command and verify lossless file preservation
      await harness.vscode.commands.executeCommand('hyperskill.switchStage', { stageIndex: 3 });
      assert.ok(harness.statusBarText().includes('Stage 3/3'));
      assert.ok(fsSync.existsSync(path.join(env.project.taskDirPath, 'src', 'app', 'Extra.java')));

      ext.deactivate();
    } finally {
      modInternals._load = origLoad;
      delete require.cache[bundlePath];
      await env.cleanup();
    }
  });
});
