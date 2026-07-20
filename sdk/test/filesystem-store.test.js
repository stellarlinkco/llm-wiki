import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { FilesystemBundleStore } from "../dist/index.js";
import { runBundleStoreTests, tempBundleRoot } from "./bundle-store-conformance.js";

runBundleStoreTests((root) => new FilesystemBundleStore(root), "FilesystemBundleStore");

function documentsFingerprint(documents) {
  const hash = createHash("sha256");
  for (const document of [...documents].sort((left, right) => left.path.localeCompare(right.path))) {
    hash.update(document.path).update("\0").update(document.content).update("\0");
  }
  return hash.digest("hex");
}

async function stagePendingCommit(root, documents, baseDocuments = [], revision = 1) {
  const stagePath = ".llm-wiki/commits/recovery";
  await mkdir(join(root, stagePath), { recursive: true });
  for (const document of documents) {
    const target = join(root, stagePath, document.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, document.content, "utf8");
  }
  await writeFile(
    join(root, ".llm-wiki", "pending-commit.json"),
    JSON.stringify({
      revision,
      fingerprint: documentsFingerprint(documents),
      baseFingerprint: documentsFingerprint(baseDocuments),
      baseDocuments,
      indexPending: true,
      stagePath,
    }),
    "utf8",
  );
}

test("FilesystemBundleStore resumes a pending commit only from its pre-commit or completed state", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const documents = [{ path: "concepts/recovered.md", content: "recovered" }];

  await stagePendingCommit(root, documents);
  const recovered = await store.snapshot();

  assert.equal(recovered.revision, "1");
  assert.deepEqual(recovered.documents, documents);
  await assert.rejects(() => readFile(join(root, ".llm-wiki", "pending-commit.json"), "utf8"), { code: "ENOENT" });

  await writeFile(join(root, "concepts", "recovered.md"), "recovered", "utf8");
  await writeFile(
    join(root, ".llm-wiki", "bundle-state.json"),
    JSON.stringify({ revision: 0, fingerprint: documentsFingerprint([]), indexPending: false }),
    "utf8",
  );
  await stagePendingCommit(root, documents);
  const completed = await store.snapshot();

  assert.equal(completed.revision, "1");
  assert.deepEqual(completed.documents, documents);
});

test("FilesystemBundleStore completes a staged commit after an interrupted canonical apply", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const base = [{ path: "sources/entry.md", content: "before" }];
  const staged = [
    { path: "sources/entry.md", content: "after" },
    { path: "concepts/recovered.md", content: "recovered" },
  ];
  await store.commit({ expectedRevision: "0", writes: base, deletes: [] });
  await stagePendingCommit(root, staged, base);
  await writeFile(join(root, "sources", "entry.md"), "after", "utf8");

  const snapshot = await store.snapshot();

  assert.equal(snapshot.revision, "1");
  assert.deepEqual(
    snapshot.documents,
    [...staged].sort((left, right) => left.path.localeCompare(right.path)),
  );
});

test("FilesystemBundleStore does not publish recovery state when canonical files change during recovery", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const base = [{ path: "sources/deleted.md", content: "before" }];
  await store.commit({ expectedRevision: "0", writes: base, deletes: [] });
  await stagePendingCommit(root, [], base, 2);
  await rm(join(root, "sources", "deleted.md"));
  const applyStage = store.applyStage.bind(store);
  let restored = false;
  store.applyStage = async (...args) => {
    await applyStage(...args);
    if (!restored) {
      restored = true;
      await writeFile(join(root, "sources", "deleted.md"), "before", "utf8");
    }
  };

  await assert.rejects(() => store.snapshot(), /Pending filesystem Bundle commit changed during recovery/);
  assert.equal(restored, true);
  assert.equal(JSON.parse(await readFile(join(root, ".llm-wiki", "bundle-state.json"), "utf8")).revision, 1);
  assert.equal(await readFile(join(root, "sources", "deleted.md"), "utf8"), "before");
});

test("FilesystemBundleStore rejects a missing document that is neither the base nor staged state", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const base = [
    { path: "sources/first.md", content: "before first" },
    { path: "sources/second.md", content: "before second" },
  ];
  const staged = [
    { path: "sources/first.md", content: "after first" },
    { path: "sources/second.md", content: "after second" },
  ];
  await store.commit({ expectedRevision: "0", writes: base, deletes: [] });
  await stagePendingCommit(root, staged, base);
  await writeFile(join(root, "sources", "second.md"), "after second", "utf8");
  await rm(join(root, "sources", "first.md"));

  await assert.rejects(() => store.snapshot(), /Pending filesystem Bundle commit conflicts with canonical changes/);
  await assert.rejects(() => readFile(join(root, "sources", "first.md"), "utf8"), { code: "ENOENT" });
  assert.equal(await readFile(join(root, "sources", "second.md"), "utf8"), "after second");
});

test("FilesystemBundleStore fails closed when pending recovery sees external canonical changes", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const documents = [{ path: "concepts/committed.md", content: "committed" }];
  await stagePendingCommit(root, documents);
  await writeFile(join(root, "sources", "external.md"), "external edit", "utf8");

  await assert.rejects(() => store.snapshot(), /Pending filesystem Bundle commit conflicts with canonical changes/);
  assert.equal(await readFile(join(root, "sources", "external.md"), "utf8"), "external edit");
  await assert.rejects(() => readFile(join(root, "concepts", "committed.md"), "utf8"), { code: "ENOENT" });
});

test("FilesystemBundleStore recovers an abandoned malformed lock record", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  await writeFile(join(root, ".llm-wiki", "bundle.lock"), "{", "utf8");
  await new Promise((resolve) => setTimeout(resolve, 5_100));

  assert.equal((await store.snapshot()).revision, "0");
});

test("FilesystemBundleStore reserves internal commit metadata from adapter projections", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();

  for (const path of [
    ".llm-wiki/bundle-state.json",
    ".llm-wiki/pending-commit.json",
    ".llm-wiki/bundle.lock",
    ".llm-wiki/commits/forged/index.md",
  ]) {
    await assert.rejects(() => store.writeProjection(path, "{}"), /adapter-owned/);
  }
  assert.equal((await store.snapshot()).revision, "0");
});

test("FilesystemBundleStore exports only adapter-owned cache projections", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  await store.writeProjection(".llm-wiki/search/active.json", "active");
  const destination = await tempBundleRoot();

  await store.exportTo(destination, true);

  assert.equal(await readFile(join(destination, ".llm-wiki", "search", "active.json"), "utf8"), "active");
  await assert.rejects(() => readFile(join(destination, ".llm-wiki", "bundle-state.json"), "utf8"), { code: "ENOENT" });
  await assert.rejects(() => readFile(join(destination, ".llm-wiki", "bundle.lock"), "utf8"), { code: "ENOENT" });
});

test("FilesystemBundleStore rejects invalid paths before creating its root", async () => {
  const parent = await tempBundleRoot();
  const root = join(parent, "missing-bundle");
  const store = new FilesystemBundleStore(root);

  await assert.rejects(
    () => store.commit({ expectedRevision: "0", writes: [{ path: "../outside.md", content: "unsafe" }], deletes: [] }),
    /Invalid bundle-relative path/,
  );
  await assert.rejects(() => access(root), { code: "ENOENT" });
});

test("FilesystemBundleStore rejects non-Markdown canonical writes before creating its root", async () => {
  const parent = await tempBundleRoot();
  const root = join(parent, "missing-bundle");
  const store = new FilesystemBundleStore(root);

  await assert.rejects(
    () =>
      store.commit({ expectedRevision: "0", writes: [{ path: "sources/data.txt", content: "unsafe" }], deletes: [] }),
    /Canonical Bundle documents must be Markdown/,
  );
  await assert.rejects(() => access(root), { code: "ENOENT" });
});

test("FilesystemBundleStore export rejects non-Markdown canonical files without copying documents", async () => {
  const root = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  await store.commit({
    expectedRevision: "0",
    writes: [{ path: "concepts/valid.md", content: "valid" }],
    deletes: [],
  });
  await writeFile(join(root, "sources", "corrupt.txt"), "corrupt", "utf8");
  const destination = join(await tempBundleRoot(), "destination");

  await assert.rejects(() => store.exportTo(destination, false), /Canonical Bundle documents must be Markdown/);
  await assert.rejects(() => access(destination), { code: "ENOENT" });
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
});

test("FilesystemBundleStore rejects symlink escapes without touching outside files", async () => {
  const root = await tempBundleRoot();
  const outside = await tempBundleRoot();
  const sentinel = join(outside, "sentinel.md");
  await writeFile(sentinel, "unchanged", "utf8");
  const store = new FilesystemBundleStore(root);
  await store.init();

  await symlink(outside, join(root, "sources", "escape"), "dir");
  const operations = [
    () => store.exists("sources/escape/sentinel.md"),
    () => store.read("sources/escape/sentinel.md"),
    () =>
      store.commit({
        expectedRevision: "0",
        writes: [{ path: "sources/escape/sentinel.md", content: "changed" }],
        deletes: [],
      }),
    () => store.commit({ expectedRevision: "0", writes: [], deletes: ["sources/escape/sentinel.md"] }),
  ];
  for (const operation of operations) {
    await assert.rejects(operation, /escapes approved root/);
  }

  assert.equal(await readFile(sentinel, "utf8"), "unchanged");
  await assert.rejects(() => readFile(join(outside, "created.md"), "utf8"), { code: "ENOENT" });
});

test("FilesystemBundleStore listing and export reject source symlink escapes", async () => {
  const root = await tempBundleRoot();
  const outside = await tempBundleRoot();
  await writeFile(join(outside, "outside.md"), "outside", "utf8");
  const store = new FilesystemBundleStore(root);
  await store.init();
  await symlink(outside, join(root, "concepts", "escape"), "dir");
  const destination = await tempBundleRoot();

  await assert.rejects(() => store.listMarkdownPaths(), /escapes approved root/);
  await assert.rejects(() => store.exportTo(destination, false), /escapes approved root/);
  await assert.rejects(() => readFile(join(destination, "concepts", "escape", "outside.md"), "utf8"), {
    code: "ENOENT",
  });
});

test("FilesystemBundleStore rejects a destination-root symlink into the bundle", async () => {
  const root = await tempBundleRoot();
  const outside = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  await store.commit({
    expectedRevision: "0",
    writes: [{ path: "concepts/original.md", content: "original" }],
    deletes: [],
  });
  const destinationLink = join(outside, "destination");
  await symlink(join(root, "concepts"), destinationLink, "dir");

  await assert.rejects(() => store.exportTo(destinationLink, false), /inside the bundle root/);
  assert.equal(await readFile(join(root, "concepts", "original.md"), "utf8"), "original");
});

test("FilesystemBundleStore export rejects a blocked destination ancestor without partial output", async () => {
  const root = await tempBundleRoot();
  const destination = await tempBundleRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  await store.commit({
    expectedRevision: "0",
    writes: [
      { path: "concepts/valid.md", content: "valid" },
      { path: "sources/evidence.md", content: "evidence" },
    ],
    deletes: [],
  });
  await writeFile(join(destination, "sources"), "blocked", "utf8");

  await assert.rejects(() => store.exportTo(destination, false), /Path ancestor is not a directory/);
  await assert.rejects(() => readFile(join(destination, "concepts", "valid.md"), "utf8"), { code: "ENOENT" });
});

test("FilesystemBundleStore export rejects destination symlink escapes without touching outside files", async () => {
  const root = await tempBundleRoot();
  const destination = await tempBundleRoot();
  const outside = await tempBundleRoot();
  const sentinel = join(outside, "sentinel.md");
  await writeFile(sentinel, "unchanged", "utf8");
  const store = new FilesystemBundleStore(root);
  await store.init();
  await store.commit({
    expectedRevision: "0",
    writes: [{ path: "concepts/escape/document.md", content: "safe content" }],
    deletes: [],
  });
  await mkdir(join(destination, "concepts"), { recursive: true });
  await symlink(outside, join(destination, "concepts", "escape"), "dir");

  await assert.rejects(() => store.exportTo(destination, false), /escapes approved root/);
  assert.equal(await readFile(sentinel, "utf8"), "unchanged");
  await assert.rejects(() => readFile(join(outside, "document.md"), "utf8"), { code: "ENOENT" });
});
