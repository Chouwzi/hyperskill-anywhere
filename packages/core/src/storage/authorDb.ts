import * as fs from 'node:fs';
import * as path from 'node:path';

interface NodeSqliteDatabaseSync {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
    run(...params: unknown[]): unknown;
  };
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => NodeSqliteDatabaseSync;
}

let cachedSqliteLoader: Promise<NodeSqliteModule | null> | null = null;

/**
 * Dynamically loads built-in `node:sqlite` (Node >= 22.5) without triggering bundler or
 * TypeScript CommonJS compile-time errors on older Node / Termux builds.
 */
async function loadNodeSqlite(): Promise<NodeSqliteModule | null> {
  if (!cachedSqliteLoader) {
    cachedSqliteLoader = (async () => {
      try {
        // Use indirect dynamic import so tsc/CJS never rewrites it into a hard top-level require
        const dynamicImport = new Function('specifier', 'return import(specifier)') as (
          s: string,
        ) => Promise<unknown>;
        const mod = (await dynamicImport('node:sqlite')) as Partial<NodeSqliteModule>;
        if (typeof mod?.DatabaseSync === 'function') {
          return mod as NodeSqliteModule;
        }
        return null;
      } catch {
        return null;
      }
    })();
  }
  return cachedSqliteLoader;
}

/**
 * Reader/writer for IntelliJ's YAML v5 `.idea/.author_contents_storage_db` SQLite store.
 * Falls back gracefully when `node:sqlite` is unavailable (e.g., Node 20 or minimal Termux builds).
 */
export class AuthorContentsStorage {
  readonly dbPath: string;
  private readonly memoryFallback = new Map<string, Buffer>();

  constructor(projectRoot: string) {
    this.dbPath = path.join(projectRoot, '.idea', '.author_contents_storage_db');
  }

  async isSqliteAvailable(): Promise<boolean> {
    return (await loadNodeSqlite()) !== null;
  }

  existsOnDisk(): boolean {
    return fs.existsSync(this.dbPath);
  }

  async getBytes(key: string): Promise<Buffer | null> {
    if (this.memoryFallback.has(key)) {
      return this.memoryFallback.get(key)!;
    }
    if (!fs.existsSync(this.dbPath)) {
      return null;
    }
    const sqlite = await loadNodeSqlite();
    if (!sqlite) {
      return null;
    }
    let db: NodeSqliteDatabaseSync | null = null;
    try {
      db = new sqlite.DatabaseSync(this.dbPath, { readOnly: true });
      const row = db.prepare('SELECT value FROM Contents WHERE key = ?').get(key);
      if (!row || row.value == null) return null;
      if (row.value instanceof Uint8Array) {
        return Buffer.from(row.value);
      }
      if (typeof row.value === 'string') {
        return Buffer.from(row.value, 'utf8');
      }
      return null;
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  async getText(key: string): Promise<string | null> {
    const buf = await this.getBytes(key);
    return buf ? buf.toString('utf8') : null;
  }

  async getPrefixMap(prefix: string): Promise<Map<string, Buffer>> {
    const result = new Map<string, Buffer>();
    for (const [k, v] of this.memoryFallback) {
      if (k.startsWith(prefix)) {
        result.set(k.slice(prefix.length), v);
      }
    }
    if (!fs.existsSync(this.dbPath)) {
      return result;
    }
    const sqlite = await loadNodeSqlite();
    if (!sqlite) {
      return result;
    }
    let db: NodeSqliteDatabaseSync | null = null;
    try {
      db = new sqlite.DatabaseSync(this.dbPath, { readOnly: true });
      const rows = db
        .prepare('SELECT key, value FROM Contents WHERE key LIKE ?')
        .all(`${prefix}%`);
      for (const row of rows) {
        if (typeof row.key !== 'string' || row.value == null) continue;
        if (!row.key.startsWith(prefix)) continue;
        const rel = row.key.slice(prefix.length);
        const buf =
          row.value instanceof Uint8Array
            ? Buffer.from(row.value)
            : Buffer.from(String(row.value), 'utf8');
        result.set(rel, buf);
      }
    } catch {
      // Return fallback entries if DB is locked/unreadable
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore
      }
    }
    return result;
  }

  async setEntries(entries: Map<string, Buffer | string>): Promise<boolean> {
    for (const [key, val] of entries) {
      this.memoryFallback.set(key, typeof val === 'string' ? Buffer.from(val, 'utf8') : val);
    }
    const sqlite = await loadNodeSqlite();
    if (!sqlite) {
      return false;
    }
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    let db: NodeSqliteDatabaseSync | null = null;
    try {
      db = new sqlite.DatabaseSync(this.dbPath);
      db.exec('CREATE TABLE IF NOT EXISTS Contents (key TEXT PRIMARY KEY, value BLOB);');
      const stmt = db.prepare('INSERT OR REPLACE INTO Contents (key, value) VALUES (?, ?)');
      for (const [key, val] of entries) {
        const buf = typeof val === 'string' ? Buffer.from(val, 'utf8') : val;
        stmt.run(key, buf);
      }
      return true;
    } catch {
      return false;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore
      }
    }
  }
}
