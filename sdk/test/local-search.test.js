import test from "node:test";
import assert from "node:assert/strict";
import { LocalSearchAdapter } from "../dist/infrastructure/local-search.js";

class ProjectionStore {
  constructor() {
    this.root = "memory://local-search";
    this.projections = new Map();
    this.writeCount = 0;
    this.failWrite = undefined;
  }

  async readProjection(path) {
    const content = this.projections.get(path);
    if (content === undefined) {
      throw Object.assign(new Error(`ENOENT: no such projection, read '${path}'`), { code: "ENOENT" });
    }
    return content;
  }

  async writeProjection(path, content) {
    this.writeCount += 1;
    if (this.writeCount === this.failWrite) {
      throw new Error("injected projection write failure");
    }
    this.projections.set(path, content);
  }

  async activateProjection(path, content, expectedRevision) {
    this.writeCount += 1;
    if (this.writeCount === this.failWrite) {
      throw new Error("injected projection write failure");
    }
    if (expectedRevision === "stale") return false;
    this.projections.set(path, content);
    return true;
  }

  async projectionExists(path) {
    return this.projections.has(path);
  }
}

function document(path, content, options = {}) {
  return {
    path,
    title: path,
    type: options.type ?? "Concept",
    tags: options.tags ?? [],
    ...(options.sourceScope === undefined ? {} : { sourceScope: options.sourceScope }),
    ...(options.metadata === undefined ? {} : { metadata: options.metadata }),
    content,
    tokens: content.toLowerCase().split(/\s+/),
  };
}

test("LocalSearchAdapter publishes and searches only the active complete revision", async () => {
  const store = new ProjectionStore();
  const adapter = new LocalSearchAdapter(store);

  assert.equal(await adapter.activeRevision(), undefined);
  assert.deepEqual(await adapter.search("alpha"), []);

  await adapter.publish({ revision: "revision-1", documents: [document("concepts/alpha.md", "alpha body")] });
  assert.equal(await adapter.activeRevision(), "revision-1");
  assert.deepEqual(
    (await adapter.search("alpha")).map((result) => result.path),
    ["concepts/alpha.md"],
  );

  await adapter.publish({ revision: "revision-2", documents: [document("concepts/beta.md", "beta body")] });
  assert.equal(await adapter.activeRevision(), "revision-2");
  assert.deepEqual(await adapter.search("alpha"), []);
  assert.deepEqual(
    (await adapter.search("beta")).map((result) => result.path),
    ["concepts/beta.md"],
  );
});

test("LocalSearchAdapter applies type, tag, source scope, and metadata filters before the result limit", async () => {
  const store = new ProjectionStore();
  const adapter = new LocalSearchAdapter(store);
  await adapter.publish({
    revision: "filtered",
    documents: [
      document("sources/company.md", "company policy", {
        type: "Source Document",
        tags: ["company", "policy"],
        sourceScope: "company",
        metadata: { region: "cn", audience: ["internal", "admin"] },
      }),
      document("concepts/product.md", "product policy", {
        type: "Product",
        tags: ["product", "policy"],
        sourceScope: "product",
        metadata: { region: "us" },
      }),
    ],
  });

  assert.deepEqual(
    (
      await adapter.search("policy", {
        limit: 1,
        filters: {
          type: "Source Document",
          tags: ["company"],
          sourceScope: "company",
          metadata: { audience: "admin" },
        },
      })
    ).map((result) => result.path),
    ["sources/company.md"],
  );
  assert.deepEqual(await adapter.search("policy", { filters: { metadata: { region: "eu" } } }), []);
});

test("LocalSearchAdapter treats missing or corrupt active generations as inactive", async () => {
  const store = new ProjectionStore();
  const adapter = new LocalSearchAdapter(store);
  await adapter.publish({ revision: "current", documents: [document("concepts/current.md", "current body")] });
  const active = JSON.parse(store.projections.get(".llm-wiki/search/active.json"));

  store.projections.delete(active.generationPath);
  assert.equal(await adapter.activeRevision(), undefined);
  assert.deepEqual(await adapter.search("current"), []);

  store.projections.set(active.generationPath, "{");
  assert.equal(await adapter.activeRevision(), undefined);
  assert.deepEqual(await adapter.search("current"), []);
});

test("LocalSearchAdapter rejects stale activation without replacing the active generation", async () => {
  const store = new ProjectionStore();
  const adapter = new LocalSearchAdapter(store);
  await adapter.publish({ revision: "current", documents: [document("concepts/current.md", "current body")] });

  await assert.rejects(
    adapter.publish({ revision: "stale", documents: [document("concepts/stale.md", "stale body")] }),
    /stale Bundle revision/,
  );
  assert.equal(await adapter.activeRevision(), "current");
  assert.deepEqual(
    (await adapter.search("current")).map((result) => result.path),
    ["concepts/current.md"],
  );
});

test("LocalSearchAdapter keeps the old generation active when staging or activation fails", async () => {
  const store = new ProjectionStore();
  const adapter = new LocalSearchAdapter(store);
  await adapter.publish({ revision: "stable", documents: [document("concepts/stable.md", "stable body")] });

  store.failWrite = store.writeCount + 1;
  await assert.rejects(
    adapter.publish({ revision: "failed-stage", documents: [document("concepts/staged.md", "staged body")] }),
    /injected projection write failure/,
  );
  assert.equal(await adapter.activeRevision(), "stable");
  assert.deepEqual(
    (await adapter.search("stable")).map((result) => result.path),
    ["concepts/stable.md"],
  );

  store.failWrite = store.writeCount + 2;
  await assert.rejects(
    adapter.publish({ revision: "failed-activation", documents: [document("concepts/next.md", "next body")] }),
    /injected projection write failure/,
  );
  assert.equal(await adapter.activeRevision(), "stable");
  assert.deepEqual(
    (await adapter.search("stable")).map((result) => result.path),
    ["concepts/stable.md"],
  );
  assert.deepEqual(await adapter.search("next"), []);
});
