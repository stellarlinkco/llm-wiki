import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PostgresBundleStore } from "../dist/index.js";
import { tempBundleRoot } from "./bundle-store-conformance.js";

const ROOT = "tenant://unit/kb";

class MemoryPgClient {
  constructor(database) {
    this.database = database;
    this.state = database.state === undefined ? undefined : { ...database.state };
    this.documents = new Map(database.documents);
    this.projections = new Map(database.projections);
  }

  async query(text, params = []) {
    const sql = normalizeSql(text);
    this.database.queries.push({ text, params });

    if (sql === "BEGIN" || sql.startsWith("BEGIN TRANSACTION")) return result();
    if (sql === "COMMIT") {
      this.database.state = this.state === undefined ? undefined : { ...this.state };
      this.database.documents = new Map(this.documents);
      this.database.projections = new Map(this.projections);
      return result();
    }
    if (sql === "ROLLBACK") return result();
    if (sql.startsWith("SELECT revision, index_pending FROM")) {
      return this.state === undefined
        ? result()
        : result([{ revision: this.state.revision, index_pending: this.state.indexPending }]);
    }
    if (sql.startsWith("SELECT path, content FROM") && sql.includes("ORDER BY path")) {
      const table = tableAfter(sql, "FROM");
      const entries = table.includes("_projections") ? this.projections : this.documents;
      const rows = [...entries.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([path, content]) => ({ path, content }));
      return result(rows);
    }
    if (sql.startsWith("DELETE FROM") && sql.includes("path = $2")) {
      const deleted = this.documents.delete(params[1]);
      return result([], deleted ? 1 : 0);
    }
    if (sql.startsWith("INSERT INTO") && sql.includes("created_at") && params.length === 5) {
      this.documents.set(params[1], params[2]);
      return result([], 1);
    }
    if (sql.startsWith("SELECT content FROM") && sql.includes("path = $2")) {
      const table = tableAfter(sql, "FROM");
      const entries = table.includes("_projections") ? this.projections : this.documents;
      const content = entries.get(params[1]);
      return content === undefined ? result() : result([{ content }]);
    }
    if (sql.startsWith("UPDATE") && sql.includes("SET revision = $1, index_pending = TRUE")) {
      this.state = { revision: Number(params[0]), indexPending: true };
      return result([], 1);
    }
    if (sql.startsWith("UPDATE") && sql.includes("SET index_pending = FALSE")) {
      if (this.state?.revision !== Number(params[1])) return result();
      this.state.indexPending = false;
      return result([], 1);
    }
    if (sql.startsWith("INSERT INTO") && sql.includes("(bundle_id, path, content)") && params.length === 3) {
      this.projections.set(params[1], params[2]);
      return result([], 1);
    }
    if (sql.startsWith("SELECT 1 AS ok FROM") && sql.includes("path = $2")) {
      return this.projections.has(params[1]) ? result([{ ok: 1 }]) : result();
    }
    throw new Error(`Unexpected SQL in test double: ${sql}`);
  }

  release() {
    this.database.releaseCount += 1;
  }
}

class MemoryPgPool {
  constructor() {
    this.state = { revision: 0, indexPending: false };
    this.documents = new Map();
    this.projections = new Map();
    this.queries = [];
    this.connectCount = 0;
    this.releaseCount = 0;
  }

  async query(text, params = []) {
    const sql = normalizeSql(text);
    this.queries.push({ text, params });
    if (sql.startsWith("CREATE TABLE IF NOT EXISTS")) return result();
    if (sql.startsWith("INSERT INTO") && sql.includes("(bundle_id, revision, index_pending)")) return result([], 1);
    const client = new MemoryPgClient(this);
    const queryResult = await client.query(text, params);
    this.state = client.state === undefined ? undefined : { ...client.state };
    this.documents = new Map(client.documents);
    this.projections = new Map(client.projections);
    return queryResult;
  }

  async connect() {
    this.connectCount += 1;
    return new MemoryPgClient(this);
  }
}

test("PostgresBundleStore commits atomically on one pool client and rejects stale revisions", async () => {
  const db = new MemoryPgPool();
  const store = new PostgresBundleStore(db, ROOT);

  const committed = await store.commit({
    expectedRevision: "0",
    writes: [
      { path: "sources/z.md", content: "# Z" },
      { path: "sources/a.md", content: "# A" },
    ],
    deletes: [],
    audit: { operation: "ingest", lines: ["added two sources"] },
  });

  assert.deepEqual(committed, { revision: "1", indexPending: true });
  assert.equal(db.connectCount, 1);
  assert.equal(db.releaseCount, 1);
  assert.deepEqual(await store.snapshot(), {
    revision: "1",
    documents: [
      { path: "log.md", content: db.documents.get("log.md") },
      { path: "sources/a.md", content: "# A" },
      { path: "sources/z.md", content: "# Z" },
    ],
    indexPending: true,
  });
  assert.equal(db.connectCount, 2);
  assert.equal(db.releaseCount, 2);
  assert.match(db.documents.get("log.md"), /\* \*\*ingest\*\*: added two sources/);
  assert.deepEqual(
    db.queries
      .map(({ text }) => normalizeSql(text))
      .filter(
        (sql) => sql === "BEGIN" || sql.startsWith("BEGIN TRANSACTION") || sql === "COMMIT" || sql === "ROLLBACK",
      ),
    ["BEGIN", "COMMIT", "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY", "COMMIT"],
  );

  await assert.rejects(
    () => store.commit({ expectedRevision: "0", writes: [{ path: "sources/lost.md", content: "lost" }], deletes: [] }),
    (error) => error instanceof Error && error.name === "RevisionConflictError",
  );
  assert.equal(db.documents.has("sources/lost.md"), false);
  assert.equal(db.connectCount, 3);
  assert.equal(db.releaseCount, 3);
  assert.equal(db.queries.map(({ text }) => normalizeSql(text)).at(-1), "ROLLBACK");
});

test("PostgresBundleStore requires a transaction-capable database for commit", async () => {
  const store = new PostgresBundleStore(
    {
      async query() {
        return result();
      },
    },
    ROOT,
  );

  await assert.rejects(
    () => store.commit({ expectedRevision: "0", writes: [], deletes: [] }),
    /transaction-capable PostgreSQL database/,
  );
});

test("PostgresBundleStore marks only the current revision published", async () => {
  const db = new MemoryPgPool();
  db.state = { revision: 7, indexPending: true };
  const store = new PostgresBundleStore(db, ROOT);

  assert.equal(await store.markIndexPublished("6"), false);
  assert.equal(db.state.indexPending, true);
  assert.equal(await store.markIndexPublished("7"), true);
  assert.equal(db.state.indexPending, false);
});

test("PostgresBundleStore stores projections separately and validates their namespace", async () => {
  const db = new MemoryPgPool();
  const store = new PostgresBundleStore(db, ROOT);

  assert.equal(await store.projectionExists(".llm-wiki/search.json"), false);
  await store.writeProjection(".llm-wiki/search.json", "first");
  assert.equal(await store.projectionExists(".llm-wiki/search.json"), true);
  assert.equal(await store.readProjection(".llm-wiki/search.json"), "first");
  await store.writeProjection(".llm-wiki/search.json", "second");
  assert.equal(await store.readProjection(".llm-wiki/search.json"), "second");
  await assert.rejects(() => store.readProjection("sources/not-a-projection.md"), /Projection must be under .llm-wiki/);
  await assert.rejects(() => store.writeProjection("../outside", "unsafe"), /Invalid bundle-relative path/);
});

test("PostgresBundleStore rejects projection paths in canonical commits before acquiring a client", async () => {
  const db = new MemoryPgPool();
  const store = new PostgresBundleStore(db, ROOT);

  await assert.rejects(
    () =>
      store.commit({
        expectedRevision: "0",
        writes: [{ path: ".llm-wiki/search.json", content: "not canonical" }],
        deletes: [],
      }),
    /Projection path is not a canonical Bundle document/,
  );
  assert.equal(db.connectCount, 0);
});

test("PostgresBundleStore export rejects non-Markdown canonical rows without writing", async () => {
  const db = {
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async connect() {
      return {
        async query() {
          return {
            rows: [
              { path: "concepts/valid.md", content: "valid" },
              { path: "sources/corrupt.txt", content: "corrupt" },
            ],
            rowCount: 2,
          };
        },
        release() {},
      };
    },
  };
  const store = new PostgresBundleStore(db, ROOT);
  const parent = await tempBundleRoot();
  const destination = join(parent, "destination");

  await assert.rejects(() => store.exportTo(destination, false), /Canonical Bundle documents must be Markdown/);
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
});

test("PostgresBundleStore rejects corrupt canonical and projection namespaces without writing", async () => {
  const db = new MemoryPgPool();
  db.documents.set(".llm-wiki/corrupt.json", "corrupt canonical");
  const store = new PostgresBundleStore(db, ROOT);
  const parent = await tempBundleRoot();
  const destination = join(parent, "destination");

  await assert.rejects(() => store.exportTo(destination, false), /Projection path is not canonical/);
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });

  db.documents.clear();
  db.projections.set("concepts/valid.md", "corrupt projection");
  const projectionDestination = join(await tempBundleRoot(), "destination");

  await assert.rejects(() => store.exportTo(projectionDestination, true), /Projection must be under .llm-wiki/);
  await assert.rejects(() => readFile(join(projectionDestination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
});

test("PostgresBundleStore preflights corrupt export rows without writing", async () => {
  const db = {
    async query() {
      return {
        rows: [
          { path: "concepts/valid.md", content: "valid" },
          { path: "../outside.md", content: "unsafe" },
        ],
        rowCount: 2,
      };
    },
    async connect() {
      return {
        async query() {
          return {
            rows: [
              { path: "concepts/valid.md", content: "valid" },
              { path: "../outside.md", content: "unsafe" },
            ],
            rowCount: 2,
          };
        },
        release() {},
      };
    },
  };
  const store = new PostgresBundleStore(db, ROOT);
  const parent = await tempBundleRoot();
  const destination = join(parent, "destination");

  await assert.rejects(() => store.exportTo(destination, false), /Invalid bundle-relative path/);
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
  await assert.rejects(() => readFile(join(parent, "outside.md"), "utf8"), { code: "ENOENT" });
});

function result(rows = [], rowCount = rows.length) {
  return { rows, rowCount };
}

function normalizeSql(text) {
  return text.replace(/\s+/g, " ").trim();
}

function tableAfter(sql, keyword) {
  return sql.slice(sql.indexOf(`${keyword} `) + keyword.length + 1).split(" ")[0];
}
