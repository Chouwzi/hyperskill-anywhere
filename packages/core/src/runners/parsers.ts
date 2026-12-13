import type { LocalCheckResult, TestCaseResult } from './types';

export const EDUCATIONAL_PLUGIN_PREFIX = '#educational_plugin';
export const EDUCATIONAL_PLUGIN_CHECKER_VERSION = '#educational_plugin_checker_version';
export const CONGRATS_MESSAGE_PREFIX = 'CONGRATS_MESSAGE ';
export const DEFAULT_CONGRATS = 'Congratulations!';

const DIFF_RE = /((.+) )?expected: ?(.*) but was: ?(.*)/ms;
const STACK_TRACE_LINE_START = /^\s*at\b/;

export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

/**
 * Exact implementation of SMTestResultCollector.extractComparisonErrorMessage.
 */
export function extractComparisonErrorMessage(errorMessage: string): string {
  const idx = errorMessage.toLowerCase().indexOf('expected:');
  if (idx >= 0) {
    return errorMessage.slice(0, idx).trim();
  }
  return errorMessage.trim();
}

/**
 * Exact implementation of GradleTestResultCollector.extractMessageFromStackTrace (Section 5.2).
 * Strips leading exception class prefix (`java.lang.AssertionError: `) on line 1
 * and stops immediately before the first `^\s*at` frame.
 */
export function extractMessageFromStackTrace(stacktrace: string): string {
  const lines = stacktrace.replace(/\r\n/g, '\n').split('\n');
  if (lines.length === 0) return '';

  const out: string[] = [];
  const firstLine = lines[0];
  const colonIdx = firstLine.indexOf(': ');
  out.push(colonIdx >= 0 ? firstLine.slice(colonIdx + 2) : firstLine);

  for (let i = 1; i < lines.length; i++) {
    if (STACK_TRACE_LINE_START.test(lines[i])) {
      break;
    }
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

/**
 * Exact implementation of TestsOutputParser (SPEC_API_AND_RUNNERS Section 5.1).
 * Used by Python `hs-test-python` (`tests.py`) and educational stdout runners.
 */
export function parseEducationalPluginOutput(stdout: string, durationMs = 0): LocalCheckResult {
  const lines = stdout.replace(/\r\n/g, '\n').split('\n');
  let checkerVersion = 0;
  let congrats = DEFAULT_CONGRATS;
  const testResults: TestCaseResult[] = [];

  let pendingFailed: { name: string; lines: string[] } | null = null;
  let firstFailure: { name: string; message: string } | null = null;

  const flushPending = (): void => {
    if (!pendingFailed) return;
    const rawMsg = pendingFailed.lines.join('\n').trim();
    const diffMatch = rawMsg.match(DIFF_RE);
    const tc: TestCaseResult = {
      name: pendingFailed.name,
      passed: false,
      message: diffMatch ? (diffMatch[2]?.trim() || rawMsg) : rawMsg,
      ...(diffMatch ? { expected: diffMatch[3], actual: diffMatch[4] } : {}),
    };
    testResults.push(tc);
    if (!firstFailure) {
      firstFailure = { name: pendingFailed.name, message: rawMsg };
    }
    pendingFailed = null;
  };

  for (const rawLine of lines) {
    if (rawLine.startsWith(EDUCATIONAL_PLUGIN_CHECKER_VERSION)) {
      const verStr = rawLine.slice(EDUCATIONAL_PLUGIN_CHECKER_VERSION.length).trim();
      const parsed = Number.parseInt(verStr, 10);
      if (!Number.isNaN(parsed)) checkerVersion = parsed;
      continue;
    }

    if (!rawLine.startsWith(EDUCATIONAL_PLUGIN_PREFIX)) {
      flushPending();
      if (firstFailure) break;
      continue;
    }

    const stripped = rawLine.slice(EDUCATIONAL_PLUGIN_PREFIX.length).replace(/^ /, '');

    if (stripped.startsWith(CONGRATS_MESSAGE_PREFIX)) {
      flushPending();
      congrats = stripped.slice(CONGRATS_MESSAGE_PREFIX.length).trim() || DEFAULT_CONGRATS;
      continue;
    }

    if (stripped.endsWith(' test OK')) {
      flushPending();
      const testName = stripped.slice(0, -' test OK'.length).trim();
      testResults.push({ name: testName, passed: true });
      continue;
    }

    const failedIdx = stripped.indexOf(' FAILED + ');
    if (failedIdx >= 0) {
      flushPending();
      if (firstFailure) break;
      const testName = stripped.slice(0, failedIdx).trim();
      const firstMsg = stripped.slice(failedIdx + ' FAILED + '.length);
      pendingFailed = { name: testName, lines: [firstMsg] };
      continue;
    }

    if (pendingFailed) {
      if (checkerVersion === 0) {
        pendingFailed.lines.push(stripped);
      } else {
        if (stripped === '') {
          pendingFailed.lines.push('');
        } else {
          const lastIdx = pendingFailed.lines.length - 1;
          if (lastIdx >= 0) {
            pendingFailed.lines[lastIdx] =
              pendingFailed.lines[lastIdx].length > 0
                ? `${pendingFailed.lines[lastIdx]}\n${stripped}`
                : stripped;
          } else {
            pendingFailed.lines.push(stripped);
          }
        }
      }
    }
  }

  flushPending();

  if (firstFailure) {
    const failedCase = testResults.find((t) => !t.passed);
    return {
      passed: false,
      status: 'Failed',
      message: failedCase?.message || (firstFailure as { message: string }).message || 'Test failed',
      details: (firstFailure as { message: string }).message,
      expected: failedCase?.expected,
      actual: failedCase?.actual,
      testResults,
      durationMs,
    };
  }

  return {
    passed: true,
    status: 'Solved',
    message: congrats,
    testResults,
    durationMs,
  };
}

/**
 * Checks Gradle stderr for compilation errors (GradleStderrAnalyzer).
 */
export function detectGradleCompilationError(stderr: string): boolean {
  return stderr.includes('Compilation failed') || stderr.includes('Compilation error');
}

function getXmlAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}="([^"]*)"`);
  const match = attrs.match(re);
  return match ? decodeXmlEntities(match[1]) : undefined;
}

/**
 * Pure zero-dependency JUnit XML parser for Gradle `<taskDir>/build/test-results/test/TEST-*.xml`.
 */
export function parseJUnitXml(xmlContent: string): TestCaseResult[] {
  const results: TestCaseResult[] = [];

  // Match self-closing <testcase .../> OR paired <testcase ...>...</testcase>
  const tcRegex = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  let match: RegExpExecArray | null;
  while ((match = tcRegex.exec(xmlContent)) !== null) {
    const attrs = match[1] ?? '';
    const inner = match[2] ?? '';
    const name = getXmlAttr(attrs, 'name') ?? 'test';
    const className = getXmlAttr(attrs, 'classname');
    const timeSec = Number.parseFloat(getXmlAttr(attrs, 'time') ?? '0');
    const fullName = className ? `${className}.${name}` : name;

    const failMatch = inner.match(/<(?:failure|error)\b([^>]*)>([\s\S]*?)<\/(?:failure|error)>/);
    if (!failMatch) {
      results.push({
        name: fullName,
        passed: true,
        durationMs: Number.isNaN(timeSec) ? undefined : Math.round(timeSec * 1000),
      });
    } else {
      const failAttrs = failMatch[1] ?? '';
      let body = failMatch[2] ?? '';
      // Unwrap CDATA if present
      const cdata = body.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
      body = cdata ? cdata[1] : decodeXmlEntities(body);

      const attrMessage = getXmlAttr(failAttrs, 'message');
      const extracted = attrMessage?.trim()
        ? extractMessageFromStackTrace(attrMessage)
        : extractMessageFromStackTrace(body);

      const diffMatch = extracted.match(DIFF_RE);
      results.push({
        name: fullName,
        passed: false,
        message: extracted || 'Test failed',
        ...(diffMatch ? { expected: diffMatch[3], actual: diffMatch[4] } : {}),
        durationMs: Number.isNaN(timeSec) ? undefined : Math.round(timeSec * 1000),
      });
    }
  }
  return results;
}

/**
 * PyStderrAnalyzer failure & missing hstest detection (Section 5.4).
 */
export function analyzePythonStderr(stderr: string): { isError: boolean; message?: string } {
  if (
    (stderr.includes('ModuleNotFoundError') || stderr.includes('ImportError')) &&
    stderr.includes("No module named 'hstest'")
  ) {
    return {
      isError: true,
      message:
        "Missing Python package 'hstest'. Install it with: pip install https://github.com/hyperskill/hs-test-python/archive/release.tar.gz",
    };
  }
  const errorPatterns = [
    'SyntaxError',
    'IndentationError',
    'TabError',
    'NameError',
    'Traceback (most recent call last):',
  ];
  if (errorPatterns.some((p) => stderr.includes(p))) {
    return { isError: true, message: stderr.trim() };
  }
  return { isError: false };
}

/**
 * Parses `python -m unittest discover -v` output (Section 5.4).
 */
export function parsePythonUnittestOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  durationMs = 0,
): LocalCheckResult {
  const combined = `${stdout}\n${stderr}`.replace(/\r\n/g, '\n');
  const testResults: TestCaseResult[] = [];
  const lineRe = /^(\S+)\s+\([^)]+\)\s+\.\.\.\s+(ok|FAIL|ERROR)$/gm;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(combined)) !== null) {
    testResults.push({
      name: m[1],
      passed: m[2] === 'ok',
    });
  }

  if (exitCode === 0) {
    return {
      passed: true,
      status: 'Solved',
      message: DEFAULT_CONGRATS,
      testResults,
      durationMs,
    };
  }

  // Extract first AssertionError / failure block
  const assertMatch = combined.match(/AssertionError:\s*([\s\S]*?)(?:\n-{5,}|\n={5,}|$)/);
  const message = assertMatch
    ? assertMatch[1].trim()
    : (stderr.trim() || stdout.trim() || 'Python unittest failed');

  const firstFailed = testResults.find((t) => !t.passed);
  if (firstFailed && !firstFailed.message) {
    firstFailed.message = message;
  }

  return {
    passed: false,
    status: 'Failed',
    message,
    details: combined.trim(),
    testResults,
    durationMs,
  };
}

/**
 * Parses Jest `--json` output (JsTestResultCollector, Section 5.5).
 */
export function parseJestJsonOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  durationMs = 0,
): LocalCheckResult {
  if (stderr.includes('SyntaxError') && !stdout.trim().startsWith('{')) {
    return {
      passed: false,
      status: 'Failed',
      message: 'SyntaxError',
      details: stderr.trim(),
      testResults: [],
      durationMs,
    };
  }

  // Jest may emit non-JSON lines before the final JSON blob; find the JSON object
  const jsonStart = stdout.indexOf('{');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(stdout.slice(jsonStart)) as {
        success?: boolean;
        testResults?: Array<{
          name?: string;
          message?: string;
          assertionResults?: Array<{
            fullName?: string;
            title?: string;
            status?: string;
            failureMessages?: string[];
            duration?: number;
          }>;
        }>;
      };

      const testResults: TestCaseResult[] = [];
      let firstFailMsg = '';
      for (const suite of parsed.testResults ?? []) {
        for (const assertion of suite.assertionResults ?? []) {
          const passed = assertion.status === 'passed';
          let msg: string | undefined;
          if (!passed) {
            const raw = (assertion.failureMessages ?? []).join('\n').trim();
            // Unwrap Jest `Failed: "..."` prefix/quotes per JsTestResultCollector
            msg = raw.replace(/^Failed:\s*"([\s\S]*)"$/m, '$1').trim() || 'Test failed';
            if (!firstFailMsg) firstFailMsg = msg;
          }
          testResults.push({
            name: assertion.fullName || assertion.title || 'test',
            passed,
            message: msg,
            durationMs: assertion.duration,
          });
        }
        if (!firstFailMsg && suite.message) {
          firstFailMsg = suite.message.trim();
        }
      }

      if (parsed.success) {
        return {
          passed: true,
          status: 'Solved',
          message: DEFAULT_CONGRATS,
          testResults,
          durationMs,
        };
      }
      return {
        passed: false,
        status: 'Failed',
        message: firstFailMsg || 'Jest tests failed',
        details: firstFailMsg || stderr.trim(),
        testResults,
        durationMs,
      };
    } catch {
      // Fall through to generic handling
    }
  }

  return {
    passed: exitCode === 0,
    status: exitCode === 0 ? 'Solved' : 'Failed',
    message: exitCode === 0 ? DEFAULT_CONGRATS : stderr.trim() || stdout.trim() || 'Jest failed',
    details: stderr.trim() || stdout.trim(),
    testResults: [],
    durationMs,
  };
}

/**
 * Parses `go test -v -json` NDJSON stream (Section 5.6).
 */
export function parseGoTestJsonOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  durationMs = 0,
): LocalCheckResult {
  const lines = stdout.replace(/\r\n/g, '\n').split('\n').filter((l) => l.trim().length > 0);
  const outputsByTest = new Map<string, string[]>();
  const testResults: TestCaseResult[] = [];
  let buildFailed = false;
  const buildOutput: string[] = [];

  for (const line of lines) {
    let ev: { Action?: string; Test?: string; Output?: string; Elapsed?: number };
    try {
      ev = JSON.parse(line) as typeof ev;
    } catch {
      buildOutput.push(line);
      continue;
    }

    if (ev.Action === 'build-fail') {
      buildFailed = true;
    } else if (ev.Action === 'build-output' && ev.Output) {
      buildOutput.push(ev.Output);
    } else if (ev.Action === 'output' && ev.Test && ev.Output) {
      const arr = outputsByTest.get(ev.Test) ?? [];
      arr.push(ev.Output);
      outputsByTest.set(ev.Test, arr);
    } else if (ev.Action === 'pass' && ev.Test) {
      testResults.push({
        name: ev.Test,
        passed: true,
        durationMs: typeof ev.Elapsed === 'number' ? Math.round(ev.Elapsed * 1000) : undefined,
      });
    } else if (ev.Action === 'fail' && ev.Test) {
      const rawOut = (outputsByTest.get(ev.Test) ?? []).join('').trim();
      testResults.push({
        name: ev.Test,
        passed: false,
        message: rawOut || `Test ${ev.Test} failed`,
        durationMs: typeof ev.Elapsed === 'number' ? Math.round(ev.Elapsed * 1000) : undefined,
      });
    }
  }

  if (buildFailed) {
    const details = (buildOutput.join('') + '\n' + stderr).trim();
    return {
      passed: false,
      status: 'Failed',
      message: 'Compilation failed',
      details,
      testResults,
      durationMs,
    };
  }

  const firstFail = testResults.find((t) => !t.passed);
  if (firstFail) {
    return {
      passed: false,
      status: 'Failed',
      message: firstFail.message || `Test ${firstFail.name} failed`,
      details: firstFail.message,
      testResults,
      durationMs,
    };
  }

  if (exitCode !== 0) {
    const details = (stderr.trim() || buildOutput.join('').trim() || stdout.trim());
    return {
      passed: false,
      status: 'Failed',
      message: details || 'go test failed',
      details,
      testResults,
      durationMs,
    };
  }

  return {
    passed: true,
    status: 'Solved',
    message: DEFAULT_CONGRATS,
    testResults,
    durationMs,
  };
}

/**
 * Parses `cargo test --color never` output (RsStderrAnalyzer & RsTestResultCollector, Section 5.7).
 */
export function parseCargoTestOutput(
  stdout: string,
  stderr: string,
  exitCode: number,
  durationMs = 0,
): LocalCheckResult {
  if (stderr.includes('error: could not compile')) {
    return {
      passed: false,
      status: 'Failed',
      message: 'Compilation failed',
      details: stderr.trim(),
      testResults: [],
      durationMs,
    };
  }

  const normOut = stdout.replace(/\r\n/g, '\n');
  const testResults: TestCaseResult[] = [];
  const lineRe = /^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED|ignored)$/gm;
  let m: RegExpExecArray | null;
  while ((m = lineRe.exec(normOut)) !== null) {
    if (m[2] === 'ignored') continue;
    testResults.push({
      name: m[1],
      passed: m[2] === 'ok',
    });
  }

  if (exitCode === 0 && testResults.every((t) => t.passed)) {
    return {
      passed: true,
      status: 'Solved',
      message: DEFAULT_CONGRATS,
      testResults,
      durationMs,
    };
  }

  // Extract panic message + optional left/right diff
  const panicMatch = normOut.match(/panicked at [^\n]*:\n([\s\S]*?)(?:\nnote: run with|\n\n----|\n\nfailures:|$)/);
  const inlinePanicMatch = normOut.match(/panicked at '([\s\S]*?)'/);
  const extracted = panicMatch?.[1]?.trim() || inlinePanicMatch?.[1]?.trim() || '';
  const leftRight = extracted.match(/left:\s*`?([^\n`]+)`?\s*\n\s*right:\s*`?([^\n`]+)`?/);

  const firstFail = testResults.find((t) => !t.passed);
  const message = extracted || stderr.trim() || normOut.trim() || 'cargo test failed';
  if (firstFail) {
    firstFail.message = message;
    if (leftRight) {
      firstFail.actual = leftRight[1].trim();
      firstFail.expected = leftRight[2].trim();
    }
  }

  return {
    passed: false,
    status: 'Failed',
    message,
    details: normOut.trim() || stderr.trim(),
    expected: leftRight?.[2]?.trim(),
    actual: leftRight?.[1]?.trim(),
    testResults,
    durationMs,
  };
}
