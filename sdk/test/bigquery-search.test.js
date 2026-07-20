import { test, assert, tempRoot, createKnowledgeBase, writeFile, join } from "./helpers.js";
import { BigQuerySearchAdapter } from "../dist/infrastructure/bigquery-search.js";
import { FilesystemBundleStore } from "../dist/infrastructure/filesystem-store.js";

class FakeBigQueryClient {
  constructor() {
    this.rows = [];
    this.calls = [];
    this.failNextExecute = false;
  }

  async execute(request) {
    this.calls.push({ kind: "execute", ...request });
    if (this.failNextExecute) {
      this.failNextExecute = false;
      throw new Error("injected BigQuery staging failure");
    }

    const bundleId = request.params?.bundle_id;
    const revision = request.params?.revision;
    const generationId = request.params?.generation_id;
    const rows = request.params?.rows;
    const nextRows = /DELETE/i.test(request.query)
      ? this.rows.filter((row) => row.bundle_id !== bundleId || row.generation_id !== generationId)
      : [...this.rows];
    if (Array.isArray(rows)) {
      nextRows.push(...rows);
    }
    this.rows = nextRows;
  }

  async query(request) {
    this.calls.push({ kind: "query", ...request });
    const bundleId = request.params?.bundle_id;
    const revision = request.params?.revision;
    const generationId = request.params?.generation_id;
    const queryText = String(request.params?.query_text ?? "");
    const tokens = queryText.toLowerCase().split(/\s+/).filter(Boolean);
    const limit = Number(request.params?.limit ?? this.rows.length);
    const offset = Number(request.params?.offset ?? 0);
    return this.rows
      .filter((row) => row.bundle_id === bundleId && row.revision === revision && row.generation_id === generationId)
      .filter((row) => matchesFilters(row, request.params))
      .filter((row) => {
        const searchableText = `${row.title} ${row.content} ${(row.tags ?? []).join(" ")}`.toLowerCase();
        return tokens.length === 0 || tokens.some((token) => searchableText.includes(token));
      })
      .slice(offset, offset + limit)
      .map((row, index) => ({
        bundle_id: row.bundle_id,
        revision: row.revision,
        generation_id: row.generation_id,
        path: row.path,
        title: row.title,
        type: row.type,
        score: row.score ?? 1 - (offset + index) * 0.1,
        snippet: row.snippet ?? row.content.slice(0, 80),
        tags: row.tags ?? [],
        content: row.content,
      }));
  }
}

function matchesFilters(row, params = {}) {
  if (params.filter_type !== undefined && row.type !== params.filter_type) return false;
  if (params.filter_tags !== undefined && !params.filter_tags.every((tag) => (row.tags ?? []).includes(tag)))
    return false;
  if (params.filter_source_scope !== undefined && row.source_scope !== params.filter_source_scope) return false;
  return Object.keys(params)
    .filter((key) => key.startsWith("filter_metadata_path_"))
    .every((key) => {
      const index = key.slice("filter_metadata_path_".length);
      const expected = params[`filter_metadata_values_${index}`] ?? [];
      const path = String(params[key]);
      const metadataKey = JSON.parse(path.slice(2));
      const actual = row.metadata?.[metadataKey];
      const values = Array.isArray(actual) ? actual : actual === undefined ? [] : [actual];
      return [...new Set(expected)].every((value) => values.includes(value));
    });
}

function document(path, content, { title = path, type = "Concept", tags = [], sourceScope, metadata } = {}) {
  return {
    path,
    title,
    type,
    tags,
    ...(sourceScope === undefined ? {} : { sourceScope }),
    ...(metadata === undefined ? {} : { metadata }),
    content,
    tokens: content.toLowerCase().split(/\s+/),
  };
}

async function commitDocuments(store, documents) {
  const snapshot = await store.snapshot();
  return await store.commit({ expectedRevision: snapshot.revision, writes: documents, deletes: [] });
}

test("BigQuerySearchAdapter publishes rows under a revisioned bundle generation", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const client = new FakeBigQueryClient();
  const adapter = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });

  await adapter.publish({
    revision: "0",
    documents: [
      document("concepts/retrieved.md", "Retrieved concept body for search.", {
        title: "Retrieved Concept",
        tags: ["geo"],
      }),
    ],
  });

  assert.equal(client.rows.length, 1);
  assert.equal(client.rows[0].bundle_id, "tenant-a");
  assert.equal(client.rows[0].revision, "0");
  assert.equal(client.rows[0].path, "concepts/retrieved.md");
  assert.equal(await adapter.activeRevision(), "0");
  assert.equal(client.calls.filter((call) => call.kind === "execute").length, 1);
  assert.match(client.calls[0].query, /BEGIN TRANSACTION/i);
  assert.match(client.calls[0].query, /COMMIT TRANSACTION/i);
  assert.doesNotMatch(client.calls[0].query, /DELETE\s+FROM/i);
});

test("BigQuerySearchAdapter searches only the active revision and filters title, content, and tags", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const firstCommit = await commitDocuments(store, [
    { path: "concepts/title.md", content: "title" },
    { path: "concepts/content.md", content: "content" },
    { path: "concepts/tagged.md", content: "tagged" },
  ]);
  const client = new FakeBigQueryClient();
  const adapter = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });

  await adapter.publish({
    revision: firstCommit.revision,
    documents: [
      document("concepts/title.md", "Unmatched body.", { title: "Alpha title" }),
      document("concepts/content.md", "Omega body.", { title: "Unmatched title" }),
      document("concepts/tagged.md", "Unmatched body.", { title: "Unmatched title", tags: ["taxonomy"] }),
    ],
  });
  const secondCommit = await commitDocuments(store, [{ path: "concepts/current.md", content: "current" }]);
  await adapter.publish({
    revision: secondCommit.revision,
    documents: [document("concepts/current.md", "Current generation only.")],
  });

  assert.equal(await adapter.activeRevision(), secondCommit.revision);
  assert.deepEqual(await adapter.search("alpha", { limit: 5 }), []);
  assert.deepEqual(
    (await adapter.search("current", { limit: 5 })).map((result) => result.path),
    ["concepts/current.md"],
  );
  const searchCall = client.calls.find((call) => call.kind === "query" && call.params?.query_text === "current");
  assert.ok(searchCall, "expected a BigQuery search request");
  assert.equal(searchCall.params.revision, secondCommit.revision);
  assert.match(searchCall.query, /generation_id/i);
  assert.match(searchCall.query, /ORDER BY score DESC, path ASC/i);
  assert.match(searchCall.query, /bundle_id = @bundle_id/);
  assert.match(searchCall.query, /revision = @revision/);
  assert.match(searchCall.query, /@query_tokens/);
  assert.match(searchCall.query, /title/i);
  assert.match(searchCall.query, /content/i);
  assert.match(searchCall.query, /tags/i);
  assert.doesNotMatch(searchCall.query, /@query_text\s*!=\s*''/);
});

test("BigQuerySearchAdapter parameterizes and applies all supported filters", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const committed = await commitDocuments(store, [
    { path: "sources/company.md", content: "company policy" },
    { path: "concepts/product.md", content: "product policy" },
  ]);
  const client = new FakeBigQueryClient();
  const adapter = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  await adapter.publish({
    revision: committed.revision,
    documents: [
      document("sources/company.md", "company policy", {
        type: "Source Document",
        tags: ["company", "policy"],
        sourceScope: "company",
        metadata: { region: "cn", audience: ["internal", "admin", "admin"], "owner.team": "knowledge", role: "admin" },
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
        filters: {
          type: "Source Document",
          tags: ["company"],
          sourceScope: "company",
          metadata: { audience: "admin", region: "cn", "owner.team": "knowledge", role: "admin" },
        },
      })
    ).map((result) => result.path),
    ["sources/company.md"],
  );
  const call = client.calls.at(-1);
  assert.match(call.query, /type = @filter_type/);
  assert.match(call.query, /@filter_tags/);
  assert.match(call.query, /@filter_source_scope/);
  assert.match(call.query, /JSON_VALUE_ARRAY\(metadata/);
  assert.match(call.query, /JSON_VALUE\(metadata/);
  assert.equal(call.params.filter_metadata_path_0, '$."audience"');
  assert.deepEqual(call.params.filter_metadata_values_0, ["admin"]);
  assert.equal(call.params.filter_metadata_path_1, '$."owner.team"');
  assert.deepEqual(call.params.filter_metadata_values_1, ["knowledge"]);
  assert.equal(call.params.filter_metadata_path_2, '$."region"');
  assert.deepEqual(call.params.filter_metadata_values_2, ["cn"]);
  assert.equal(call.params.filter_metadata_path_3, '$."role"');
  assert.deepEqual(call.params.filter_metadata_values_3, ["admin"]);
});

test("BigQuerySearchAdapter ignores an active generation owned by a different namespace", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const committed = await commitDocuments(store, [{ path: "concepts/current.md", content: "current" }]);
  const client = new FakeBigQueryClient();
  const first = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  await first.publish({ revision: committed.revision, documents: [document("concepts/current.md", "current body")] });
  const second = new BigQuerySearchAdapter({
    bundleId: "tenant-b",
    tableFqn: "project.dataset.other_index",
    store,
    client,
  });

  assert.equal(await second.activeRevision(), undefined);
  assert.deepEqual(await second.search("current"), []);
});

test("BigQuerySearchAdapter rejects stale activation without replacing the active generation", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const committed = await commitDocuments(store, [{ path: "concepts/current.md", content: "current" }]);
  const client = new FakeBigQueryClient();
  const adapter = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  await adapter.publish({ revision: committed.revision, documents: [document("concepts/current.md", "current body")] });

  await assert.rejects(
    adapter.publish({ revision: "0", documents: [document("concepts/stale.md", "stale body")] }),
    /stale Bundle revision/,
  );
  assert.equal(await adapter.activeRevision(), committed.revision);
  assert.deepEqual(
    (await adapter.search("current")).map((result) => result.path),
    ["concepts/current.md"],
  );
});

test("BigQuerySearchAdapter keeps the old revision active when staging or activation fails", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const stableCommit = await commitDocuments(store, [
    { path: "concepts/stable.md", content: "stable" },
    { path: "concepts/staged.md", content: "staged" },
    { path: "concepts/next.md", content: "next" },
  ]);
  const client = new FakeBigQueryClient();
  const adapter = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  await adapter.publish({
    revision: stableCommit.revision,
    documents: [document("concepts/stable.md", "stable body")],
  });

  client.failNextExecute = true;
  await assert.rejects(
    adapter.publish({ revision: "failed-stage", documents: [document("concepts/staged.md", "staged body")] }),
    /injected BigQuery staging failure/,
  );
  assert.equal(await adapter.activeRevision(), stableCommit.revision);
  assert.deepEqual(
    (await adapter.search("stable")).map((result) => result.path),
    ["concepts/stable.md"],
  );

  const activateProjection = store.activateProjection.bind(store);
  let failActivation = true;
  store.activateProjection = async (path, content, revision) => {
    if (failActivation) {
      failActivation = false;
      throw new Error("injected activation failure");
    }
    return await activateProjection(path, content, revision);
  };
  await assert.rejects(
    adapter.publish({ revision: stableCommit.revision, documents: [document("concepts/next.md", "next body")] }),
    /injected activation failure/,
  );
  store.activateProjection = activateProjection;

  assert.equal(await adapter.activeRevision(), stableCommit.revision);
  assert.deepEqual(
    (await adapter.search("stable")).map((result) => result.path),
    ["concepts/stable.md"],
  );
  assert.deepEqual(await adapter.search("next"), []);
  assert.ok(client.rows.some((row) => row.revision === stableCommit.revision));
});

test("KnowledgeBase.search does not republish BigQuery adapter when its revision is active", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const client = new FakeBigQueryClient();
  const search = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  const kb = await createKnowledgeBase({ store, search });
  await kb.writeConcept({
    path: "concepts/searchable.md",
    title: "Searchable",
    body: "Needle content for search.",
  });

  await kb.search("needle");
  await kb.search("needle");

  const stageCalls = client.calls.filter((call) => call.kind === "execute" && /INSERT INTO/i.test(call.query));
  assert.equal(stageCalls.length, 1);
});

test("BigQuerySearchAdapter backfills readable results after an unreadable ranked row", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const committed = await commitDocuments(store, [{ path: "concepts/readable.md", content: "alpha" }]);
  const client = new FakeBigQueryClient();
  const adapter = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  await adapter.publish({
    revision: committed.revision,
    documents: [
      document("concepts/unreadable.md", "alpha", { title: "Unreadable" }),
      document("concepts/readable.md", "alpha", { title: "Readable" }),
    ],
  });

  assert.deepEqual(
    (await adapter.search("alpha", { limit: 1 })).map((result) => result.path),
    ["concepts/readable.md"],
  );
  const calls = client.calls.filter((call) => call.kind === "query" && call.params?.query_text === "alpha");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].params.offset, 1);
});

test("BigQuerySearchAdapter rejects cross-bundle, inactive, and unreadable rows", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const activeCommit = await commitDocuments(store, [{ path: "concepts/retrieved.md", content: "retrieved" }]);
  const client = new FakeBigQueryClient();
  const adapter = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  await adapter.publish({
    revision: activeCommit.revision,
    documents: [
      document("concepts/retrieved.md", "Retrieved concept body for search.", { title: "Retrieved Concept" }),
      document("concepts/missing-local.md", "Missing local body for search.", { title: "Missing Local" }),
    ],
  });
  client.rows.push({
    bundle_id: "tenant-b",
    revision: activeCommit.revision,
    path: "concepts/other-bundle.md",
    title: "Other Bundle",
    type: "Concept",
    tags: [],
    content: "Other bundle body for search.",
  });

  const results = await adapter.search("retrieved search", { limit: 5 });

  assert.deepEqual(
    results.map((result) => result.path),
    ["concepts/retrieved.md"],
  );
  assert.equal(results[0]?.title, "Retrieved Concept");
  assert.equal(typeof results[0]?.score, "number");
  assert.ok(Array.isArray(results[0]?.tags));
});

test("KnowledgeBase.query keeps citation integrity with BigQuerySearchAdapter", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nClean Architecture separates domain logic from infrastructure.\n", "utf8");
  const client = new FakeBigQueryClient();
  const store = new FilesystemBundleStore(root);
  await store.init();
  const search = new BigQuerySearchAdapter({
    bundleId: "tenant-a",
    tableFqn: "project.dataset.search_index",
    store,
    client,
  });
  const provider = {
    async generate() {
      return {
        text: "See [missing](concepts/not-retrieved.md) and [ok](sources/architecture.md).",
        citations: ["concepts/not-retrieved.md", "sources/architecture.md"],
      };
    },
  };

  const kb = await createKnowledgeBase({ store, llm: provider, search });
  await kb.ingest({ path: source });
  const answer = await kb.query("What does Clean Architecture separate?");

  assert.deepEqual(answer.citations, ["sources/architecture.md"]);
  assert.match(answer.text, /\[ok\]\(sources\/architecture\.md\)/);
  assert.doesNotMatch(answer.text, /concepts\/not-retrieved\.md/);
});
