import assert from "node:assert/strict";
import { mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { SqliteBundleStore } from "../dist/index.js";
import { runBundleStoreTests, tempBundleRoot } from "./bundle-store-conformance.js";

runBundleStoreTests((root) => new SqliteBundleStore(new Database(":memory:"), root), "SqliteBundleStore");

test("SqliteBundleStore rejects unsafe custom table identifiers", () => {
  assert.doesNotThrow(() => new SqliteBundleStore(new Database(":memory:"), "tenant://acme/kb"));
  assert.doesNotThrow(() => new SqliteBundleStore(new Database(":memory:"), "tenant://acme/kb", "okf_documents"));
  assert.throws(
    () => new SqliteBundleStore(new Database(":memory:"), "tenant://acme/kb", "okf_documents; DROP TABLE users"),
    /Unsafe SQLite table identifier/,
  );
});

test("SqliteBundleStore safely quotes schema-qualified table identifiers", async () => {
  const db = new Database(":memory:");
  const store = new SqliteBundleStore(db, "tenant://acme/kb", "main.okf_documents");
  await store.init();
  await store.commit({ expectedRevision: "0", writes: [{ path: "concepts/acme.md", content: "# Acme" }], deletes: [] });
  assert.equal(await store.read("concepts/acme.md"), "# Acme");
});

test("SqliteBundleStore rejects corrupt persisted paths when listing documents", async () => {
  const db = new Database(":memory:");
  const root = "tenant://corrupt-list/kb";
  const store = new SqliteBundleStore(db, root);
  await store.init();
  const now = Date.now();
  db.prepare("INSERT INTO okf_documents (bundle_id, path, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    root,
    "concepts/%2e%2e/outside.md",
    "corrupt",
    now,
    now,
  );

  await assert.rejects(() => store.listMarkdownPaths(), /Invalid bundle-relative path/);
});

test("SqliteBundleStore export rejects destination symlink escapes without partial output", async () => {
  const db = new Database(":memory:");
  const store = new SqliteBundleStore(db, "tenant://symlink-export/kb");
  await store.init();
  await store.commit({
    expectedRevision: "0",
    writes: [
      { path: "concepts/escape/document.md", content: "unsafe target" },
      { path: "concepts/valid.md", content: "valid" },
    ],
    deletes: [],
  });
  const destination = await tempBundleRoot();
  const outside = await tempBundleRoot();
  const sentinel = join(outside, "sentinel.md");
  await writeFile(sentinel, "unchanged", "utf8");
  await symlink(outside, join(destination, "concepts"), "dir");

  await assert.rejects(() => store.exportTo(destination, false), /escapes approved root/);
  assert.equal(await readFile(sentinel, "utf8"), "unchanged");
  await assert.rejects(() => readFile(join(outside, "escape", "document.md"), "utf8"), { code: "ENOENT" });
  await assert.rejects(() => readFile(join(outside, "valid.md"), "utf8"), { code: "ENOENT" });
});

test("SqliteBundleStore exports adapter projections when cache is requested", async () => {
  const db = new Database(":memory:");
  const store = new SqliteBundleStore(db, "tenant://cache/kb");
  await store.init();
  await store.commit({ expectedRevision: "0", writes: [{ path: "concepts/valid.md", content: "valid" }], deletes: [] });
  await store.writeProjection(".llm-wiki/search/active.json", "active");
  const withoutCache = await tempBundleRoot();
  const withCache = await tempBundleRoot();

  await store.exportTo(withoutCache, false);
  await store.exportTo(withCache, true);

  await assert.rejects(() => readFile(join(withoutCache, ".llm-wiki", "search", "active.json"), "utf8"), {
    code: "ENOENT",
  });
  assert.equal(await readFile(join(withCache, ".llm-wiki", "search", "active.json"), "utf8"), "active");
});

test("SqliteBundleStore export rejects persisted non-Markdown canonical rows without writing", async () => {
  const db = new Database(":memory:");
  const root = "tenant://corrupt-markdown/kb";
  const store = new SqliteBundleStore(db, root);
  await store.init();
  await store.commit({ expectedRevision: "0", writes: [{ path: "concepts/valid.md", content: "valid" }], deletes: [] });
  const now = Date.now();
  db.prepare("INSERT INTO okf_documents (bundle_id, path, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    root,
    "sources/corrupt.txt",
    "corrupt",
    now,
    now,
  );
  const destination = join(await mkdtemp(join(tmpdir(), "relational-export-")), "destination");

  await assert.rejects(() => store.exportTo(destination, false), /Canonical Bundle documents must be Markdown/);
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
});

test("SqliteBundleStore export rejects corrupt canonical and projection namespaces without writing", async () => {
  const db = new Database(":memory:");
  const root = "tenant://corrupt-namespace/kb";
  const store = new SqliteBundleStore(db, root);
  await store.init();
  await store.commit({ expectedRevision: "0", writes: [{ path: "concepts/valid.md", content: "valid" }], deletes: [] });
  const now = Date.now();
  db.prepare("INSERT INTO okf_documents (bundle_id, path, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    root,
    ".llm-wiki/corrupt.json",
    "corrupt canonical",
    now,
    now,
  );
  const canonicalDestination = join(await mkdtemp(join(tmpdir(), "relational-export-")), "destination");

  await assert.rejects(() => store.exportTo(canonicalDestination, false), /Projection path is not canonical/);
  await assert.rejects(() => readFile(join(canonicalDestination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });

  db.prepare("DELETE FROM okf_documents WHERE bundle_id = ? AND path = ?").run(root, ".llm-wiki/corrupt.json");
  db.prepare("INSERT INTO okf_documents_projections (bundle_id, path, content) VALUES (?, ?, ?)").run(
    root,
    "concepts/valid.md",
    "corrupt projection",
  );
  const projectionDestination = join(await mkdtemp(join(tmpdir(), "relational-export-")), "destination");

  await assert.rejects(() => store.exportTo(projectionDestination, true), /Projection must be under .llm-wiki/);
  await assert.rejects(() => readFile(join(projectionDestination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
});

test("SqliteBundleStore export rejects a blocked destination ancestor without partial output", async () => {
  const db = new Database(":memory:");
  const store = new SqliteBundleStore(db, "tenant://blocked-destination/kb");
  await store.init();
  await store.commit({
    expectedRevision: "0",
    writes: [
      { path: "concepts/valid.md", content: "valid" },
      { path: "sources/evidence.md", content: "evidence" },
    ],
    deletes: [],
  });
  const destination = await tempBundleRoot();
  await writeFile(join(destination, "sources"), "blocked", "utf8");

  await assert.rejects(() => store.exportTo(destination, false), /Path ancestor is not a directory/);
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
});

test("SqliteBundleStore export rejects conflicting destination paths before creating output", async () => {
  const db = new Database(":memory:");
  const root = "tenant://conflicting-export/kb";
  const store = new SqliteBundleStore(db, root);
  await store.init();
  const now = Date.now();
  for (const path of ["concepts/page.md", "concepts/page.md/child.md"]) {
    db.prepare(
      "INSERT INTO okf_documents (bundle_id, path, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run(root, path, "conflict", now, now);
  }
  const destination = join(await mkdtemp(join(tmpdir(), "relational-export-")), "destination");

  await assert.rejects(() => store.exportTo(destination, false), /Conflicting relational export paths/);
  await assert.rejects(() => readFile(join(destination, "concepts", "page.md"), "utf8"), { code: "ENOENT" });
});

test("SqliteBundleStore preflights every persisted path before export", async () => {
  const db = new Database(":memory:");
  const root = "tenant://corrupt/kb";
  const store = new SqliteBundleStore(db, root);
  await store.init();
  await store.commit({ expectedRevision: "0", writes: [{ path: "concepts/valid.md", content: "valid" }], deletes: [] });
  const now = Date.now();
  db.prepare("INSERT INTO okf_documents (bundle_id, path, content, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(
    root,
    "../outside.md",
    "corrupt",
    now,
    now,
  );
  const destination = join(await mkdtemp(join(tmpdir(), "relational-export-")), "destination");

  await assert.rejects(() => store.exportTo(destination, false), /Invalid bundle-relative path/);
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
  await assert.rejects(() => readFile(join(destination, "..", "outside.md"), "utf8"), { code: "ENOENT" });
});
