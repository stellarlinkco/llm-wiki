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

interface PgQueryResult {
  rows: unknown[];
  rowCount: number | null;
}

interface PgQueryable {
  query(text: string, params?: readonly unknown[]): Promise<PgQueryResult>;
}

interface PgClient extends PgQueryable {
  release(): void;
}

interface PgTransactionCapable extends PgQueryable {
  connect(): Promise<PgClient>;
}

function quoteTableIdentifier(tableName: string): string {
  const parts = tableName.split(".");
  if (parts.length === 0 || parts.length > 2 || parts.some((part) => !SAFE_IDENTIFIER_PART.test(part))) {
    throw new Error(
      `Unsafe PostgreSQL table identifier '${tableName}'. Use an identifier such as '${DEFAULT_TABLE}' or 'schema.${DEFAULT_TABLE}'.`,
    );
  }
  return parts.map((part) => `"${part.toLowerCase()}"`).join(".");
}

/** PostgreSQL-backed {@link BundleStore}. */
export class PostgresBundleStore implements BundleStore {
  private readonly table: string;
  private readonly stateTable: string;
  private readonly projectionTable: string;

  constructor(
    private readonly db: PgQueryable,
    readonly root: string,
    tableName?: string,
  ) {
    const table = tableName ?? DEFAULT_TABLE;
    this.table = quoteTableIdentifier(table);
    this.stateTable = quoteTableIdentifier(relatedTableName(table, "state"));
    this.projectionTable = quoteTableIdentifier(relatedTableName(table, "projections"));
  }

  async init(): Promise<void> {
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        bundle_id TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL,
        PRIMARY KEY (bundle_id, path)
      )
    `);
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS ${this.stateTable} (
        bundle_id TEXT PRIMARY KEY,
        revision BIGINT NOT NULL,
        index_pending BOOLEAN NOT NULL
      )
    `);
    await this.db.query(`
      CREATE TABLE IF NOT EXISTS ${this.projectionTable} (
        bundle_id TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        PRIMARY KEY (bundle_id, path)
      )
    `);
    await this.db.query(
      `INSERT INTO ${this.stateTable} (bundle_id, revision, index_pending)
       VALUES ($1, 0, FALSE)
       ON CONFLICT (bundle_id) DO NOTHING`,
      [this.root],
    );
  }

  async snapshot(): Promise<BundleSnapshot> {
    const client = await this.connectTransactionClient("snapshot");
    try {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const state = await this.readState(client);
      const result = await client.query(`SELECT path, content FROM ${this.table} WHERE bundle_id = $1 ORDER BY path`, [
        this.root,
      ]);
      await client.query("COMMIT");
      return {
        revision: String(state.revision),
        documents: result.rows.map(toDocument),
        indexPending: state.indexPending,
      };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the snapshot failure that triggered rollback.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async read(bundleRelPath: string): Promise<string> {
    const path = validateCanonicalPath(bundleRelPath);
    const result = await this.db.query(`SELECT content FROM ${this.table} WHERE bundle_id = $1 AND path = $2`, [
      this.root,
      path,
    ]);
    if (result.rows.length === 0) {
      throw Object.assign(new Error(`ENOENT: no such document, read '${bundleRelPath}'`), { code: "ENOENT" });
    }
    return readContent(result.rows[0], bundleRelPath);
  }

  async exists(bundleRelPath: string): Promise<boolean> {
    const path = validateCanonicalPath(bundleRelPath);
    const result = await this.db.query(`SELECT 1 AS ok FROM ${this.table} WHERE bundle_id = $1 AND path = $2 LIMIT 1`, [
      this.root,
      path,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  async listMarkdownPaths(): Promise<string[]> {
    const result = await this.db.query(
      `SELECT path FROM ${this.table}
       WHERE bundle_id = $1 AND path LIKE '%.md'
       ORDER BY path`,
      [this.root],
    );
    return result.rows.map(toPath);
  }

  async commit(commit: BundleCommit): Promise<BundleCommitResult> {
    const validated = validateCommit(commit);
    const client = await this.connectTransactionClient("commit");
    try {
      await client.query("BEGIN");
      const state = await this.readState(client, true);
      const currentRevision = String(state.revision);
      if (commit.expectedRevision !== currentRevision) {
        throw new RevisionConflictError(commit.expectedRevision, currentRevision);
      }

      const now = Date.now();
      for (const path of validated.deletes) {
        await client.query(`DELETE FROM ${this.table} WHERE bundle_id = $1 AND path = $2`, [this.root, path]);
      }
      for (const document of validated.writes) {
        await this.upsertDocument(client, document.path, document.content, now);
      }
      if (commit.audit !== undefined) {
        const log = (await this.readOptional(client, "log.md")) ?? "# Bundle Update Log\n";
        await this.upsertDocument(client, "log.md", appendAudit(log, commit.audit), now);
      }

      const revision = state.revision + 1;
      await client.query(
        `UPDATE ${this.stateTable}
         SET revision = $1, index_pending = TRUE
         WHERE bundle_id = $2`,
        [revision, this.root],
      );
      await client.query("COMMIT");
      return { revision: String(revision), indexPending: true };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the transaction failure that triggered rollback.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async markIndexPublished(revision: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE ${this.stateTable}
       SET index_pending = FALSE
       WHERE bundle_id = $1 AND revision = $2`,
      [this.root, parseRevision(revision)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async activateProjection(path: string, content: string, expectedRevision: string): Promise<boolean> {
    const projectionPath = validateProjectionPath(path);
    const revision = parseRevision(expectedRevision);
    const client = await this.connectTransactionClient("commit");
    try {
      await client.query("BEGIN");
      const state = await this.readState(client, true);
      if (state.revision !== revision) {
        await client.query("COMMIT");
        return false;
      }
      await client.query(
        `INSERT INTO ${this.projectionTable} (bundle_id, path, content)
         VALUES ($1, $2, $3)
         ON CONFLICT (bundle_id, path) DO UPDATE SET content = EXCLUDED.content`,
        [this.root, projectionPath, content],
      );
      await client.query("COMMIT");
      return true;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the activation failure that triggered rollback.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async readProjection(path: string): Promise<string> {
    const projectionPath = validateProjectionPath(path);
    const result = await this.db.query(
      `SELECT content FROM ${this.projectionTable} WHERE bundle_id = $1 AND path = $2`,
      [this.root, projectionPath],
    );
    if (result.rows.length === 0) {
      throw Object.assign(new Error(`ENOENT: no such projection, read '${path}'`), { code: "ENOENT" });
    }
    return readContent(result.rows[0], path);
  }

  async writeProjection(path: string, content: string): Promise<void> {
    const projectionPath = validateProjectionPath(path);
    await this.db.query(
      `INSERT INTO ${this.projectionTable} (bundle_id, path, content)
       VALUES ($1, $2, $3)
       ON CONFLICT (bundle_id, path) DO UPDATE SET content = EXCLUDED.content`,
      [this.root, projectionPath, content],
    );
  }

  async projectionExists(path: string): Promise<boolean> {
    const projectionPath = validateProjectionPath(path);
    const result = await this.db.query(
      `SELECT 1 AS ok FROM ${this.projectionTable} WHERE bundle_id = $1 AND path = $2 LIMIT 1`,
      [this.root, projectionPath],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async exportTo(absDestPath: string, includeCache: boolean): Promise<string[]> {
    const client = await this.connectTransactionClient("snapshot");
    try {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const canonical = await client.query(
        `SELECT path, content FROM ${this.table} WHERE bundle_id = $1 ORDER BY path`,
        [this.root],
      );
      const projections = includeCache
        ? await client.query(`SELECT path, content FROM ${this.projectionTable} WHERE bundle_id = $1 ORDER BY path`, [
            this.root,
          ])
        : { rows: [] };
      await client.query("COMMIT");
      const preflighted = [
        ...preflightCanonicalRows(canonical.rows),
        ...preflightProjectionRows(projections.rows),
      ].sort((left, right) => left.path.localeCompare(right.path));
      return await exportRelationalRows(absDestPath, preflighted);
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the export failure that triggered rollback.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  private async connectTransactionClient(operation: "snapshot" | "commit"): Promise<PgClient> {
    if (!isTransactionCapable(this.db)) {
      throw new Error(
        `PostgresBundleStore.${operation} requires a transaction-capable PostgreSQL database with connect().`,
      );
    }
    return await this.db.connect();
  }

  private async readState(queryable: PgQueryable, lock = false): Promise<{ revision: number; indexPending: boolean }> {
    const result = await queryable.query(
      `SELECT revision, index_pending FROM ${this.stateTable} WHERE bundle_id = $1${lock ? " FOR UPDATE" : ""}`,
      [this.root],
    );
    const row = result.rows[0];
    if (row === undefined || typeof row !== "object" || row === null) {
      throw new Error(`Bundle state is not initialized for '${this.root}'.`);
    }
    const values = row as Record<string, unknown>;
    const revision = Number(values.revision);
    if (!Number.isSafeInteger(revision) || revision < 0 || typeof values.index_pending !== "boolean") {
      throw new Error("Corrupt PostgreSQL BundleStore state: expected a non-negative revision and boolean index flag.");
    }
    return { revision, indexPending: values.index_pending };
  }

  private async readOptional(queryable: PgQueryable, path: string): Promise<string | undefined> {
    const result = await queryable.query(`SELECT content FROM ${this.table} WHERE bundle_id = $1 AND path = $2`, [
      this.root,
      path,
    ]);
    return result.rows.length === 0 ? undefined : readContent(result.rows[0], path);
  }

  private async upsertDocument(queryable: PgQueryable, path: string, content: string, now: number): Promise<void> {
    await queryable.query(
      `INSERT INTO ${this.table} (bundle_id, path, content, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (bundle_id, path)
       DO UPDATE SET content = EXCLUDED.content, updated_at = EXCLUDED.updated_at`,
      [this.root, path, content, now, now],
    );
  }
}

function relatedTableName(tableName: string, suffix: string): string {
  const parts = tableName.split(".");
  const table = parts.at(-1);
  if (table === undefined) throw new Error(`Unsafe PostgreSQL table identifier '${tableName}'.`);
  if (parts.length === 2) {
    const schema = parts[0];
    if (schema === undefined) throw new Error(`Unsafe PostgreSQL table identifier '${tableName}'.`);
    return `${schema}.${table}_${suffix}`;
  }
  return `${table}_${suffix}`;
}

function isTransactionCapable(db: PgQueryable): db is PgTransactionCapable {
  return "connect" in db && typeof db.connect === "function";
}

function parseRevision(revision: string): number {
  if (!/^(?:0|[1-9]\d*)$/.test(revision)) throw new Error(`Invalid Bundle revision '${revision}'.`);
  const parsed = Number(revision);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid Bundle revision '${revision}'.`);
  return parsed;
}

function validateCommit(commit: BundleCommit): { writes: BundleDocument[]; deletes: string[] } {
  return {
    writes: commit.writes.map((document) => ({
      path: validateCanonicalPath(document.path),
      content: document.content,
    })),
    deletes: commit.deletes.map(validateCanonicalPath),
  };
}

function validateCanonicalPath(path: string): string {
  const validated = validateBundlePath(path);
  if (validated.startsWith(".llm-wiki/")) {
    throw new Error(`Projection path is not a canonical Bundle document: '${path}'.`);
  }
  if (!validated.endsWith(".md")) {
    throw new Error(`Canonical Bundle documents must be Markdown: '${path}'.`);
  }
  return validated;
}

function validateProjectionPath(path: string): string {
  const validated = validateBundlePath(path);
  if (!validated.startsWith(".llm-wiki/")) {
    throw new Error(`Projection must be under .llm-wiki/: '${path}'.`);
  }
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

function toPath(row: unknown): string {
  if (typeof row !== "object" || row === null || !("path" in row) || typeof row.path !== "string") {
    throw new Error("Corrupt relational BundleStore row: expected a path string.");
  }
  return validateCanonicalPath(row.path);
}

function readContent(row: unknown, path: string): string {
  if (typeof row === "object" && row !== null && "content" in row && typeof row.content === "string") {
    return row.content;
  }
  throw new Error(`Unexpected row shape reading '${path}'.`);
}

function appendAudit(current: string, audit: BundleAuditEntry): string {
  return `${current.trimEnd()}\n\n## ${new Date().toISOString().slice(0, 10)}\n* **${audit.operation}**: ${audit.lines.join("; ")}\n`;
}
