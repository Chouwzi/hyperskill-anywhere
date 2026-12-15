import * as path from 'node:path';
import type * as vscode from 'vscode';

export interface MockUri {
  scheme: string;
  authority: string;
  path: string;
  query: string;
  fragment: string;
  fsPath: string;
  toString(): string;
}

export class MockEventEmitter<T> {
  private readonly listeners: Array<(e: T) => unknown> = [];
  readonly event = (listener: (e: T) => unknown): { dispose(): void } => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        const idx = this.listeners.indexOf(listener);
        if (idx >= 0) this.listeners.splice(idx, 1);
      },
    };
  };

  fire(data: T): void {
    for (const l of [...this.listeners]) {
      l(data);
    }
  }

  dispose(): void {
    this.listeners.length = 0;
  }
}

export class MockThemeIcon {
  constructor(
    public readonly id: string,
    public readonly color?: MockThemeColor,
  ) {}
}

export class MockThemeColor {
  constructor(public readonly id: string) {}
}

export class MockMarkdownString {
  public isTrusted = false;
  constructor(public value = '') {}
}

export class MockTreeItem {
  public description?: string;
  public tooltip?: string | MockMarkdownString;
  public iconPath?: MockThemeIcon;
  public contextValue?: string;
  public command?: { command: string; title: string; arguments?: unknown[] };
  constructor(
    public label: string,
    public collapsibleState: number = 0,
  ) {}
}

export class MockRange {
  constructor(
    public startLine: number,
    public startCharacter: number,
    public endLine: number,
    public endCharacter: number,
  ) {}
}

export class MockDiagnostic {
  public source?: string;
  public code?: string | number;
  constructor(
    public range: MockRange,
    public message: string,
    public severity: number = 0,
  ) {}
}

function makeUri(parts: {
  scheme: string;
  authority?: string;
  path: string;
  query?: string;
  fragment?: string;
  fsPath?: string;
}): MockUri {
  const authority = parts.authority ?? '';
  const query = parts.query ?? '';
  const fragment = parts.fragment ?? '';
  const fsPath = parts.fsPath ?? parts.path;
  return {
    scheme: parts.scheme,
    authority,
    path: parts.path,
    query,
    fragment,
    fsPath,
    toString(): string {
      const q = query ? `?${query}` : '';
      const f = fragment ? `#${fragment}` : '';
      return `${parts.scheme}:${authority ? `//${authority}` : ''}${parts.path}${q}${f}`;
    },
  };
}

export interface MockWebviewPanelHandle {
  title: string;
  webview: {
    html: string;
    onDidReceiveMessage: (listener: (e: unknown) => unknown) => { dispose(): void };
    postMessage: (msg: unknown) => Promise<boolean>;
  };
  reveal: () => void;
  onDidDispose: (listener: (e: void) => unknown) => { dispose(): void };
  dispose: () => void;
  fireMessage: (msg: unknown) => void;
}

export interface MockVsCodeHarness {
  vscode: typeof vscode;
  registeredCommands: Map<string, (...args: unknown[]) => unknown>;
  executedCommands: Array<{ command: string; args: unknown[] }>;
  registeredTreeProviders: Map<string, unknown>;
  registeredContentProviders: Map<string, unknown>;
  uriHandlers: Array<{ handleUri(uri: MockUri): unknown }>;
  webviewPanels: MockWebviewPanelHandle[];
  diagnosticsMap: Map<string, MockDiagnostic[]>;
  infoMessages: string[];
  infoMessageCalls: Array<{ message: string; items: string[] }>;
  warningMessages: string[];
  errorMessages: string[];
  outputLines: string[];
  statusBarText: () => string;
  configValues: Record<string, unknown>;
  nextQuickPickIndex: number | null;
  nextInfoResponse: string | undefined;
  nextWarningResponse: string | undefined;
  nextInputBoxValue: string | undefined;
  nextOpenDialogPaths: string[] | undefined;
  fireDidSave: (fsPath: string) => void;
  setWorkspaceFolders: (paths: string[]) => void;
}

export function createMockVsCode(initialWorkspacePaths: string[] = []): MockVsCodeHarness {
  const registeredCommands = new Map<string, (...args: unknown[]) => unknown>();
  const executedCommands: Array<{ command: string; args: unknown[] }> = [];
  const registeredTreeProviders = new Map<string, unknown>();
  const registeredContentProviders = new Map<string, unknown>();
  const uriHandlers: Array<{ handleUri(uri: MockUri): unknown }> = [];
  const webviewPanels: MockWebviewPanelHandle[] = [];
  const diagnosticsMap = new Map<string, MockDiagnostic[]>();
  const infoMessages: string[] = [];
  const infoMessageCalls: Array<{ message: string; items: string[] }> = [];
  const warningMessages: string[] = [];
  const errorMessages: string[] = [];
  const outputLines: string[] = [];
  const configValues: Record<string, unknown> = {
    autoSaveSnapshot: true,
    autoSubmitOnPass: false,
    defaultConflictStrategy: 'prompt',
    historyPageSize: 25,
  };

  const didSaveEmitter = new MockEventEmitter<{ uri: MockUri }>();
  const didChangeFoldersEmitter = new MockEventEmitter<void>();

  let currentStatusBarText = '';
  let workspaceFolders = initialWorkspacePaths.map((p, idx) => ({
    uri: makeUri({ scheme: 'file', path: p.replace(/\\/g, '/'), fsPath: path.resolve(p) }),
    name: path.basename(p),
    index: idx,
  }));

  const harness: MockVsCodeHarness = {
    vscode: null as unknown as typeof vscode,
    registeredCommands,
    executedCommands,
    registeredTreeProviders,
    registeredContentProviders,
    uriHandlers,
    webviewPanels,
    diagnosticsMap,
    infoMessages,
    infoMessageCalls,
    warningMessages,
    errorMessages,
    outputLines,
    statusBarText: () => currentStatusBarText,
    configValues,
    nextQuickPickIndex: 0,
    nextInfoResponse: undefined,
    nextWarningResponse: undefined,
    nextInputBoxValue: undefined,
    nextOpenDialogPaths: undefined,
    fireDidSave: (fsPath: string) => {
      didSaveEmitter.fire({
        uri: makeUri({ scheme: 'file', path: fsPath.replace(/\\/g, '/'), fsPath: path.resolve(fsPath) }),
      });
    },
    setWorkspaceFolders: (paths: string[]) => {
      workspaceFolders = paths.map((p, idx) => ({
        uri: makeUri({ scheme: 'file', path: p.replace(/\\/g, '/'), fsPath: path.resolve(p) }),
        name: path.basename(p),
        index: idx,
      }));
      didChangeFoldersEmitter.fire();
    },
  };

  const mockVsCode = {
    EventEmitter: MockEventEmitter,
    TreeItem: MockTreeItem,
    ThemeIcon: MockThemeIcon,
    ThemeColor: MockThemeColor,
    MarkdownString: MockMarkdownString,
    Range: MockRange,
    Diagnostic: MockDiagnostic,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2 },
    ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
    Uri: {
      file(fsPath: string): MockUri {
        return makeUri({
          scheme: 'file',
          path: fsPath.replace(/\\/g, '/'),
          fsPath: path.resolve(fsPath),
        });
      },
      parse(raw: string): MockUri {
        const parsed = new URL(raw);
        return makeUri({
          scheme: parsed.protocol.replace(/:$/, ''),
          authority: parsed.host,
          path: parsed.pathname,
          query: parsed.search.replace(/^\?/, ''),
          fragment: parsed.hash.replace(/^#/, ''),
          fsPath: parsed.pathname,
        });
      },
    },
    window: {
      activeTextEditor: undefined,
      createOutputChannel(_name: string) {
        return {
          appendLine(line: string) {
            outputLines.push(line);
          },
          show() {},
          dispose() {},
        };
      },
      createStatusBarItem() {
        const item = {
          text: '',
          tooltip: '',
          command: '',
          show() {
            currentStatusBarText = item.text;
          },
          hide() {},
          dispose() {},
        };
        return item;
      },
      registerTreeDataProvider(viewId: string, provider: unknown) {
        registeredTreeProviders.set(viewId, provider);
        return { dispose() { registeredTreeProviders.delete(viewId); } };
      },
      registerUriHandler(handler: { handleUri(uri: MockUri): unknown }) {
        uriHandlers.push(handler);
        return { dispose() {} };
      },
      createWebviewPanel(_viewType: string, title: string) {
        const msgEmitter = new MockEventEmitter<unknown>();
        const disposeEmitter = new MockEventEmitter<void>();
        const handle: MockWebviewPanelHandle = {
          title,
          webview: {
            html: '',
            onDidReceiveMessage: msgEmitter.event,
            postMessage: async () => true,
          },
          reveal() {},
          onDidDispose: disposeEmitter.event,
          dispose() {
            disposeEmitter.fire();
          },
          fireMessage(msg: unknown) {
            msgEmitter.fire(msg);
          },
        };
        webviewPanels.push(handle);
        return handle;
      },
      showInformationMessage(msg: string, ...rawArgs: unknown[]) {
        infoMessages.push(msg);
        const items = rawArgs.filter((x): x is string => typeof x === 'string');
        infoMessageCalls.push({ message: msg, items });
        return Promise.resolve(harness.nextInfoResponse);
      },
      showWarningMessage(msg: string) {
        warningMessages.push(msg);
        return Promise.resolve(harness.nextWarningResponse);
      },
      showErrorMessage(msg: string) {
        errorMessages.push(msg);
        return Promise.resolve(undefined);
      },
      showQuickPick<T>(items: T[]) {
        if (harness.nextQuickPickIndex === null || items.length === 0) {
          return Promise.resolve(undefined);
        }
        return Promise.resolve(items[Math.min(harness.nextQuickPickIndex, items.length - 1)]);
      },
      showInputBox() {
        return Promise.resolve(harness.nextInputBoxValue);
      },
      showOpenDialog() {
        if (!harness.nextOpenDialogPaths || harness.nextOpenDialogPaths.length === 0) {
          return Promise.resolve(undefined);
        }
        return Promise.resolve(
          harness.nextOpenDialogPaths.map((p) =>
            makeUri({
              scheme: 'file',
              path: p.replace(/\\/g, '/'),
              fsPath: path.resolve(p),
            }),
          ),
        );
      },
      withProgress<T>(_opts: unknown, task: (progress: unknown, token: unknown) => Promise<T>) {
        return task(
          { report() {} },
          { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) },
        );
      },
      showTextDocument: async (doc: unknown) => doc,
    },
    workspace: {
      get workspaceFolders() {
        return workspaceFolders;
      },
      textDocuments: [] as unknown[],
      getConfiguration(_section?: string) {
        return {
          get<T>(key: string, defaultValue?: T): T {
            return (key in configValues ? configValues[key] : defaultValue) as T;
          },
        };
      },
      registerTextDocumentContentProvider(scheme: string, provider: unknown) {
        registeredContentProviders.set(scheme, provider);
        return { dispose() { registeredContentProviders.delete(scheme); } };
      },
      onDidSaveTextDocument: didSaveEmitter.event,
      onDidChangeWorkspaceFolders: didChangeFoldersEmitter.event,
      openTextDocument: async (uri: MockUri) => ({ uri }),
    },
    commands: {
      registerCommand(id: string, handler: (...args: unknown[]) => unknown) {
        registeredCommands.set(id, handler);
        return { dispose() { registeredCommands.delete(id); } };
      },
      executeCommand: async (command: string, ...args: unknown[]) => {
        executedCommands.push({ command, args });
        const fn = registeredCommands.get(command);
        if (fn) {
          return fn(...args);
        }
        return undefined;
      },
    },
    languages: {
      createDiagnosticCollection(_name: string) {
        return {
          clear() {
            diagnosticsMap.clear();
          },
          set(uri: MockUri, diags: MockDiagnostic[]) {
            diagnosticsMap.set(uri.fsPath, diags);
          },
          delete(uri: MockUri) {
            diagnosticsMap.delete(uri.fsPath);
          },
          dispose() {
            diagnosticsMap.clear();
          },
        };
      },
    },
    env: {
      openExternal: async () => true,
      clipboard: {
        writeText: async () => undefined,
      },
    },
  };

  harness.vscode = mockVsCode as unknown as typeof vscode;
  return harness;
}
