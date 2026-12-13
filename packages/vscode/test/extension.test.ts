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
  HyperskillApiClient,
  loadProject,
  writeCourseInfoFile,
  writeCourseRemoteInfoFile,
  writeLessonInfoFile,
  writeTaskInfoFile,
  writeTaskRemoteInfoFile,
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
import { createMockVsCode } from './vscodeMock';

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

      // All 16 commands, 3 tree providers, 2 content providers, and URI handler registered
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
        'hyperskill.refresh',
        'hyperskill.sync',
        'hyperskill.loadMoreHistory',
        'hyperskill.diffCommitFile',
        'hyperskill.restoreFile',
        'hyperskill.restoreCommit',
        'hyperskill.viewSubmission',
      ];
      for (const cmd of expectedCommands) {
        assert.ok(harness.registeredCommands.has(cmd), `Missing registered command: ${cmd}`);
      }
      assert.equal(harness.registeredTreeProviders.size, 3);
      assert.equal(harness.registeredContentProviders.size, 2);
      assert.equal(harness.uriHandlers.length, 1);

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
