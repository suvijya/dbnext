/**
 * A small in-memory stand-in for the `vscode` module, for unit tests of extension-host code:
 * `vi.mock('vscode', () => import('./vscodeFake'))`. Only what those tests reach is implemented;
 * `state` and the helpers at the bottom drive it.
 */

type Listener<T> = (e: T) => unknown;

export class Disposable {
  constructor(private readonly fn: () => void) {}
  dispose(): void {
    this.fn();
  }
}

export class EventEmitter<T = void> {
  private readonly listeners = new Set<Listener<T>>();
  readonly event = (listener: Listener<T>): Disposable => {
    this.listeners.add(listener);
    return new Disposable(() => this.listeners.delete(listener));
  };
  fire(e: T): void {
    for (const l of [...this.listeners]) l(e);
  }
  dispose(): void {
    this.listeners.clear();
  }
}

export class Uri {
  private constructor(
    readonly scheme: string,
    readonly path: string,
  ) {}
  static file(path: string): Uri {
    return new Uri('file', path.replace(/\\/g, '/'));
  }
  static joinPath(base: Uri, ...segments: string[]): Uri {
    return new Uri(base.scheme, [base.path.replace(/\/+$/, ''), ...segments].join('/'));
  }
  get fsPath(): string {
    return this.path;
  }
  toString(): string {
    return `${this.scheme}://${this.path}`;
  }
}

export class CancellationTokenSource {
  private readonly cancelled = new EventEmitter<void>();
  readonly token = { isCancellationRequested: false, onCancellationRequested: this.cancelled.event };
  cancel(): void {
    if (this.token.isCancellationRequested) return;
    this.token.isCancellationRequested = true;
    this.cancelled.fire();
  }
  dispose(): void {}
}

export const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 } as const;
export const UIKind = { Desktop: 1, Web: 2 } as const;
export const QuickPickItemKind = { Separator: -1, Default: 0 } as const;
export const ViewColumn = { Active: -1 } as const;

export interface FakeFolder {
  uri: Uri;
  name: string;
  index: number;
}

/** Test controls. */
export const state = {
  settings: new Map<string, unknown>(),
  trusted: true,
  folders: [] as FakeFolder[],
  extensions: new Map<string, unknown>(),
  /** Workspace files by path, read by `workspace.fs.readFile`. */
  files: new Map<string, Uint8Array>(),
  messages: [] as string[],
  contextKeys: new Map<string, unknown>(),
  commands: new Map<string, (...args: unknown[]) => unknown>(),
};

const configChanged = new EventEmitter<{ affectsConfiguration(section: string): boolean }>();
const foldersChanged = new EventEmitter<{ added: FakeFolder[]; removed: FakeFolder[] }>();
const trustGranted = new EventEmitter<void>();
const extensionsChanged = new EventEmitter<void>();

const folderOf = (path: string) => state.folders.find((f) => path.startsWith(`${f.uri.path}/`));

export const workspace = {
  get isTrusted(): boolean {
    return state.trusted;
  },
  name: 'shop',
  get workspaceFolders(): FakeFolder[] | undefined {
    return state.folders.length ? state.folders : undefined;
  },
  getConfiguration(section?: string) {
    return {
      get<T>(key: string, fallback?: T): T | undefined {
        const full = section ? `${section}.${key}` : key;
        return state.settings.has(full) ? (state.settings.get(full) as T) : fallback;
      },
    };
  },
  getWorkspaceFolder(uri: Uri): FakeFolder | undefined {
    return folderOf(uri.path);
  },
  asRelativePath(target: Uri | string, includeWorkspaceFolder?: boolean): string {
    const path = typeof target === 'string' ? target : target.path;
    const folder = folderOf(path);
    if (!folder) return path;
    const rel = path.slice(folder.uri.path.length + 1);
    return (includeWorkspaceFolder ?? true) && state.folders.length > 1 ? `${folder.name}/${rel}` : rel;
  },
  fs: {
    async readFile(uri: Uri): Promise<Uint8Array> {
      const bytes = state.files.get(uri.path);
      if (!bytes) throw new Error(`ENOENT: ${uri.path}`);
      return bytes;
    },
  },
  onDidChangeConfiguration: configChanged.event,
  onDidChangeWorkspaceFolders: foldersChanged.event,
  onDidGrantWorkspaceTrust: trustGranted.event,
};

const message = async (text: string): Promise<undefined> => {
  state.messages.push(text);
  return undefined;
};

export const window = {
  showInformationMessage: message,
  showWarningMessage: message,
  showErrorMessage: message,
  showQuickPick: async (): Promise<undefined> => undefined,
  withProgress: async <R>(_options: unknown, task: (progress: { report(value: unknown): void }, token: CancellationTokenSource['token']) => Promise<R>): Promise<R> =>
    task({ report() {} }, new CancellationTokenSource().token),
};

export const extensions = {
  getExtension: (id: string): unknown => state.extensions.get(id),
  onDidChange: extensionsChanged.event,
};

export const commands = {
  registerCommand(id: string, fn: (...args: unknown[]) => unknown): Disposable {
    state.commands.set(id, fn);
    return new Disposable(() => state.commands.delete(id));
  },
  async executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
    if (id === 'setContext') state.contextKeys.set(String(args[0]), args[1]);
    return state.commands.get(id)?.(...args);
  },
};

export const env = { uiKind: UIKind.Desktop as number, clipboard: { writeText: async (_text: string): Promise<void> => {} } };

/** The VS Code 1.101+ MCP API: tests install `registerMcpServerDefinitionProvider` to simulate it. */
export const lm: { registerMcpServerDefinitionProvider?: (id: string, provider: unknown) => Disposable } = {};

export class McpStdioServerDefinition {
  constructor(
    readonly label: string,
    readonly command: string,
    readonly args?: string[],
    readonly env?: Record<string, string | number | null>,
    readonly version?: string,
  ) {}
}

// ── helpers ──

/** Changes a setting (full key, `undefined` removes it) and fires `onDidChangeConfiguration`. */
export function setSetting(key: string, value: unknown): void {
  if (value === undefined) state.settings.delete(key);
  else state.settings.set(key, value);
  configChanged.fire({ affectsConfiguration: (section) => key === section || key.startsWith(`${section}.`) });
}

/** Replaces the workspace folders and fires `onDidChangeWorkspaceFolders`. */
export function setFolders(paths: string[]): void {
  const removed = state.folders;
  state.folders = paths.map((p, index) => ({ uri: Uri.file(p), name: p.split('/').filter(Boolean).pop() ?? p, index }));
  foldersChanged.fire({ added: state.folders, removed });
}

export function reset(): void {
  state.settings.clear();
  state.trusted = true;
  state.folders = [];
  state.extensions.clear();
  state.files.clear();
  state.messages.length = 0;
  state.contextKeys.clear();
  state.commands.clear();
  delete lm.registerMcpServerDefinitionProvider;
  configChanged.dispose();
  foldersChanged.dispose();
  trustGranted.dispose();
  extensionsChanged.dispose();
}
