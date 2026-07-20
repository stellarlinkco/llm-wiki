/**
 * BundleStore conformance test suite.
 * Every BundleStore implementation MUST pass these tests.
 * Usage: runBundleStoreTests(createStore, "label")
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function tempBundleRoot() {
  return await mkdtemp(join(tmpdir(), "bundle-store-"));
}

/**
 * @param {() => import("../dist/index.js").BundleStore | Promise<import("../dist/index.js").BundleStore>} factory
 * @param {string} label
 */
export function runBundleStoreTests(factory, label) {
  test(`BundleStore conformance: ${label}`, async (t) => {
    /** @type {import("../dist/index.js").BundleStore} */
    let store;

    async function commit(writes = [], deletes = [], audit) {
      const snapshot = await store.snapshot();
      return await store.commit({
        expectedRevision: snapshot.revision,
        writes,
        deletes,
        ...(audit === undefined ? {} : { audit }),
      });
    }

    t.beforeEach(async () => {
      store = await factory(await tempBundleRoot());
      await store.init();
    });

    await t.test("starts with an empty revision-zero snapshot", async () => {
      assert.deepEqual(await store.snapshot(), { revision: "0", documents: [], indexPending: false });
    });

    await t.test("atomically commits documents, audit, revision, and index-pending state", async () => {
      const result = await commit([{ path: "sources/revised.md", content: "# Revised" }], [], {
        operation: "ingest",
        lines: ["Created: sources/revised.md"],
      });

      assert.equal(result.indexPending, true);
      assert.notEqual(result.revision, "0");
      const snapshot = await store.snapshot();
      assert.equal(snapshot.revision, result.revision);
      assert.equal(snapshot.indexPending, true);
      assert.deepEqual(snapshot.documents, [
        { path: "log.md", content: snapshot.documents.find((document) => document.path === "log.md").content },
        { path: "sources/revised.md", content: "# Revised" },
      ]);
      assert.match(await store.read("log.md"), /\* \*\*ingest\*\*:\s*Created: sources\/revised\.md/);

      assert.equal(await store.markIndexPublished("0"), false);
      assert.equal(await store.markIndexPublished(result.revision), true);
      assert.equal((await store.snapshot()).indexPending, false);
    });

    await t.test("rejects sequential stale writers before mutating canonical state", async () => {
      const initial = await store.snapshot();
      const committed = await store.commit({
        expectedRevision: initial.revision,
        writes: [{ path: "sources/revised.md", content: "# Revised" }],
        deletes: [],
      });

      await assert.rejects(
        () =>
          store.commit({
            expectedRevision: initial.revision,
            writes: [{ path: "sources/lost-update.md", content: "lost" }],
            deletes: [],
          }),
        (error) => error instanceof Error && error.name === "RevisionConflictError",
      );
      const current = await store.snapshot();
      assert.equal(current.revision, committed.revision);
      assert.equal(
        current.documents.some((document) => document.path === "sources/lost-update.md"),
        false,
      );
    });

    await t.test("allows exactly one of two concurrent writers for the same revision", async () => {
      const initial = await store.snapshot();
      const outcomes = await Promise.allSettled([
        store.commit({
          expectedRevision: initial.revision,
          writes: [{ path: "sources/first.md", content: "first" }],
          deletes: [],
        }),
        store.commit({
          expectedRevision: initial.revision,
          writes: [{ path: "sources/second.md", content: "second" }],
          deletes: [],
        }),
      ]);
      assert.equal(outcomes.filter((outcome) => outcome.status === "fulfilled").length, 1);
      assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 1);
      const documents = (await store.snapshot()).documents.map((document) => document.path);
      assert.equal(documents.includes("sources/first.md") && documents.includes("sources/second.md"), false);
    });

    await t.test("replaces and deletes canonical documents through one commit", async () => {
      await commit([{ path: "sources/v1.md", content: "v1" }]);
      await commit([{ path: "sources/v1.md", content: "v2" }]);
      assert.equal(await store.read("sources/v1.md"), "v2");
      await commit([], ["sources/v1.md"]);
      assert.equal(await store.exists("sources/v1.md"), false);
      await assert.rejects(
        () => store.read("sources/v1.md"),
        (error) => error instanceof Error && error.code === "ENOENT",
      );
    });

    await t.test("rejects noncanonical paths across canonical and projection operations", async () => {
      const invalidPaths = [
        "",
        "/absolute.md",
        "../outside.md",
        "sources/../outside.md",
        "sources\\outside.md",
        "sources//document.md",
        "sources/non-markdown.txt",
        ".llm-wiki/canonical.md",
      ];
      for (const path of invalidPaths) {
        await assert.rejects(() => store.exists(path));
        await assert.rejects(() => store.read(path));
        await assert.rejects(() =>
          store.commit({ expectedRevision: "0", writes: [{ path, content: "unsafe" }], deletes: [] }),
        );
        await assert.rejects(() => store.commit({ expectedRevision: "0", writes: [], deletes: [path] }));
      }
      await assert.rejects(() => store.writeProjection("search/active.json", "unsafe"));
      await assert.rejects(() => store.readProjection("search/active.json"));
    });

    await t.test("lists canonical Markdown paths in lexical order", async () => {
      await commit([
        { path: "sources/z.md", content: "z" },
        { path: "concepts/a.md", content: "a" },
      ]);
      assert.deepEqual(await store.listMarkdownPaths(), ["concepts/a.md", "sources/z.md"]);
    });

    await t.test("stages projections and activates only the current revision", async () => {
      const initial = await store.snapshot();
      await store.writeProjection(".llm-wiki/search/generations/one.json", "one");
      assert.equal(await store.activateProjection(".llm-wiki/search/active.json", "one", initial.revision), true);
      assert.equal(await store.readProjection(".llm-wiki/search/active.json"), "one");
      assert.equal((await store.snapshot()).indexPending, false);

      const committed = await store.commit({
        expectedRevision: initial.revision,
        writes: [{ path: "sources/changed.md", content: "changed" }],
        deletes: [],
      });
      assert.equal(await store.activateProjection(".llm-wiki/search/active.json", "stale", initial.revision), false);
      assert.equal(await store.readProjection(".llm-wiki/search/active.json"), "one");
      assert.equal(await store.activateProjection(".llm-wiki/search/active.json", "current", committed.revision), true);
      assert.equal(await store.readProjection(".llm-wiki/search/active.json"), "current");
    });

    await t.test("exports canonical documents to a filesystem directory", async () => {
      await commit([
        { path: "sources/a.md", content: "content a" },
        { path: "concepts/b.md", content: "content b" },
        { path: "index.md", content: "# Index" },
      ]);
      const dest = await tempBundleRoot();
      const copied = await store.exportTo(dest, false);
      assert.deepEqual(copied, ["concepts/b.md", "index.md", "sources/a.md"]);
      assert.equal(await readFile(join(dest, "sources/a.md"), "utf8"), "content a");
    });
  });
}
