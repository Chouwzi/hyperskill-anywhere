import { describe, it, after } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  analyzePythonStderr,
  detectGradleCompilationError,
  extractMessageFromStackTrace,
  getGradleModuleName,
  gradleSanitizeName,
  htmlToMarkdown,
  loadProject,
  parseCargoTestOutput,
  parseEducationalPluginOutput,
  parseGoTestJsonOutput,
  parseJestJsonOutput,
  parseJUnitXml,
  parsePythonUnittestOutput,
  runGradleEduTaskChecker,
  runOutputTaskChecker,
  writeCourseInfoFile,
  writeLessonInfoFile,
  writeTaskInfoFile,
  type CommandExecutor,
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

describe('Local test runner output parsers', () => {
  it('sanitizes Gradle names and parses JUnit XML + hs-test stacktraces', () => {
    assert.equal(gradleSanitizeName('Battleship with Java'), 'Battleship_with_Java');
    assert.equal(gradleSanitizeName('...Stage (1)...'), 'Stage__1_');
    assert.equal(getGradleModuleName('Battleship with Java', 'task'), ':Battleship_with_Java-task');

    const stack = `java.lang.AssertionError: Wrong answer in test #3

Your output should contain "You sank a ship!"
    at org.hyperskill.hstest.stage.StageTest.start(StageTest.java:100)
    at Tests.start(Tests.java:12)`;
    assert.equal(
      extractMessageFromStackTrace(stack),
      'Wrong answer in test #3\n\nYour output should contain "You sank a ship!"',
    );

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="Tests" tests="2" failures="1">
  <testcase name="testPass" classname="Tests" time="0.12"/>
  <testcase name="start" classname="Tests" time="0.45">
    <failure message="java.lang.AssertionError: Wrong answer in test #2&#10;Expected &quot;Hit!&quot;">java.lang.AssertionError: Wrong answer in test #2
Expected "Hit!"
    at Tests.start(Tests.java:15)</failure>
  </testcase>
</testsuite>`;

    const cases = parseJUnitXml(xml);
    assert.equal(cases.length, 2);
    assert.equal(cases[0].passed, true);
    assert.equal(cases[1].passed, false);
    assert.ok(cases[1].message?.includes('Wrong answer in test #2'));
    assert.ok(!cases[1].message?.includes('at Tests.start'));

    assert.equal(detectGradleCompilationError('FAILURE: Compilation failed; see compiler output'), true);
    assert.equal(detectGradleCompilationError('BUILD SUCCESSFUL'), false);
  });

  it('invokes targeted Gradle :<module>:test and falls back to :<module>:testClasses on empty XML', async () => {
    const root = await makeTempDir('hs-gradle-runner-');
    const lessonDir = path.join(root, 'Battleship with Java');
    const stageDir = path.join(lessonDir, 'Create the field');
    const taskDir = path.join(lessonDir, 'task');
    await fs.mkdir(stageDir, { recursive: true });
    await fs.mkdir(taskDir, { recursive: true });

    await writeCourseInfoFile(root, {
      type: 'hyperskill',
      title: 'Battleship with Java',
      language: 'English',
      summary: 'desc',
      programming_language: 'Java',
      content: ['Battleship with Java'],
      additional_files: [],
      yaml_version: 5,
    });
    await writeLessonInfoFile(lessonDir, { type: 'framework', content: ['Create the field'] });
    await writeTaskInfoFile(stageDir, { type: 'edu', files: [], status: 'Unchecked', record: -1 });

    const project = await loadProject(root);
    const invokedArgs: string[][] = [];

    const mockExec: CommandExecutor = async (_cmd, args) => {
      invokedArgs.push(args);
      if (args[0].endsWith(':test')) {
        return { exitCode: 1, stdout: '', stderr: 'Task :Battleship_with_Java-task:compileJava FAILED', durationMs: 50 };
      }
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Main.java:10: error: cannot find symbol\nCompilation failed',
        durationMs: 40,
      };
    };

    const res = await runGradleEduTaskChecker(project, project.stages[0], mockExec);
    assert.equal(res.passed, false);
    assert.equal(res.message, 'Compilation failed');
    // Must ALWAYS pass targeted module `:Battleship_with_Java-task:test --rerun-tasks --no-daemon --console=plain`
    assert.equal(invokedArgs[0][0], ':Battleship_with_Java-task:test');
    assert.ok(invokedArgs[0].includes('--rerun-tasks'));
    assert.ok(invokedArgs[0].includes('--no-daemon'));
    // Must fall back to :testClasses when no JUnit XML was written
    assert.equal(invokedArgs[1][0], ':Battleship_with_Java-task:testClasses');
  });

  it('parses Python #educational_plugin, unittest, and PyStderrAnalyzer output', () => {
    const okOut = [
      '#educational_plugin_checker_version 1',
      '#educational_plugin test_1 test OK',
      '#educational_plugin CONGRATS_MESSAGE Well done!',
    ].join('\n');
    const okRes = parseEducationalPluginOutput(okOut);
    assert.equal(okRes.passed, true);
    assert.equal(okRes.message, 'Well done!');
    assert.equal(okRes.testResults.length, 1);

    const failOut = [
      '#educational_plugin test_1 test OK',
      '#educational_plugin test_2 FAILED + Wrong output expected: 42 but was: 41',
      '#educational_plugin Extra line',
    ].join('\n');
    const failRes = parseEducationalPluginOutput(failOut);
    assert.equal(failRes.passed, false);
    assert.equal(failRes.expected, '42');
    assert.equal(failRes.actual, '41\nExtra line');

    const missingHstest = analyzePythonStderr("ModuleNotFoundError: No module named 'hstest'");
    assert.equal(missingHstest.isError, true);
    assert.ok(missingHstest.message?.includes('hs-test-python'));

    const uniFail = parsePythonUnittestOutput(
      '',
      'test_add (test_calc.TestCalc) ... FAIL\nAssertionError: 3 != 4\n-----',
      1,
    );
    assert.equal(uniFail.passed, false);
    assert.equal(uniFail.message, '3 != 4');
  });

  it('parses Jest JSON, Go test -json NDJSON, and Rust cargo test output', () => {
    // Jest JSON
    const jestJson = JSON.stringify({
      success: false,
      testResults: [
        {
          assertionResults: [
            { fullName: 'adds numbers', status: 'passed', duration: 2 },
            { fullName: 'greets user', status: 'failed', failureMessages: ['Failed: "Expected Hello"'], duration: 4 },
          ],
        },
      ],
    });
    const jestRes = parseJestJsonOutput(jestJson, '', 1);
    assert.equal(jestRes.passed, false);
    assert.equal(jestRes.message, 'Expected Hello');
    assert.equal(jestRes.testResults.length, 2);

    // Go test -json
    const goNdjson = [
      JSON.stringify({ Action: 'output', Test: 'TestSum', Output: 'sum_test.go:12: got 5, want 6\n' }),
      JSON.stringify({ Action: 'fail', Test: 'TestSum', Elapsed: 0.01 }),
    ].join('\n');
    const goRes = parseGoTestJsonOutput(goNdjson, '', 1);
    assert.equal(goRes.passed, false);
    assert.ok(goRes.message.includes('got 5, want 6'));

    // Rust cargo test panic + compile error
    const cargoFail = `running 2 tests
test tests::it_passes ... ok
test tests::it_fails ... FAILED

failures:

---- tests::it_fails stdout ----
thread 'tests::it_fails' panicked at src/lib.rs:10:9:
assertion \`left == right\` failed
  left: 3
 right: 4
note: run with \`RUST_BACKTRACE=1\``;
    const rustRes = parseCargoTestOutput(cargoFail, '', 101);
    assert.equal(rustRes.passed, false);
    assert.equal(rustRes.actual, '3');
    assert.equal(rustRes.expected, '4');

    const rustCompileErr = parseCargoTestOutput('', 'error: could not compile `demo` (bin "demo")', 101);
    assert.equal(rustCompileErr.message, 'Compilation failed');
  });

  it('runs OutputTaskChecker comparing stdout against output.txt with <no output> handling', async () => {
    const root = await makeTempDir('hs-output-task-');
    const lessonDir = path.join(root, 'Output Demo');
    const stageDir = path.join(lessonDir, 'Stage 1');
    const taskDir = path.join(lessonDir, 'task');
    await fs.mkdir(stageDir, { recursive: true });
    await fs.mkdir(path.join(taskDir, 'tests', '1'), { recursive: true });
    await fs.writeFile(path.join(taskDir, 'main.py'), 'print("hello")', 'utf8');
    await fs.writeFile(path.join(taskDir, 'tests', '1', 'input.txt'), 'world', 'utf8');
    await fs.writeFile(path.join(taskDir, 'tests', '1', 'output.txt'), 'hello world\n', 'utf8');

    await writeCourseInfoFile(root, {
      type: 'hyperskill',
      title: 'Output Demo',
      language: 'English',
      summary: 'desc',
      programming_language: 'Python',
      content: ['Output Demo'],
      additional_files: [],
      yaml_version: 5,
    });
    await writeLessonInfoFile(lessonDir, { type: 'framework', content: ['Stage 1'] });
    await writeTaskInfoFile(stageDir, {
      type: 'output',
      files: [{ name: 'main.py', visible: true, learner_created: false }],
      status: 'Unchecked',
      record: -1,
    });

    const project = await loadProject(root);
    const passRes = await runOutputTaskChecker(project, project.stages[0], async (_c, _a, opts) => {
      assert.equal(opts.stdin, 'world\n');
      return { exitCode: 0, stdout: 'hello world\n', stderr: '', durationMs: 5 };
    });
    assert.equal(passRes.passed, true);

    const emptyRes = await runOutputTaskChecker(project, project.stages[0], async () => ({
      exitCode: 0,
      stdout: '',
      stderr: '',
      durationMs: 5,
    }));
    assert.equal(emptyRes.passed, false);
    assert.equal(emptyRes.actual, '<no output>');
  });
});

describe('HTML to Markdown converter', () => {
  it('converts Hyperskill task.html headings, code blocks, lists, tables, links, blockquotes, and entities', () => {
    const html = `<div class="step-text">
      <h2>Description</h2>
      <p>Build a <strong>Battleship</strong> game with <code>10 &times; 10</code> grid &amp; <a href="https://hyperskill.org">Hyperskill</a>.</p>
      <blockquote><p>Hint: use <em>arrays</em>.</p></blockquote>
      <ul>
        <li>Row <code>A</code> &rarr; <code>J</code></li>
        <li>Columns 1..10</li>
      </ul>
      <pre><code class="language-java">public class Main {
    public static void main(String[] args) {}
}</code></pre>
      <table>
        <thead><tr><th>Ship</th><th>Cells</th></tr></thead>
        <tbody><tr><td>Carrier</td><td>5</td></tr></tbody>
      </table>
    </div>`;

    const md = htmlToMarkdown(html);
    assert.ok(md.includes('## Description'));
    assert.ok(md.includes('**Battleship**'));
    assert.ok(md.includes('`10 × 10`'));
    assert.ok(md.includes('[Hyperskill](https://hyperskill.org)'));
    assert.ok(md.includes('> Hint: use *arrays*.'));
    assert.ok(md.includes('- Row `A` → `J`'));
    assert.ok(md.includes('```java\npublic class Main {'));
    assert.ok(md.includes('| Ship | Cells |'));
    assert.ok(md.includes('| Carrier | 5 |'));
  });
});
