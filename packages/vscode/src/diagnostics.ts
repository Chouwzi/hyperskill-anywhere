import * as fs from 'node:fs';
import * as path from 'node:path';
import type * as vscode from 'vscode';

export type DiagnosticSeverityName = 'error' | 'warning';

export interface ParsedCompilerDiagnostic {
  /** Raw file path string as printed by the compiler */
  rawFilePath: string;
  /** Resolved absolute filesystem path (when base dirs are provided) */
  filePath: string;
  /** 0-based line number */
  line: number;
  /** 0-based column number */
  column: number;
  severity: DiagnosticSeverityName;
  message: string;
  source: string;
  code?: string;
}

export interface ParseDiagnosticsOptions {
  taskDirPath?: string;
  projectRoot?: string;
}

const KNOWN_SOURCE_EXTENSIONS = new Set([
  '.java',
  '.kt',
  '.kts',
  '.scala',
  '.rs',
  '.go',
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.cxx',
  '.hpp',
  '.hh',
  '.cs',
  '.php',
  '.sh',
]);

function normalizeFileUri(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('file://')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    let p = decodeURIComponent(parsed.pathname);
    // Windows file:///C:/foo -> C:/foo
    if (/^\/[a-zA-Z]:\//.test(p)) {
      p = p.slice(1);
    }
    return p;
  } catch {
    return trimmed.replace(/^file:\/\/\/?/, '');
  }
}

export function resolveDiagnosticFilePath(
  rawFilePath: string,
  options: ParseDiagnosticsOptions = {},
): string {
  const cleaned = normalizeFileUri(rawFilePath).replace(/^["']|["']$/g, '').trim();
  if (!cleaned) return cleaned;

  // Already absolute (Windows drive letter or POSIX leading slash)
  if (/^[a-zA-Z]:[\\/]/.test(cleaned) || cleaned.startsWith('/')) {
    return path.normalize(cleaned);
  }

  const stripped = cleaned.replace(/^\.[\\/]/, '');
  if (options.taskDirPath) {
    const underTask = path.resolve(options.taskDirPath, stripped);
    if (fs.existsSync(underTask)) return underTask;
  }
  if (options.projectRoot) {
    const underRoot = path.resolve(options.projectRoot, stripped);
    if (fs.existsSync(underRoot)) return underRoot;
  }
  if (options.taskDirPath) {
    return path.resolve(options.taskDirPath, stripped);
  }
  if (options.projectRoot) {
    return path.resolve(options.projectRoot, stripped);
  }
  return cleaned;
}

function hasSourceExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return KNOWN_SOURCE_EXTENSIONS.has(ext);
}

function toZeroBased(n: string | number | undefined): number {
  const parsed = typeof n === 'number' ? n : Number.parseInt(String(n ?? '1'), 10);
  if (!Number.isFinite(parsed) || parsed <= 1) return 0;
  return parsed - 1;
}

/**
 * Parses compilation errors and warnings from Java, Kotlin, Rust, Go, Python,
 * TypeScript/JavaScript, and C/C++ build/test outputs into structured diagnostics.
 */
export function parseCompilerDiagnostics(
  output: string,
  options: ParseDiagnosticsOptions = {},
): ParsedCompilerDiagnostic[] {
  if (!output || !output.trim()) return [];

  const lines = output.replace(/\r\n/g, '\n').split('\n');
  const results: ParsedCompilerDiagnostic[] = [];
  const seen = new Set<string>();

  const pushUnique = (entry: Omit<ParsedCompilerDiagnostic, 'filePath'>): void => {
    const cleanRaw = normalizeFileUri(entry.rawFilePath).trim();
    if (!cleanRaw || !hasSourceExtension(cleanRaw)) return;
    const resolved = resolveDiagnosticFilePath(cleanRaw, options);
    const key = `${resolved.toLowerCase()}:${entry.line}:${entry.column}:${entry.severity}:${entry.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      ...entry,
      rawFilePath: cleanRaw,
      filePath: resolved,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;

    // 1. Rust (rustc / cargo):
    //    error[E0425]: cannot find value `x` in this scope
    //     --> src/main.rs:10:5
    const rustHeader = trimmed.match(/^(error|warning)(?:\[([A-Z]\d+)\])?:\s+(.+)$/);
    if (rustHeader && i + 1 < lines.length) {
      let locLineIdx = -1;
      for (let look = i + 1; look <= Math.min(i + 3, lines.length - 1); look++) {
        if (/^\s*-->\s+/.test(lines[look])) {
          locLineIdx = look;
          break;
        }
      }
      if (locLineIdx !== -1) {
        const locMatch = lines[locLineIdx].match(/^\s*-->\s+(.+?):(\d+):(\d+)\s*$/);
        if (locMatch) {
          pushUnique({
            rawFilePath: locMatch[1],
            line: toZeroBased(locMatch[2]),
            column: toZeroBased(locMatch[3]),
            severity: rustHeader[1] === 'warning' ? 'warning' : 'error',
            message: rustHeader[3].trim(),
            source: 'rustc',
            code: rustHeader[2],
          });
          i = locLineIdx;
          continue;
        }
      }
    }

    // 2. Kotlin (kotlinc):
    //    e: file:///path/Main.kt:12:5 Unresolved reference: foo
    //    e: src/Main.kt: (12, 5): Unresolved reference: foo
    const kotlinUri = trimmed.match(/^([ew]):\s+(file:\/\/\S+?|\S+\.kts?):(\d+):(\d+)\s*:?\s*(.+)$/);
    if (kotlinUri) {
      pushUnique({
        rawFilePath: kotlinUri[2],
        line: toZeroBased(kotlinUri[3]),
        column: toZeroBased(kotlinUri[4]),
        severity: kotlinUri[1] === 'w' ? 'warning' : 'error',
        message: kotlinUri[5].trim(),
        source: 'kotlinc',
      });
      continue;
    }
    const kotlinParen = trimmed.match(/^([ew]):\s+(.+?\.kts?):\s*\((\d+),\s*(\d+)\):\s*(.+)$/);
    if (kotlinParen) {
      pushUnique({
        rawFilePath: kotlinParen[2],
        line: toZeroBased(kotlinParen[3]),
        column: toZeroBased(kotlinParen[4]),
        severity: kotlinParen[1] === 'w' ? 'warning' : 'error',
        message: kotlinParen[5].trim(),
        source: 'kotlinc',
      });
      continue;
    }

    // 3. TypeScript (tsc) & MSVC C/C++:
    //    src/index.ts(10,5): error TS2304: Cannot find name 'foo'.
    //    src/index.ts:10:5 - error TS2304: Cannot find name 'foo'.
    //    src\main.cpp(20): error C2065: 'x': undeclared identifier
    const tscParen = trimmed.match(
      /^(.+?)\((\d+)(?:,(\d+))?\):\s*(error|warning)\s+([A-Z]+\d+)?\s*:\s*(.+)$/,
    );
    if (tscParen) {
      const code = tscParen[5];
      pushUnique({
        rawFilePath: tscParen[1],
        line: toZeroBased(tscParen[2]),
        column: toZeroBased(tscParen[3] ?? '1'),
        severity: tscParen[4] === 'warning' ? 'warning' : 'error',
        message: tscParen[6].trim(),
        source: code?.startsWith('TS') ? 'tsc' : 'compiler',
        code,
      });
      continue;
    }

    const tscColon = trimmed.match(
      /^(.+?):(\d+):(\d+)\s+-\s+(error|warning)\s+(TS\d+):\s*(.+)$/,
    );
    if (tscColon) {
      pushUnique({
        rawFilePath: tscColon[1],
        line: toZeroBased(tscColon[2]),
        column: toZeroBased(tscColon[3]),
        severity: tscColon[4] === 'warning' ? 'warning' : 'error',
        message: tscColon[6].trim(),
        source: 'tsc',
        code: tscColon[5],
      });
      continue;
    }

    // 4. Python traceback / SyntaxError / IndentationError:
    //    File "src/app.py", line 14
    const pyFile = trimmed.match(/^File\s+"(.+?\.py)",\s+line\s+(\d+)/);
    if (pyFile) {
      let msg = 'Python error';
      let col = 0;
      for (let look = i + 1; look <= Math.min(i + 5, lines.length - 1); look++) {
        const nextLine = lines[look];
        const caret = nextLine.match(/^(\s*)\^/);
        if (caret) {
          col = caret[1].length;
          continue;
        }
        const errMatch = nextLine.trim().match(
          /^((?:Syntax|Indentation|Tab|Name|Type|Value|Import|ModuleNotFound|Attribute|Runtime|ZeroDivision|Index|Key|Assertion)Error):\s*(.*)$/,
        );
        if (errMatch) {
          msg = errMatch[2] ? `${errMatch[1]}: ${errMatch[2]}` : errMatch[1];
          break;
        }
      }
      pushUnique({
        rawFilePath: pyFile[1],
        line: toZeroBased(pyFile[2]),
        column: col,
        severity: 'error',
        message: msg,
        source: 'python',
      });
      continue;
    }

    // 5. Java (javac / Gradle) and C/C++ (gcc / clang):
    //    /abs/src/Main.java:42: error: ';' expected
    //    C:\proj\src\Main.java:42:12: error: cannot find symbol
    //    src/main.cpp:20:10: fatal error: missing.h: No such file or directory
    const javacOrGcc = trimmed.match(
      /^((?:[a-zA-Z]:[\\/]|\/|\.?[\\/])?[^:\r\n]+?\.[a-zA-Z0-9]+):(\d+)(?::(\d+))?:\s*(fatal error|error|warning):\s*(.+)$/,
    );
    if (javacOrGcc) {
      const rawPath = javacOrGcc[1];
      const ext = path.extname(rawPath).toLowerCase();
      const source = ext === '.java' ? 'javac' : ext === '.kt' ? 'kotlinc' : 'cc';
      pushUnique({
        rawFilePath: rawPath,
        line: toZeroBased(javacOrGcc[2]),
        column: toZeroBased(javacOrGcc[3] ?? '1'),
        severity: javacOrGcc[4] === 'warning' ? 'warning' : 'error',
        message: javacOrGcc[5].trim(),
        source,
      });
      continue;
    }

    // 6. Go (go build / go test):
    //    ./main.go:15:2: undefined: bar
    //    pkg/foo.go:8: syntax error: unexpected newline
    const goErr = trimmed.match(
      /^((?:[a-zA-Z]:[\\/]|\/|\.?[\\/])?[^:\r\n]+?\.go):(\d+)(?::(\d+))?:\s+(.+)$/,
    );
    if (goErr) {
      pushUnique({
        rawFilePath: goErr[1],
        line: toZeroBased(goErr[2]),
        column: toZeroBased(goErr[3] ?? '1'),
        severity: 'error',
        message: goErr[4].trim(),
        source: 'go',
      });
      continue;
    }

    // 7. Node / Jest SyntaxError location:
    //    src/app.js:12  followed within 4 lines by SyntaxError: ...
    const jsLoc = trimmed.match(/^((?:[a-zA-Z]:[\\/]|\/|\.?[\\/])?[^:\r\n]+?\.(?:[cm]?js|jsx|ts|tsx)):(\d+)(?::(\d+))?$/);
    if (jsLoc) {
      for (let look = i + 1; look <= Math.min(i + 5, lines.length - 1); look++) {
        const errMatch = lines[look].trim().match(/^((?:Syntax|Reference|Type)Error):\s*(.+)$/);
        if (errMatch) {
          pushUnique({
            rawFilePath: jsLoc[1],
            line: toZeroBased(jsLoc[2]),
            column: toZeroBased(jsLoc[3] ?? '1'),
            severity: 'error',
            message: `${errMatch[1]}: ${errMatch[2]}`,
            source: 'node',
          });
          break;
        }
      }
    }
  }

  return results;
}

/**
 * Populates a VS Code DiagnosticCollection from parsed compiler output.
 */
export function applyCompilerDiagnostics(
  vscodeApi: typeof vscode,
  collection: vscode.DiagnosticCollection,
  rawOutput: string,
  options: ParseDiagnosticsOptions = {},
): ParsedCompilerDiagnostic[] {
  collection.clear();
  const parsed = parseCompilerDiagnostics(rawOutput, options);
  if (parsed.length === 0) return [];

  const grouped = new Map<string, vscode.Diagnostic[]>();
  for (const item of parsed) {
    const range = new vscodeApi.Range(item.line, item.column, item.line, item.column + 1);
    const severity =
      item.severity === 'warning'
        ? vscodeApi.DiagnosticSeverity.Warning
        : vscodeApi.DiagnosticSeverity.Error;
    const diag = new vscodeApi.Diagnostic(range, item.message, severity);
    diag.source = `hyperskill (${item.source})`;
    if (item.code) {
      diag.code = item.code;
    }
    const list = grouped.get(item.filePath) ?? [];
    list.push(diag);
    grouped.set(item.filePath, list);
  }

  for (const [filePath, diags] of grouped) {
    collection.set(vscodeApi.Uri.file(filePath), diags);
  }

  return parsed;
}
