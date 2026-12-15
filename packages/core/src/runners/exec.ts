import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { isTermuxEnvironment } from '../auth';
import { getGradleModuleName } from '../course/gradleMigration';
import type { LoadedProject, LoadedStage } from '../course/types';
import {
  analyzePythonStderr,
  DEFAULT_CONGRATS,
  detectGradleCompilationError,
  parseCargoTestOutput,
  parseEducationalPluginOutput,
  parseGoTestJsonOutput,
  parseJestJsonOutput,
  parseJUnitXml,
  parsePythonUnittestOutput,
} from './parsers';
import type {
  CommandExecOptions,
  CommandExecResult,
  CommandExecutor,
  LocalCheckResult,
  TestCaseResult,
} from './types';

export const DEFAULT_RUNNER_TIMEOUT_MS = 180_000;
export const NO_OUTPUT_PLACEHOLDER = '<no output>';

function quoteWinCmdArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (/[\s"&|<>^()%]/.test(arg)) {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return arg;
}

export const defaultCommandExecutor: CommandExecutor = async (
  command: string,
  args: string[],
  options: CommandExecOptions,
): Promise<CommandExecResult> => {
  const start = Date.now();
  const timeoutMs = options.timeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;

  return new Promise<CommandExecResult>((resolve) => {
    const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(command);
    const spawnCmd = isWinBatch ? 'cmd.exe' : command;
    const spawnArgs = isWinBatch
      ? ['/d', '/s', '/c', `"${[quoteWinCmdArg(command), ...args.map(quoteWinCmdArg)].join(' ')}"`]
      : args;

    const child = spawn(spawnCmd, spawnArgs, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(isWinBatch ? { windowsVerbatimArguments: true } : {}),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);
    timer.unref();

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({
        exitCode: 127,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: `${Buffer.concat(stderrChunks).toString('utf8')}\n${err.message}`.trim(),
        durationMs: Date.now() - start,
        timedOut,
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        durationMs: Date.now() - start,
        timedOut,
      });
    });
  });
};

function buildJavaOptsEnv(): Record<string, string | undefined> {
  const existing = process.env.JAVA_OPTS ?? '';
  const javaOpts = existing.includes('file.encoding')
    ? existing
    : `${existing} -Dfile.encoding=UTF-8`.trim();
  return {
    JAVA_HOME: process.env.JAVA_HOME,
    JAVA_OPTS: javaOpts,
  };
}

export interface ResolveGradleOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fsSync.existsSync(filePath) && fsSync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

interface ParsedGradleCandidate {
  executable: string;
  major: number;
  minor: number;
  patch: number;
  isStable: boolean;
  dirName: string;
}

function parseGradleDistDirName(dirName: string): Omit<ParsedGradleCandidate, 'executable'> | null {
  const match = /^gradle-(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/i.exec(dirName);
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = match[2] ? Number.parseInt(match[2], 10) : 0;
  const patch = match[3] ? Number.parseInt(match[3], 10) : 0;
  const suffix = (match[4] ?? '').trim();
  return {
    major,
    minor,
    patch,
    isStable: suffix.length === 0,
    dirName,
  };
}

function findCachedGradleExecutable(
  homeDir: string,
  gradleUserHome: string | undefined,
  isWin: boolean,
): string | null {
  const binNames = isWin ? ['gradle.bat', 'gradle.cmd'] : ['gradle'];
  const distRoots = new Set<string>();
  if (gradleUserHome && gradleUserHome.trim().length > 0) {
    distRoots.add(path.join(gradleUserHome.trim(), 'wrapper', 'dists'));
  }
  if (homeDir && homeDir.trim().length > 0) {
    distRoots.add(path.join(homeDir, '.gradle', 'wrapper', 'dists'));
  }

  const candidates: ParsedGradleCandidate[] = [];

  for (const distsDir of distRoots) {
    if (!fsSync.existsSync(distsDir)) continue;
    let distEntries: fsSync.Dirent[];
    try {
      distEntries = fsSync.readdirSync(distsDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const distEntry of distEntries) {
      if (!distEntry.isDirectory()) continue;
      const distPath = path.join(distsDir, distEntry.name);
      let hashEntries: fsSync.Dirent[];
      try {
        hashEntries = fsSync.readdirSync(distPath, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const hashEntry of hashEntries) {
        if (!hashEntry.isDirectory()) continue;
        const hashPath = path.join(distPath, hashEntry.name);
        let versionEntries: fsSync.Dirent[];
        try {
          versionEntries = fsSync.readdirSync(hashPath, { withFileTypes: true });
        } catch {
          continue;
        }

        for (const verEntry of versionEntries) {
          if (!verEntry.isDirectory()) continue;
          const parsed = parseGradleDistDirName(verEntry.name);
          if (!parsed) continue;
          const binDir = path.join(hashPath, verEntry.name, 'bin');
          for (const binName of binNames) {
            const candidatePath = path.join(binDir, binName);
            if (isExistingFile(candidatePath)) {
              candidates.push({ ...parsed, executable: candidatePath });
              break;
            }
          }
        }
      }
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    // Prefer stable releases (e.g. gradle-8.14 / gradle-9.8.1) over RCs/milestones/snapshots
    if (a.isStable !== b.isStable) return a.isStable ? -1 : 1;
    if (a.major !== b.major) return b.major - a.major;
    if (a.minor !== b.minor) return b.minor - a.minor;
    if (a.patch !== b.patch) return b.patch - a.patch;
    return b.executable.localeCompare(a.executable);
  });

  return candidates[0].executable;
}

/**
 * Resolves the Gradle executable using a 5-step discovery chain:
 * 1. Project wrapper (`gradlew.bat` / `gradlew`)
 * 2. `GRADLE_HOME/bin/gradle(.bat)`
 * 3. `gradle(.bat|.cmd|.exe)` on `PATH`
 * 4. Cached Gradle wrapper distribution in `~/.gradle/wrapper/dists` (newest stable version first)
 * 5. Fallback `'gradle'`
 */
export function resolveGradleExecutable(
  projectRoot: string,
  options: ResolveGradleOptions = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const isWin = platform === 'win32';
  const pathDelimiter = platform === process.platform ? path.delimiter : isWin ? ';' : ':';

  // 1. Project wrapper in projectRoot
  const wrapper = path.join(projectRoot, isWin ? 'gradlew.bat' : 'gradlew');
  if (isExistingFile(wrapper)) return wrapper;

  // 2. GRADLE_HOME/bin/gradle(.bat)
  const gradleHome = env.GRADLE_HOME?.trim();
  if (gradleHome) {
    const homeBins = isWin ? ['gradle.bat', 'gradle.cmd', 'gradle.exe'] : ['gradle'];
    for (const bin of homeBins) {
      const candidate = path.join(gradleHome, 'bin', bin);
      if (isExistingFile(candidate)) return candidate;
    }
  }

  // 3. Scan PATH directories
  const rawPath = env.PATH ?? env.Path ?? '';
  if (rawPath) {
    const pathBins = isWin ? ['gradle.bat', 'gradle.cmd', 'gradle.exe'] : ['gradle'];
    for (const rawDir of rawPath.split(pathDelimiter)) {
      const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
      if (!dir) continue;
      for (const bin of pathBins) {
        const candidate = path.join(dir, bin);
        if (isExistingFile(candidate)) return candidate;
      }
    }
  }

  // 4. Fallback: cached Gradle wrapper distributions (~/.gradle/wrapper/dists)
  const cached = findCachedGradleExecutable(homeDir, env.GRADLE_USER_HOME, isWin);
  if (cached) return cached;

  // 5. Final fallback
  return 'gradle';
}

function isCommandNotFoundError(res: CommandExecResult): boolean {
  if (res.exitCode === 127) return true;
  return res.exitCode !== 0 && /\bspawn\b.*\bENOENT\b/i.test(res.stderr);
}

function makeRunnerErrorResult(
  toolName: string,
  cmd: string,
  res: CommandExecResult,
  remediation: string,
  durationMs: number = res.durationMs,
): LocalCheckResult | null {
  if (res.timedOut) {
    return {
      passed: false,
      status: 'Error',
      message: `${toolName} execution timed out`,
      details: (res.stderr || res.stdout || `Timed out while running "${cmd}".`).trim(),
      testResults: [],
      durationMs,
    };
  }
  if (isCommandNotFoundError(res)) {
    return {
      passed: false,
      status: 'Error',
      message: `${toolName} executable not found`,
      details: [
        `Failed to execute "${cmd}": ${(res.stderr || 'executable not found (ENOENT)').trim()}.`,
        remediation,
      ].join('\n'),
      testResults: [],
      durationMs,
    };
  }
  return null;
}

/**
 * JVM / Gradle local test runner (Java, Kotlin, Scala — SPEC_API_AND_RUNNERS Section 5.3).
 * ALWAYS executes targeted `:<module>:test --rerun-tasks --no-daemon --console=plain`!
 */
export async function runGradleEduTaskChecker(
  project: LoadedProject,
  _stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const start = Date.now();
  const taskDirName = path.basename(project.taskDirPath);
  const moduleName = getGradleModuleName(project.lessonDirName, taskDirName);
  const gradleCmd = resolveGradleExecutable(project.projectRoot);
  const xmlDir = path.join(project.taskDirPath, 'build', 'test-results', 'test');

  // Step 1: Clear stale TEST-*.xml files so compilation failure cannot reuse prior passing XML
  if (fsSync.existsSync(xmlDir)) {
    const existing = await fs.readdir(xmlDir).catch(() => []);
    for (const file of existing) {
      if (file.startsWith('TEST-') && file.endsWith('.xml')) {
        await fs.unlink(path.join(xmlDir, file)).catch(() => undefined);
      }
    }
  }

  const baseArgs = ['--rerun-tasks', '--no-daemon', '--console=plain'];
  if (isTermuxEnvironment()) {
    baseArgs.push('-Porg.gradle.java.installations.auto-download=false');
    if (process.env.JAVA_HOME) {
      baseArgs.push(`-Porg.gradle.java.installations.paths=${process.env.JAVA_HOME}`);
    }
  }

  const env = buildJavaOptsEnv();

  // Step 2: Execute targeted `:<module>:test`
  const testRun = await exec(gradleCmd, [`${moduleName}:test`, ...baseArgs], {
    cwd: project.projectRoot,
    env,
  });

  const runnerErr = makeRunnerErrorResult(
    'Gradle',
    gradleCmd,
    testRun,
    'Add a Gradle wrapper (gradlew / gradlew.bat) to the project root, set GRADLE_HOME, or install Gradle on your PATH.',
    Date.now() - start,
  );
  if (runnerErr) return runnerErr;

  // Step 3: Check stderr for compilation failure
  if (detectGradleCompilationError(testRun.stderr) || detectGradleCompilationError(testRun.stdout)) {
    return {
      passed: false,
      status: 'Failed',
      message: 'Compilation failed',
      details: (testRun.stderr || testRun.stdout).trim(),
      testResults: [],
      durationMs: Date.now() - start,
    };
  }

  // Step 4: Parse all JUnit TEST-*.xml files
  const allCases: TestCaseResult[] = [];
  if (fsSync.existsSync(xmlDir)) {
    const files = (await fs.readdir(xmlDir)).filter(
      (f) => f.startsWith('TEST-') && f.endsWith('.xml'),
    );
    for (const file of files.sort()) {
      const xml = await fs.readFile(path.join(xmlDir, file), 'utf8');
      allCases.push(...parseJUnitXml(xml));
    }
  }

  if (allCases.length === 0 && testRun.exitCode !== 0) {
    // Fallback diagnostic: run `:<module>:testClasses` (NewGradleEduTaskChecker.computePossibleErrorResult)
    const compileDiag = await exec(
      gradleCmd,
      [`${moduleName}:testClasses`, '--no-daemon', '--console=plain'],
      { cwd: project.projectRoot, env },
    );
    const details = (compileDiag.stderr || testRun.stderr || compileDiag.stdout || testRun.stdout).trim();
    const isCompile =
      detectGradleCompilationError(details) ||
      details.includes('compileJava FAILED') ||
      details.includes('compileTestJava FAILED') ||
      details.includes('compileKotlin FAILED');
    return {
      passed: false,
      status: 'Failed',
      message: isCompile ? 'Compilation failed' : 'Tests failed to execute',
      details,
      testResults: [],
      durationMs: Date.now() - start,
    };
  }

  const firstFailure = allCases.find((tc) => !tc.passed);
  if (firstFailure) {
    return {
      passed: false,
      status: 'Failed',
      message: firstFailure.message || 'Test failed',
      details: firstFailure.message,
      expected: firstFailure.expected,
      actual: firstFailure.actual,
      testResults: allCases,
      durationMs: Date.now() - start,
    };
  }

  if (testRun.exitCode === 0 && allCases.length > 0) {
    return {
      passed: true,
      status: 'Solved',
      message: DEFAULT_CONGRATS,
      testResults: allCases,
      durationMs: Date.now() - start,
    };
  }

  return {
    passed: testRun.exitCode === 0,
    status: testRun.exitCode === 0 ? 'Solved' : 'Failed',
    message: testRun.exitCode === 0 ? DEFAULT_CONGRATS : (testRun.stderr || testRun.stdout || 'Gradle check failed').trim(),
    details: (testRun.stderr || testRun.stdout).trim() || undefined,
    testResults: allCases,
    durationMs: Date.now() - start,
  };
}

function resolvePythonExecutable(): string {
  return process.platform === 'win32' ? 'python' : 'python3';
}

export async function runPythonEduTaskChecker(
  project: LoadedProject,
  stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const py = resolvePythonExecutable();
  const isUnittest = (project.courseInfo.environment ?? '').toLowerCase() === 'unittest';

  if (isUnittest) {
    const testDir = fsSync.existsSync(path.join(project.taskDirPath, 'test')) ? 'test' : '.';
    const res = await exec(py, ['-m', 'unittest', 'discover', '-s', testDir, '-v'], {
      cwd: project.taskDirPath,
    });
    const runnerErr = makeRunnerErrorResult(
      'Python',
      py,
      res,
      'Install Python 3 and ensure it is available on your PATH.',
    );
    if (runnerErr) return runnerErr;
    return parsePythonUnittestOutput(res.stdout, res.stderr, res.exitCode, res.durationMs);
  }

  // Default hs-test-python runner (`tests.py` or `src/tests.py`)
  const candidates = [
    path.join(project.taskDirPath, 'tests.py'),
    path.join(project.taskDirPath, 'src', 'tests.py'),
    path.join(project.taskDirPath, 'test', 'tests.py'),
  ];
  const testsFile = candidates.find((c) => fsSync.existsSync(c));
  if (!testsFile) {
    // Fallback to unittest discovery if no tests.py exists
    const res = await exec(py, ['-m', 'unittest', 'discover', '-v'], { cwd: project.taskDirPath });
    const runnerErr = makeRunnerErrorResult(
      'Python',
      py,
      res,
      'Install Python 3 and ensure it is available on your PATH.',
    );
    if (runnerErr) return runnerErr;
    return parsePythonUnittestOutput(res.stdout, res.stderr, res.exitCode, res.durationMs);
  }

  const visibleSource = stage.taskInfo.files.find(
    (f) => f.visible && f.name.endsWith('.py') && !f.name.endsWith('tests.py'),
  );
  const args = visibleSource
    ? [testsFile, path.join(project.taskDirPath, visibleSource.name)]
    : [testsFile];

  const res = await exec(py, args, { cwd: project.taskDirPath });
  const runnerErr = makeRunnerErrorResult(
    'Python',
    py,
    res,
    'Install Python 3 and ensure it is available on your PATH.',
  );
  if (runnerErr) return runnerErr;

  if (res.stdout.includes('#educational_plugin')) {
    return parseEducationalPluginOutput(res.stdout, res.durationMs);
  }

  const stderrDiag = analyzePythonStderr(res.stderr);
  if (stderrDiag.isError) {
    return {
      passed: false,
      status: 'Failed',
      message: stderrDiag.message ?? 'Python execution error',
      details: res.stderr.trim(),
      testResults: [],
      durationMs: res.durationMs,
    };
  }

  if (res.exitCode === 0) {
    return {
      passed: true,
      status: 'Solved',
      message: DEFAULT_CONGRATS,
      testResults: [{ name: path.basename(testsFile), passed: true }],
      durationMs: res.durationMs,
    };
  }

  return {
    passed: false,
    status: 'Failed',
    message: (res.stdout || res.stderr || 'Python test failed').trim(),
    details: `${res.stdout}\n${res.stderr}`.trim(),
    testResults: [{ name: path.basename(testsFile), passed: false, message: res.stdout.trim() }],
    durationMs: res.durationMs,
  };
}

export async function runJsEduTaskChecker(
  project: LoadedProject,
  _stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const cwd = fsSync.existsSync(path.join(project.taskDirPath, 'package.json'))
    ? project.taskDirPath
    : project.projectRoot;
  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const res = await exec(npxCmd, ['jest', '--json', '--runInBand'], { cwd });
  const runnerErr = makeRunnerErrorResult(
    'Node.js / npx',
    npxCmd,
    res,
    'Install Node.js and ensure npx is available on your PATH.',
  );
  if (runnerErr) return runnerErr;
  return parseJestJsonOutput(res.stdout, res.stderr, res.exitCode, res.durationMs);
}

export async function runGoEduTaskChecker(
  project: LoadedProject,
  _stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const res = await exec('go', ['test', '-v', '-json', './...'], { cwd: project.taskDirPath });
  const runnerErr = makeRunnerErrorResult(
    'Go',
    'go',
    res,
    'Install Go and ensure the go binary is on your PATH.',
  );
  if (runnerErr) return runnerErr;
  return parseGoTestJsonOutput(res.stdout, res.stderr, res.exitCode, res.durationMs);
}

export async function runRustEduTaskChecker(
  project: LoadedProject,
  _stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const cwd = fsSync.existsSync(path.join(project.taskDirPath, 'Cargo.toml'))
    ? project.taskDirPath
    : project.projectRoot;
  const res = await exec('cargo', ['test', '--color', 'never'], { cwd });
  const runnerErr = makeRunnerErrorResult(
    'Cargo',
    'cargo',
    res,
    'Install Rust/Cargo and ensure cargo is on your PATH.',
  );
  if (runnerErr) return runnerErr;
  return parseCargoTestOutput(res.stdout, res.stderr, res.exitCode, res.durationMs);
}

export async function runCppEduTaskChecker(
  project: LoadedProject,
  _stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const start = Date.now();
  const buildDir = path.join(project.projectRoot, 'cmake-build-hyperskill');
  const conf = await exec('cmake', ['-B', buildDir], { cwd: project.projectRoot });
  const confErr = makeRunnerErrorResult(
    'CMake',
    'cmake',
    conf,
    'Install CMake and ensure cmake is on your PATH.',
    Date.now() - start,
  );
  if (confErr) return confErr;
  if (conf.exitCode !== 0) {
    return {
      passed: false,
      status: 'Failed',
      message: 'CMake configure failed',
      details: (conf.stderr || conf.stdout).trim(),
      testResults: [],
      durationMs: Date.now() - start,
    };
  }
  const build = await exec('cmake', ['--build', buildDir], { cwd: project.projectRoot });
  if (build.exitCode !== 0) {
    return {
      passed: false,
      status: 'Failed',
      message: 'Compilation failed',
      details: (build.stderr || build.stdout).trim(),
      testResults: [],
      durationMs: Date.now() - start,
    };
  }
  const test = await exec('ctest', ['--test-dir', buildDir, '--output-on-failure'], {
    cwd: project.projectRoot,
  });
  const testErr = makeRunnerErrorResult(
    'CTest',
    'ctest',
    test,
    'Install CMake/CTest and ensure ctest is on your PATH.',
    Date.now() - start,
  );
  if (testErr) return testErr;
  return {
    passed: test.exitCode === 0,
    status: test.exitCode === 0 ? 'Solved' : 'Failed',
    message: test.exitCode === 0 ? DEFAULT_CONGRATS : (test.stdout || test.stderr || 'CTest failed').trim(),
    details: `${test.stdout}\n${test.stderr}`.trim() || undefined,
    testResults: [],
    durationMs: Date.now() - start,
  };
}

export async function runCSharpEduTaskChecker(
  project: LoadedProject,
  _stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const res = await exec('dotnet', ['test', '--nologo'], { cwd: project.taskDirPath });
  const runnerErr = makeRunnerErrorResult(
    '.NET SDK',
    'dotnet',
    res,
    'Install the .NET SDK and ensure dotnet is on your PATH.',
  );
  if (runnerErr) return runnerErr;
  return {
    passed: res.exitCode === 0,
    status: res.exitCode === 0 ? 'Solved' : 'Failed',
    message: res.exitCode === 0 ? DEFAULT_CONGRATS : (res.stdout || res.stderr || 'dotnet test failed').trim(),
    details: `${res.stdout}\n${res.stderr}`.trim() || undefined,
    testResults: [],
    durationMs: res.durationMs,
  };
}

export async function runPhpEduTaskChecker(
  project: LoadedProject,
  _stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const localBin = path.join(project.projectRoot, 'vendor', 'bin', 'phpunit');
  const cmd = fsSync.existsSync(localBin) ? localBin : 'phpunit';
  const res = await exec(cmd, [], { cwd: project.taskDirPath });
  const runnerErr = makeRunnerErrorResult(
    'PHPUnit',
    cmd,
    res,
    'Install PHPUnit via Composer or ensure phpunit is on your PATH.',
  );
  if (runnerErr) return runnerErr;
  const hasError = res.exitCode !== 0 || res.stdout.includes('ERRORS!') || res.stdout.includes('FAILURES!');
  return {
    passed: !hasError,
    status: !hasError ? 'Solved' : 'Failed',
    message: !hasError ? DEFAULT_CONGRATS : (res.stdout || res.stderr || 'PHPUnit failed').trim(),
    details: `${res.stdout}\n${res.stderr}`.trim() || undefined,
    testResults: [],
    durationMs: res.durationMs,
  };
}

/**
 * Exact OutputTaskChecker & DefaultCodeExecutor implementation (SPEC_API_AND_RUNNERS Section 5.10).
 */
export async function runOutputTaskChecker(
  project: LoadedProject,
  stage: LoadedStage,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const start = Date.now();
  const testDirs: string[] = [];

  const discoverOutputDirs = async (dir: string): Promise<void> => {
    if (!fsSync.existsSync(dir)) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    if (entries.some((e) => e.isFile() && e.name === 'output.txt')) {
      testDirs.push(dir);
    }
    for (const e of entries) {
      if (e.isDirectory() && e.name !== 'build' && e.name !== '.git') {
        await discoverOutputDirs(path.join(dir, e.name));
      }
    }
  };
  await discoverOutputDirs(project.taskDirPath);
  testDirs.sort();

  if (testDirs.length === 0) {
    return {
      passed: false,
      status: 'Failed',
      message: 'No output.txt test directories found for OutputTask',
      testResults: [],
      durationMs: Date.now() - start,
    };
  }

  const runnerSpec = resolveOutputTaskCommand(project, stage);
  if (!runnerSpec) {
    return {
      passed: false,
      status: 'Failed',
      message: `Cannot determine executable entry point for OutputTask (${project.languageSpec.displayName})`,
      testResults: [],
      durationMs: Date.now() - start,
    };
  }

  const testResults: TestCaseResult[] = [];
  for (const dir of testDirs) {
    const testName = path.relative(project.taskDirPath, dir) || 'output';
    const expected = (await fs.readFile(path.join(dir, 'output.txt'), 'utf8')).replace(/\r\n/g, '\n');
    const inputPath = path.join(dir, 'input.txt');
    const stdin = fsSync.existsSync(inputPath)
      ? `${await fs.readFile(inputPath, 'utf8')}\n`
      : undefined;

    const run = await exec(runnerSpec.command, runnerSpec.args, {
      cwd: runnerSpec.cwd,
      stdin,
      env: runnerSpec.env,
    });

    const runnerErr = makeRunnerErrorResult(
      project.languageSpec.displayName,
      runnerSpec.command,
      run,
      `Ensure "${runnerSpec.command}" is installed and available on your PATH.`,
      Date.now() - start,
    );
    if (runnerErr) return runnerErr;

    if (run.exitCode !== 0) {
      const msg = (run.stderr.trim() || run.stdout.trim() || `Process exited with code ${run.exitCode}`);
      testResults.push({ name: testName, passed: false, message: msg });
      return {
        passed: false,
        status: 'Failed',
        message: msg,
        details: msg,
        testResults,
        durationMs: Date.now() - start,
      };
    }

    const actual = run.stdout.length === 0 ? NO_OUTPUT_PLACEHOLDER : run.stdout.replace(/\r\n/g, '\n');
    if (actual !== expected) {
      testResults.push({
        name: testName,
        passed: false,
        message: 'Incorrect',
        expected,
        actual,
      });
      return {
        passed: false,
        status: 'Failed',
        message: 'Incorrect',
        details: `Expected:\n${expected}\nActual:\n${actual}`,
        expected,
        actual,
        testResults,
        durationMs: Date.now() - start,
      };
    }

    testResults.push({ name: testName, passed: true, durationMs: run.durationMs });
  }

  return {
    passed: true,
    status: 'Solved',
    message: DEFAULT_CONGRATS,
    testResults,
    durationMs: Date.now() - start,
  };
}

function resolveOutputTaskCommand(
  project: LoadedProject,
  stage: LoadedStage,
): { command: string; args: string[]; cwd: string; env?: Record<string, string | undefined> } | null {
  const lang = project.languageSpec.id;
  const visible = stage.taskInfo.files.find((f) => f.visible);
  const absFile = visible ? path.join(project.taskDirPath, visible.name) : null;

  if (lang === 'Python' && absFile) {
    return { command: resolvePythonExecutable(), args: [absFile], cwd: project.taskDirPath };
  }
  if (lang === 'JavaScript' && absFile) {
    return { command: 'node', args: [absFile], cwd: project.taskDirPath };
  }
  if (lang === 'Shell Script') {
    const shFile = absFile ?? path.join(project.taskDirPath, 'task.sh');
    return { command: 'bash', args: [shFile], cwd: project.taskDirPath };
  }
  if (lang === 'go' && absFile) {
    return { command: 'go', args: ['run', absFile], cwd: project.taskDirPath };
  }
  if ((lang === 'JAVA' || lang === 'kotlin' || lang === 'Scala') && absFile) {
    const taskDirName = path.basename(project.taskDirPath);
    const moduleName = getGradleModuleName(project.lessonDirName, taskDirName);
    const relSrc = visible!.name.replace(/^src\//, '').replace(/\.(java|kt|scala)$/, '').replace(/\//g, '.');
    return {
      command: resolveGradleExecutable(project.projectRoot),
      args: [
        `${moduleName}:run`,
        `-PmainClass=${relSrc}`,
        '-PeducationalRun=true',
        '--no-daemon',
        '--console=plain',
        '-q',
      ],
      cwd: project.projectRoot,
      env: buildJavaOptsEnv(),
    };
  }
  return null;
}

/**
 * Dispatches local task checking based on task type and programming language.
 */
export async function runLocalTaskCheck(
  project: LoadedProject,
  stageIndex: number = project.currentStageIndex,
  exec: CommandExecutor = defaultCommandExecutor,
): Promise<LocalCheckResult> {
  const stage = project.stages[stageIndex - 1];
  if (!stage) {
    throw new RangeError(`Stage ${stageIndex} not found`);
  }

  const type = stage.taskInfo.type;
  if (type === 'remote_edu' || type === 'code' || type === 'theory' || type === 'unsupported') {
    return {
      passed: false,
      status: 'Unchecked',
      message: `Task type "${type}" is evaluated remotely`,
      testResults: [],
      durationMs: 0,
      noLocalCheck: true,
    };
  }
  if (type === 'ide') {
    return {
      passed: true,
      status: 'Solved',
      message: DEFAULT_CONGRATS,
      testResults: [],
      durationMs: 0,
    };
  }
  if (type === 'output') {
    return runOutputTaskChecker(project, stage, exec);
  }
  if (type !== 'edu') {
    // Quiz task types are graded remotely
    return {
      passed: false,
      status: 'Unchecked',
      message: `Quiz task "${type}" is evaluated remotely`,
      testResults: [],
      durationMs: 0,
      noLocalCheck: true,
    };
  }

  const langId = project.languageSpec.id;
  switch (langId) {
    case 'JAVA':
    case 'kotlin':
    case 'Scala':
      return runGradleEduTaskChecker(project, stage, exec);
    case 'Python':
      return runPythonEduTaskChecker(project, stage, exec);
    case 'JavaScript':
      return runJsEduTaskChecker(project, stage, exec);
    case 'go':
      return runGoEduTaskChecker(project, stage, exec);
    case 'Rust':
      return runRustEduTaskChecker(project, stage, exec);
    case 'ObjectiveC':
      return runCppEduTaskChecker(project, stage, exec);
    case 'C#':
      return runCSharpEduTaskChecker(project, stage, exec);
    case 'PHP':
      return runPhpEduTaskChecker(project, stage, exec);
    case 'Shell Script':
      // ShellTaskCheckerProvider.getEduTaskChecker() explicitly returns null (Section 5.8)
      return {
        passed: false,
        status: 'Unchecked',
        message: 'Shell EduTask has no local checker; submit remotely or use OutputTask',
        testResults: [],
        durationMs: 0,
        noLocalCheck: true,
      };
    default:
      return {
        passed: false,
        status: 'Unchecked',
        message: `No local test runner implemented for language "${project.languageSpec.displayName}"`,
        testResults: [],
        durationMs: 0,
        noLocalCheck: true,
      };
  }
}
