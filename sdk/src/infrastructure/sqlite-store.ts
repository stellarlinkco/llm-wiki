import type {
  BundleAuditEntry,
  BundleCommit,
  BundleCommitResult,
  BundleDocument,
  BundleSnapshot,
  BundleStore,
} from "../domain/types.js";
import { RevisionConflictError } from "../domain/errors.js";
import { validateBundlePath } from "./bundle-path.js";
import { exportRelationalRows, preflightCanonicalRows, preflightProjectionRows } from "./relational-export.js";

const DEFAULT_TABLE = "okf_documents";
const SAFE_IDENTIFIER_PART = /^[A-Za-z_][A-Za-z0-9_]*$/;

function quoteTableIdentifier(tableName: string): string {
  const parts = tableName.split(".");
  if (parts.length === 0 || parts.length > 2 || parts.some((part) => !SAFE_IDENTIFIER_PART.test(part))) {
    throw new Error(
      `Unsafe SQLite table identifier '${tableName}'. Use an identifier such as '${DEFAULT_TABLE}' or 'main.${DEFAULT_TABLE}'.`,
    );
  }
  return parts.map((part) => `"${part}"`).join(".");
}

interface SqliteDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
}

/** SQLite-backed {@link BundleStore} using `better-sqlite3`. */
export class SqliteBundleStore implements BundleStore {
  private readonly table: string;
  private readonly stateTable: string;
  private readonly projectionTable: string;

  constructor(
    private readonly db: SqliteDatabase,
    readonly root: string,
    tableName?: string,
  ) {
    const table = tableName ?? DEFAULT_TABLE;
    this.table = quoteTableIdentifier(table);
    this.stateTable = quoteTableIdentifier(`${table}_state`);
    this.projectionTable = quoteTableIdentifier(`${table}_projections`);
  }

  init(): Promise<void> {
    return promiseFromSync(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS ${this.table} (
          bundle_id TEXT NOT NULL,
          path TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (bundle_id, path)
        );
        CREATE TABLE IF NOT EXISTS ${this.stateTable} (
          bundle_id TEXT PRIMARY KEY,
          revision INTEGER NOT NULL,
          index_pending INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS ${this.projectionTable} (
          bundle_id TEXT NOT NULL,
          path TEXT NOT NULL,
          content TEXT NOT NULL,
          PRIMARY KEY (bundle_id, path)
        );
      `);
      this.db
        .prepare(`INSERT OR IGNORE INTO ${this.stateTable} (bundle_id, revision, index_pending) VALUES (?, 0, 0)`)
        .run(this.root);
    });
  }

  read(bundleRelPath: string): Promise<string> {
    return promiseFromSync(() => {
      const row = this.db
        .prepare(`SELECT content FROM ${this.table} WHERE bundle_id = ? AND path = ?`)
        .get(this.root, validateCanonicalPath(bundleRelPath));
      if (row === undefined || typeof row !== "object" || row === null || !("content" in row)) {
        throw Object.assign(new Error(`ENOENT: no such document, read '${bundleRelPath}'`), { code: "ENOENT" });
      }
      return String((row as Record<string, unknown>).content);
    });
  }

  exists(bundleRelPath: string): Promise<boolean> {
    return promiseFromSync(() => {
      const row = this.db
        .prepare(`SELECT 1 AS ok FROM ${this.table} WHERE bundle_id = ? AND path = ? LIMIT 1`)
        .get(this.root, validateCanonicalPath(bundleRelPath));
      return row !== undefined;
    });
  }

  listMarkdownPaths(): Promise<string[]> {
    return promiseFromSync(() =>
      this.db
        .prepare(`SELECT path FROM ${this.table} WHERE bundle_id = ? AND path LIKE '%.md' ORDER BY path`)
        .all(this.root)
        .map((row) => {
          if (typeof row !== "object" || row === null || !("path" in row) || typeof row.path !== "string") {
            throw new Error("Corrupt relational BundleStore row: expected a path string.");
          }
          return validateCanonicalPath(row.path);
        }),
    );
  }

  snapshot(): Promise<BundleSnapshot> {
    return promiseFromSync(() => {
      this.db.exec("BEGIN");
      try {
        const state = this.state();
        const documents = this.db
          .prepare(`SELECT path, content FROM ${this.table} WHERE bundle_id = ? ORDER BY path`)
          .all(this.root)
          .map(toDocument);
        this.db.exec("COMMIT");
        return { revision: String(state.revision), documents, indexPending: state.indexPending };
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  commit(commit: BundleCommit): Promise<BundleCommitResult> {
    return promiseFromSync(() => {
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const state = this.state();
        const currentRevision = String(state.revision);
        if (commit.expectedRevision !== currentRevision) {
          throw new RevisionConflictError(commit.expectedRevision, currentRevision);
        }
        const now = Date.now();
        for (const path of commit.deletes) {
          this.db
            .prepare(`DELETE FROM ${this.table} WHERE bundle_id = ? AND path = ?`)
            .run(this.root, validateCanonicalPath(path));
        }
        for (const document of commit.writes) {
          const path = validateCanonicalPath(document.path);
          this.db
            .prepare(
              `INSERT INTO ${this.table} (bundle_id, path, content, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT (bundle_id, path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
            )
            .run(this.root, path, document.content, now, now);
        }
        if (commit.audit !== undefined) {
          const log = this.readOptional("log.md") ?? "# Bundle Update Log\n";
          this.db
            .prepare(
              `INSERT INTO ${this.table} (bundle_id, path, content, created_at, updated_at)
               VALUES (?, 'log.md', ?, ?, ?)
               ON CONFLICT (bundle_id, path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
            )
            .run(this.root, appendAudit(log, commit.audit), now, now);
        }
        const revision = state.revision + 1;
        this.db
          .prepare(`UPDATE ${this.stateTable} SET revision = ?, index_pending = 1 WHERE bundle_id = ?`)
          .run(revision, this.root);
        this.db.exec("COMMIT");
        return { revision: String(revision), indexPending: true };
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  markIndexPublished(revision: string): Promise<boolean> {
    return promiseFromSync(() => {
      const result = this.db
        .prepare(`UPDATE ${this.stateTable} SET index_pending = 0 WHERE bundle_id = ? AND revision = ?`)
        .run(this.root, parseRevision(revision));
      return result.changes > 0;
    });
  }

  activateProjection(path: string, content: string, expectedRevision: string): Promise<boolean> {
    return promiseFromSync(() => {
      const projectionPath = validateProjectionPath(path);
      const revision = parseRevision(expectedRevision);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const state = this.state();
        if (state.revision !== revision) {
          this.db.exec("COMMIT");
          return false;
        }
        this.db
          .prepare(
            `INSERT INTO ${this.projectionTable} (bundle_id, path, content) VALUES (?, ?, ?)
             ON CONFLICT (bundle_id, path) DO UPDATE SET content = excluded.content`,
          )
          .run(this.root, projectionPath, content);
        this.db.exec("COMMIT");
        return true;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  readProjection(path: string): Promise<string> {
    return promiseFromSync(() => {
      const row = this.db
        .prepare(`SELECT content FROM ${this.projectionTable} WHERE bundle_id = ? AND path = ?`)
        .get(this.root, validateProjectionPath(path));
      if (row === undefined || typeof row !== "object" || row === null || !("content" in row)) {
        throw Object.assign(new Error(`ENOENT: no such projection, read '${path}'`), { code: "ENOENT" });
      }
      return String((row as Record<string, unknown>).content);
    });
  }

  writeProjection(path: string, content: string): Promise<void> {
    return promiseFromSync(() => {
      const projectionPath = validateProjectionPath(path);
      this.db
        .prepare(
          `INSERT INTO ${this.projectionTable} (bundle_id, path, content) VALUES (?, ?, ?)
           ON CONFLICT (bundle_id, path) DO UPDATE SET content = excluded.content`,
        )
        .run(this.root, projectionPath, content);
    });
  }

  projectionExists(path: string): Promise<boolean> {
    return promiseFromSync(() => {
      const row = this.db
        .prepare(`SELECT 1 AS ok FROM ${this.projectionTable} WHERE bundle_id = ? AND path = ? LIMIT 1`)
        .get(this.root, validateProjectionPath(path));
      return row !== undefined;
    });
  }

  async exportTo(absDestPath: string, includeCache: boolean): Promise<string[]> {
    const rows = await promiseFromSync(() => {
      this.db.exec("BEGIN");
      try {
        const canonical = this.db
          .prepare(`SELECT path, content FROM ${this.table} WHERE bundle_id = ? ORDER BY path`)
          .all(this.root);
        const projections = includeCache
          ? this.db
              .prepare(`SELECT path, content FROM ${this.projectionTable} WHERE bundle_id = ? ORDER BY path`)
              .all(this.root)
          : [];
        this.db.exec("COMMIT");
        return { canonical, projections };
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
    const preflighted = [...preflightCanonicalRows(rows.canonical), ...preflightProjectionRows(rows.projections)].sort(
      (left, right) => left.path.localeCompare(right.path),
    );
    return await exportRelationalRows(absDestPath, preflighted);
  }

  private state(): { revision: number; indexPending: boolean } {
    const row = this.db
      .prepare(`SELECT revision, index_pending FROM ${this.stateTable} WHERE bundle_id = ?`)
      .get(this.root);
    if (row === undefined || typeof row !== "object" || row === null) {
      throw new Error(`Bundle state is not initialized for '${this.root}'.`);
    }
    const values = row as Record<string, unknown>;
    const revision = Number(values.revision);
    const indexPending = Number(values.index_pending);
    if (!Number.isSafeInteger(revision) || revision < 0 || (indexPending !== 0 && indexPending !== 1)) {
      throw new Error("Corrupt SQLite BundleStore state: expected a non-negative revision and index flag.");
    }
    return { revision, indexPending: indexPending === 1 };
  }

  private readOptional(path: string): string | undefined {
    const row = this.db
      .prepare(`SELECT content FROM ${this.table} WHERE bundle_id = ? AND path = ?`)
      .get(this.root, path);
    return row !== undefined && typeof row === "object" && row !== null && "content" in row
      ? String((row as Record<string, unknown>).content)
      : undefined;
  }
}

function parseRevision(revision: string): number {
  if (!/^(?:0|[1-9]\d*)$/.test(revision)) throw new Error(`Invalid Bundle revision '${revision}'.`);
  const parsed = Number(revision);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid Bundle revision '${revision}'.`);
  return parsed;
}

function validateCanonicalPath(path: string): string {
  const validated = validateBundlePath(path);
  if (validated.startsWith(".llm-wiki/")) throw new Error(`Projection path is not canonical: '${path}'.`);
  if (!validated.endsWith(".md")) throw new Error(`Canonical Bundle documents must be Markdown: '${path}'.`);
  return validated;
}

function validateProjectionPath(path: string): string {
  const validated = validateBundlePath(path);
  if (!validated.startsWith(".llm-wiki/")) throw new Error(`Projection must be under .llm-wiki/: '${path}'.`);
  return validated;
}

function toDocument(row: unknown): BundleDocument {
  if (typeof row !== "object" || row === null || !("path" in row) || !("content" in row)) {
    throw new Error("Corrupt relational BundleStore row: expected path and content strings.");
  }
  const values = row as Record<string, unknown>;
  if (typeof values.path !== "string" || typeof values.content !== "string") {
    throw new Error("Corrupt relational BundleStore row: expected path and content strings.");
  }
  return { path: validateCanonicalPath(values.path), content: values.content };
}

function appendAudit(current: string, audit: BundleAuditEntry): string {
  return `${current.trimEnd()}\n\n## ${new Date().toISOString().slice(0, 10)}\n* **${audit.operation}**: ${audit.lines.join("; ")}\n`;
}

function promiseFromSync<T>(operation: () => T): Promise<T> {
  try {
    return Promise.resolve(operation());
  } catch (error) {
    return Promise.reject(error instanceof Error ? error : new Error(String(error)));
  }
}
