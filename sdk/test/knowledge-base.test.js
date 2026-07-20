import {
  test,
  assert,
  readFile,
  writeFile,
  readdir,
  mkdir,
  dirname,
  join,
  fileURLToPath,
  mkdtemp,
  rm,
  resolve,
  tmpdir,
  tempRoot,
  wrappingBundleStore,
  withUrlRequester,
  pdfFixture,
  docxFixture,
  pptxFixture,
  revisionSearch,
  AnthropicProvider,
  createKnowledgeBase,
  KnowledgeBase,
  ConfigurationError,
  DefaultSourceParser,
  FilesystemBundleStore,
  OpenAIProvider,
  openKnowledgeBase,
  ParserError,
  setUrlHostResolverForTesting,
  setUrlRequesterForTesting,
  StaleIndexError,
} from "./helpers.js";

test("createKnowledgeBase composes the default Node adapters", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const status = await kb.status();
  assert.equal(status.root, root);
  assert.equal(status.concepts, 0);
  assert.deepEqual((await readdir(root)).sort(), [
    ".llm-wiki",
    "concepts",
    "index.md",
    "log.md",
    "references",
    "sources",
  ]);
  assert.match(await readFile(join(root, "index.md"), "utf8"), /okf_version: "0.1"/);
});

test("createKnowledgeBase rejects options that provide both root and store", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(await tempRoot());

  await assert.rejects(createKnowledgeBase({ root, store }), /Exactly one of root or store is required/);
});

test("KnowledgeBase.create initializes a fully injected set of domain ports", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  const parser = new DefaultSourceParser();
  const indexed = [];
  const search = revisionSearch();

  const kb = await KnowledgeBase.create({ store, parser, search });

  assert.equal((await kb.status()).root, root);
  assert.match(await readFile(join(root, "index.md"), "utf8"), /okf_version: "0.1"/);
});

test("KnowledgeBase.create keeps committed initialization when initial index publication fails", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  let publicationAttempts = 0;
  const search = {
    async publish() {
      publicationAttempts += 1;
      throw new Error("initial index unavailable");
    },
    async activeRevision() {
      return undefined;
    },
    async search() {
      return [];
    },
  };

  const kb = await KnowledgeBase.create({ store, parser: new DefaultSourceParser(), search });

  assert.equal(publicationAttempts, 1);
  assert.match(await readFile(join(root, "index.md"), "utf8"), /Knowledge Bundle/);
  assert.equal((await store.snapshot()).indexPending, true);
  assert.equal((await kb.status()).searchIndexExists, false);
});

test("KnowledgeBase exposes optimistic canonical mutations through status revisions", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const initial = await kb.status();

  const created = await kb.writeConcept({
    path: "concepts/current.md",
    title: "Current",
    body: "Current body.",
    expectedRevision: initial.revision,
  });
  const afterCreate = await kb.status();
  const logBeforeConflict = await readFile(join(root, "log.md"), "utf8");
  const rejected = await kb.writeConcept({
    path: "concepts/stale.md",
    title: "Stale",
    body: "Stale body.",
    expectedRevision: initial.revision,
  });

  assert.deepEqual(created.failed, []);
  assert.notEqual(afterCreate.revision, initial.revision);
  assert.equal(rejected.failed[0]?.code, "revision_conflict");
  assert.deepEqual(rejected.created, []);
  assert.equal(await kb.getSource("sources/missing.md"), undefined);
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/stale.md"),
    false,
  );
  assert.equal(await readFile(join(root, "log.md"), "utf8"), logBeforeConflict);
});

test("stale expected revisions reject before source parsing", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  let parses = 0;
  const parser = {
    async parse() {
      parses += 1;
      return { title: "Source", description: "", body: "Body." };
    },
  };
  const kb = await KnowledgeBase.create({ store, parser, search: revisionSearch() });
  const staleRevision = (await kb.status()).revision;
  await kb.writeConcept({ path: "concepts/advance.md", title: "Advance", body: "Advance." });

  const rejected = await kb.ingest({ path: "ignored.md", expectedRevision: staleRevision });

  assert.equal(rejected.failed[0]?.code, "revision_conflict");
  assert.equal(parses, 0);
});

test("query and synthesize retain the immutable search snapshot after retrieval", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  const guardedStore = wrappingBundleStore(store, async (commit) => await store.commit(commit));
  guardedStore.read = async () => {
    throw new Error("query and synthesize must not read live canonical documents after search");
  };
  let activeRevision;
  const search = {
    async publish(publication) {
      activeRevision = publication.revision;
    },
    async activeRevision() {
      return activeRevision;
    },
    async search() {
      return [
        {
          path: "sources/immutable.md",
          title: "Immutable source",
          type: "Source Document",
          score: 1,
          snippet: "Snapshot-only evidence.",
          tags: [],
        },
      ];
    },
  };
  const prompts = [];
  const llm = {
    async generate(request) {
      prompts.push(request.messages.at(-1)?.content ?? "");
      return request.structuredOutput === undefined
        ? { text: "[Source](sources/immutable.md)", citations: ["sources/immutable.md"] }
        : {
            text: "",
            json: {
              concepts: [
                {
                  path: "concepts/from-snapshot.md",
                  title: "From snapshot",
                  body: "Derived only from snapshot evidence.",
                  sourcePaths: ["sources/immutable.md"],
                },
              ],
            },
          };
    },
  };
  const kb = await KnowledgeBase.create({ store: guardedStore, parser: new DefaultSourceParser(), search, llm });
  const beforeSource = await store.snapshot();
  await store.commit({
    expectedRevision: beforeSource.revision,
    writes: [
      {
        path: "sources/immutable.md",
        content: "---\ntitle: Immutable source\ntype: Source Document\n---\n\nSnapshot-only evidence.",
      },
    ],
    deletes: [],
  });

  const answer = await kb.query("What evidence exists?");
  const synthesis = await kb.synthesize({ query: "What evidence exists?", instructions: "Create a concept." });

  assert.deepEqual(answer.citations, ["sources/immutable.md"]);
  assert.deepEqual(synthesis.failed, []);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((prompt) => prompt.includes("Snapshot-only evidence.")));
});

test("query uses only filtered and bounded context paths for citations", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  let activeRevision;
  const search = {
    capabilities: { filters: ["type"] },
    async publish(publication) {
      activeRevision = publication.revision;
    },
    async activeRevision() {
      return activeRevision;
    },
    async search() {
      return [
        {
          path: "sources/allowed.md",
          title: "Allowed",
          type: "Source Document",
          score: 2,
          snippet: "allowed",
          tags: [],
        },
        { path: "concepts/blocked.md", title: "Blocked", type: "Concept", score: 1, snippet: "blocked", tags: [] },
      ];
    },
  };
  const requests = [];
  const kb = await KnowledgeBase.create({
    store,
    parser: new DefaultSourceParser(),
    search,
    llm: {
      async generate(request) {
        requests.push(request);
        return {
          text: "[Allowed](sources/allowed.md) [Blocked](concepts/blocked.md)",
          citations: ["sources/allowed.md", "concepts/blocked.md"],
        };
      },
    },
  });
  const snapshot = await store.snapshot();
  await store.commit({
    expectedRevision: snapshot.revision,
    writes: [
      { path: "sources/allowed.md", content: "---\ntitle: Allowed\ntype: Source Document\n---\n\nAllowed evidence." },
      { path: "concepts/blocked.md", content: "---\ntitle: Blocked\ntype: Concept\n---\n\nBlocked evidence." },
    ],
    deletes: [],
  });

  const answer = await kb.query("Which evidence?", {
    filters: { type: "Source Document" },
    context: { maxDocuments: 1, maxCharacters: 30 },
  });

  assert.match(requests[0]?.messages.at(-1)?.content ?? "", /sources\/allowed\.md/);
  assert.doesNotMatch(requests[0]?.messages.at(-1)?.content ?? "", /Blocked/);
  assert.deepEqual(answer.citations, ["sources/allowed.md"]);
  assert.equal(answer.metadata.context.retained[0]?.truncated, true);
  assert.deepEqual(answer.metadata.context.omitted, [{ path: "concepts/blocked.md", reason: "document_limit" }]);
});

test("query context budget bounds the final serialized context", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  let activeRevision;
  const search = {
    async publish(publication) {
      activeRevision = publication.revision;
    },
    async activeRevision() {
      return activeRevision;
    },
    async search() {
      return [{ path: "concepts/budget.md", title: "Budget", type: "Concept", score: 1, snippet: "budget", tags: [] }];
    },
  };
  const requests = [];
  const kb = await KnowledgeBase.create({
    store,
    parser: new DefaultSourceParser(),
    search,
    llm: {
      async generate(request) {
        requests.push(request);
        return { text: "", citations: [] };
      },
    },
  });
  const snapshot = await store.snapshot();
  await store.commit({
    expectedRevision: snapshot.revision,
    writes: [{ path: "concepts/budget.md", content: "---\ntype: Concept\ntitle: Budget\n---\n\nBudget body." }],
    deletes: [],
  });

  const answer = await kb.query("budget", { context: { maxDocuments: 1, maxCharacters: 10 } });

  const userMessage = requests[0]?.messages.at(-1)?.content ?? "";
  const context = userMessage.split("Context:\n", 2)[1] ?? "";
  assert.ok(context.length <= 10);
  assert.equal(answer.metadata.context.usedCharacters, context.length);
});

test("StaleIndexError is available from the public package entry point", () => {
  assert.equal(typeof StaleIndexError, "function");
});

test("search retries when a concurrent commit invalidates its active generation", async () => {
  const root = await tempRoot();
  const baseStore = new FilesystemBundleStore(root);
  let searches = 0;
  let kb;
  const search = {
    active: undefined,
    async publish(publication) {
      this.active = publication.revision;
    },
    async activeRevision() {
      return this.active;
    },
    async search() {
      searches += 1;
      if (searches === 1) {
        await kb.writeConcept({ path: "concepts/concurrent.md", title: "Concurrent", body: "New revision." });
      }
      return [];
    },
  };
  kb = await KnowledgeBase.create({ store: baseStore, parser: new DefaultSourceParser(), search });
  await kb.writeConcept({ path: "concepts/current.md", title: "Current", body: "Current revision." });

  await kb.search("current");

  assert.equal(searches, 2);
  assert.equal(search.active, (await kb.status()).revision);
});

test("search rebuilds the default local index when its active generation is missing", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({
    path: "concepts/resilient.md",
    title: "Resilient",
    body: "Resilient search evidence.",
  });
  const active = JSON.parse(await readFile(join(root, ".llm-wiki", "search", "active.json"), "utf8"));
  await rm(join(root, active.generationPath));

  assert.deepEqual(
    (await kb.search("resilient")).map((result) => result.path),
    ["concepts/resilient.md"],
  );
});

test("ingest creates a conformant OKF source concept and searchable index without an LLM", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(
    source,
    "# Architecture\n\nClean Architecture keeps domain logic independent from infrastructure.\n",
    "utf8",
  );

  const kb = await createKnowledgeBase({ root });
  const changeSet = await kb.ingest({ path: source });

  assert.deepEqual(changeSet.failed, []);
  assert.equal(changeSet.created.length, 1);

  const sourceDoc = await readFile(join(root, "sources", "architecture.md"), "utf8");
  assert.match(sourceDoc, /^---\ntype: Source Document\n/m);
  assert.match(sourceDoc, /title: Architecture/);
  assert.match(sourceDoc, /resource:/);
  assert.match(sourceDoc, /content_hash:/);

  const validation = await kb.validate();
  assert.deepEqual(validation.errors, []);

  const results = await kb.search("domain infrastructure");
  assert.equal(results.length, 1);
  assert.equal(results[0].path, "sources/architecture.md");
  assert.equal(results[0].type, "Source Document");
  assert.match(results[0].snippet, /domain logic independent/);
});

test("removeSource deletes the source, marks dependent concepts stale, audits, and reindexes once", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "retired-product.md");
  await writeFile(source, "# Retired Product\n\nThe cobalt appliance is retired.\n", "utf8");
  const indexedGenerations = [];
  const search = {
    async publish(publication) {
      indexedGenerations.push(publication.documents.map((document) => document.path));
    },
    async activeRevision() {
      return "test-revision";
    },
    async search() {
      return [];
    },
  };
  const kb = await createKnowledgeBase({ root, search });
  const ingest = await kb.ingest({ path: source });
  const sourcePath = ingest.created[0];
  await kb.writeConcept({
    path: "concepts/product-status.md",
    title: "Product Status",
    body: "The cobalt appliance lifecycle is documented here.",
    sourcePaths: [sourcePath],
  });
  const logBefore = await readFile(join(root, "log.md"), "utf8");
  const indexCallsBefore = indexedGenerations.length;

  const changeSet = await kb.removeSource({ path: sourcePath });

  assert.deepEqual(changeSet.deleted, [sourcePath]);
  assert.deepEqual(changeSet.stale, ["concepts/product-status.md"]);
  assert.deepEqual(changeSet.failed, []);
  await assert.rejects(() => readFile(join(root, sourcePath), "utf8"), { code: "ENOENT" });
  const concept = await readFile(join(root, "concepts", "product-status.md"), "utf8");
  assert.match(concept, /^stale: "true"$/m);
  assert.match(concept, /^stale_reason: source_removed$/m);
  assert.match(concept, /^stale_source_paths: \[sources\/retired-product\.md\]$/m);
  assert.match(concept, /The cobalt appliance lifecycle is documented here/);
  assert.equal(indexedGenerations.length, indexCallsBefore + 1);
  assert.ok(!indexedGenerations.at(-1).includes(sourcePath));
  assert.ok(indexedGenerations.at(-1).includes("concepts/product-status.md"));
  const logAfter = await readFile(join(root, "log.md"), "utf8");
  assert.equal(logAfter.slice(logBefore.length).match(/\* \*\*removeSource\*\*/g)?.length, 1);
});

test("removeSource skips a missing source and rejects a non-source document without side effects", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const logBefore = await readFile(join(root, "log.md"), "utf8");

  const missing = await kb.removeSource({ path: "sources/missing.md" });
  assert.deepEqual(missing.skipped, ["sources/missing.md"]);
  assert.deepEqual(missing.deleted, []);

  await writeFile(
    join(root, "sources", "wrong-type.md"),
    "---\ntype: Concept\ntitle: Wrong Type\n---\n\nKeep me.\n",
    "utf8",
  );
  const wrongType = await kb.removeSource({ path: "sources/wrong-type.md" });
  assert.deepEqual(wrongType.deleted, []);
  assert.equal(wrongType.failed[0]?.code, "document_type_mismatch");
  assert.match(await readFile(join(root, "sources", "wrong-type.md"), "utf8"), /Keep me/);
  assert.equal(await readFile(join(root, "log.md"), "utf8"), logBefore);
});

test("removeConcept deletes only a concept and updates audit and retrieval", async () => {
  const root = await tempRoot();
  const indexedGenerations = [];
  const search = {
    async publish(publication) {
      indexedGenerations.push(publication.documents.map((document) => document.path));
    },
    async activeRevision() {
      return "test-revision";
    },
    async search() {
      return [];
    },
  };
  const kb = await createKnowledgeBase({ root, search });
  await kb.writeConcept({
    path: "concepts/remove-me.md",
    title: "Remove Me",
    body: "This concept will be removed.",
  });
  const indexCallsBefore = indexedGenerations.length;

  const changeSet = await kb.removeConcept({ path: "concepts/remove-me.md" });

  assert.deepEqual(changeSet.deleted, ["concepts/remove-me.md"]);
  assert.deepEqual(changeSet.stale, []);
  await assert.rejects(() => readFile(join(root, "concepts", "remove-me.md"), "utf8"), { code: "ENOENT" });
  assert.equal(indexedGenerations.length, indexCallsBefore + 1);
  assert.ok(!indexedGenerations.at(-1).includes("concepts/remove-me.md"));
  assert.match(
    await readFile(join(root, "log.md"), "utf8"),
    /\* \*\*removeConcept\*\*: Deleted: concepts\/remove-me\.md/,
  );
});

test("removeConcept preserves canonical state when its revision commit is rejected", async () => {
  const root = await tempRoot();
  const baseStore = new FilesystemBundleStore(root);
  let rejectDeletion = false;
  const store = wrappingBundleStore(baseStore, async (request) => {
    if (rejectDeletion && request.deletes.includes("concepts/false-delete.md")) throw new Error("delete unavailable");
    return await baseStore.commit(request);
  });
  const kb = await KnowledgeBase.create({ store, parser: new DefaultSourceParser(), search: revisionSearch() });
  await kb.writeConcept({ path: "concepts/false-delete.md", title: "False Delete", body: "Body." });
  const logBefore = await baseStore.read("log.md");
  rejectDeletion = true;

  const result = await kb.removeConcept({ path: "concepts/false-delete.md" });

  assert.equal(result.failed[0]?.code, "commit_failed");
  assert.deepEqual(result.deleted, []);
  assert.equal(await baseStore.exists("concepts/false-delete.md"), true);
  assert.equal(await baseStore.read("log.md"), logBefore);
});

test("removeConcept skips missing paths and rejects source documents", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "source-in-concepts.md");
  await writeFile(source, "# Source\n\nSource body.\n", "utf8");

  const missing = await kb.removeConcept({ path: "concepts/missing.md" });
  assert.deepEqual(missing.skipped, ["concepts/missing.md"]);

  await kb.ingest({ path: source });
  const sourceDocument = await readFile(join(root, "sources", "source-in-concepts.md"), "utf8");
  await writeFile(join(root, "concepts", "wrong-type.md"), sourceDocument, "utf8");
  const wrongType = await kb.removeConcept({ path: "concepts/wrong-type.md" });
  assert.deepEqual(wrongType.deleted, []);
  assert.equal(wrongType.failed[0]?.code, "document_type_mismatch");
  assert.match(await readFile(join(root, "concepts", "wrong-type.md"), "utf8"), /^type: Source Document$/m);
});

test("removeSource marks normalized source_paths and body citation dependents stale", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "evidence.md");
  await writeFile(source, "# Evidence\n\nEvidence body.\n", "utf8");
  const kb = await createKnowledgeBase({ root });
  const ingest = await kb.ingest({ path: source });
  const sourcePath = ingest.created[0];
  await kb.writeConcept({
    path: "concepts/root-relative.md",
    title: "Root Relative",
    body: "Uses metadata provenance.",
    sourcePaths: [`/${sourcePath}`],
  });
  await kb.writeConcept({
    path: "concepts/body-citation.md",
    title: "Body Citation",
    body: `Uses [Evidence](../${sourcePath}).`,
  });

  const removed = await kb.removeSource({ path: sourcePath });

  assert.deepEqual(removed.stale, ["concepts/body-citation.md", "concepts/root-relative.md"]);
});

test("removeSource projects HTML citations but ignores unused reference definitions", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "html-evidence.md");
  await writeFile(source, "# Evidence\n\nEvidence body.\n", "utf8");
  const kb = await createKnowledgeBase({ root });
  const ingest = await kb.ingest({ path: source });
  const sourcePath = ingest.created[0];
  await kb.writeConcept({
    path: "concepts/html-citation.md",
    title: "HTML Citation",
    body: `<a href="../${sourcePath}">Evidence</a>`,
  });
  await kb.writeConcept({
    path: "concepts/unused-reference.md",
    title: "Unused Reference",
    body: `No citation is made here.\n\n[unused]: ../${sourcePath}`,
  });

  const removed = await kb.removeSource({ path: sourcePath });

  assert.deepEqual(removed.stale, ["concepts/html-citation.md"]);
});

test("removeSource resolves citation dependencies relative to the containing concept path", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "relative-evidence.md");
  await writeFile(source, "# Evidence\n\nEvidence body.\n", "utf8");
  const kb = await createKnowledgeBase({ root });
  const ingest = await kb.ingest({ path: source });
  const sourcePath = ingest.created[0];

  await kb.writeConcept({
    path: "concepts/nested/incorrect-relative-link.md",
    title: "Incorrect Relative Link",
    body: "This link resolves below concepts, not to bundle evidence: [Evidence](../sources/relative-evidence.md).",
  });
  await kb.writeConcept({
    path: "concepts/nested/correct-relative-link.md",
    title: "Correct Relative Link",
    body: "This link resolves to bundle evidence: [Evidence](../../sources/relative-evidence.md).",
  });

  const removed = await kb.removeSource({ path: sourcePath });

  assert.deepEqual(removed.stale, ["concepts/nested/correct-relative-link.md"]);
});

test("removeConcept rejects documents without a valid nonempty type", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await writeFile(join(root, "concepts", "no-type.md"), "# No Type\n", "utf8");
  await writeFile(join(root, "concepts", "empty-type.md"), '---\ntype: ""\n---\n\n# Empty Type\n', "utf8");

  for (const path of ["concepts/no-type.md", "concepts/empty-type.md"]) {
    const result = await kb.removeConcept({ path });
    assert.equal(result.failed[0]?.code, "document_type_mismatch");
    assert.equal(await readFile(join(root, path), "utf8").then(() => true), true);
  }
});

test("removeSource preserves source and stale concepts when its revision commit is rejected", async () => {
  const root = await tempRoot();
  const baseStore = new FilesystemBundleStore(root);
  let rejectRemoval = false;
  const store = wrappingBundleStore(baseStore, async (request) => {
    if (
      rejectRemoval &&
      request.writes.some((write) => write.path.startsWith("concepts/") && write.content.includes("stale_reason"))
    ) {
      throw new Error("stale write unavailable");
    }
    return await baseStore.commit(request);
  });
  const kb = await KnowledgeBase.create({ store, parser: new DefaultSourceParser(), search: revisionSearch() });
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "rollback.md");
  await writeFile(source, "# Rollback\n\nBody.\n", "utf8");
  const ingest = await kb.ingest({ path: source });
  for (const name of ["a", "b"]) {
    await kb.writeConcept({ path: `concepts/${name}.md`, title: name, body: name, sourcePaths: [ingest.created[0]] });
  }
  const before = await Promise.all(["a", "b"].map((name) => baseStore.read(`concepts/${name}.md`)));
  rejectRemoval = true;

  const result = await kb.removeSource({ path: ingest.created[0] });

  assert.equal(result.failed[0]?.error, "stale write unavailable");
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.stale, []);
  assert.equal(await baseStore.exists(ingest.created[0]), true);
  assert.deepEqual(await Promise.all(["a", "b"].map((name) => baseStore.read(`concepts/${name}.md`))), before);
});

test("removeSource preserves stale concepts when its source-deletion commit is rejected", async () => {
  const root = await tempRoot();
  const baseStore = new FilesystemBundleStore(root);
  let rejectSourceDeletion = false;
  const store = wrappingBundleStore(baseStore, async (request) => {
    if (rejectSourceDeletion && request.deletes.some((path) => path.startsWith("sources/")))
      throw new Error("delete unavailable");
    return await baseStore.commit(request);
  });
  const kb = await KnowledgeBase.create({ store, parser: new DefaultSourceParser(), search: revisionSearch() });
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "delete-failure.md");
  await writeFile(source, "# Delete Failure\n\nBody.\n", "utf8");
  const ingest = await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/dependent.md",
    title: "Dependent",
    body: "Dependent.",
    sourcePaths: [ingest.created[0]],
  });
  const before = await baseStore.read("concepts/dependent.md");
  rejectSourceDeletion = true;

  const result = await kb.removeSource({ path: ingest.created[0] });

  assert.equal(result.failed[0]?.code, "commit_failed");
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.stale, []);
  assert.equal(await baseStore.exists(ingest.created[0]), true);
  assert.equal(await baseStore.read("concepts/dependent.md"), before);
});

test("removeSource preserves stale concepts when its source deletion is rejected", async () => {
  const root = await tempRoot();
  const baseStore = new FilesystemBundleStore(root);
  let rejectSourceDeletion = false;
  const store = wrappingBundleStore(baseStore, async (request) => {
    if (rejectSourceDeletion && request.deletes.some((path) => path.startsWith("sources/")))
      throw new Error("source deletion rejected");
    return await baseStore.commit(request);
  });
  const kb = await KnowledgeBase.create({ store, parser: new DefaultSourceParser(), search: revisionSearch() });
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "delete-false.md");
  await writeFile(source, "# Delete False\n\nBody.\n", "utf8");
  const ingest = await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/dependent.md",
    title: "Dependent",
    body: "Dependent.",
    sourcePaths: [ingest.created[0]],
  });
  const before = await baseStore.read("concepts/dependent.md");
  rejectSourceDeletion = true;

  const result = await kb.removeSource({ path: ingest.created[0] });

  assert.equal(result.failed[0]?.code, "commit_failed");
  assert.deepEqual(result.deleted, []);
  assert.deepEqual(result.stale, []);
  assert.equal(await baseStore.read("concepts/dependent.md"), before);
});

test("removeSource reports a failed index publication without hiding committed deletion", async () => {
  const root = await tempRoot();
  const baseStore = new FilesystemBundleStore(root);
  let rejectPublication = false;
  const search = {
    async publish() {
      if (rejectPublication) throw new Error("index unavailable");
    },
    async activeRevision() {
      return undefined;
    },
    async search() {
      return [];
    },
  };
  const kb = await KnowledgeBase.create({ store: baseStore, parser: new DefaultSourceParser(), search });
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "post-delete.md");
  await writeFile(source, "# Post Delete\n\nBody.\n", "utf8");
  const ingest = await kb.ingest({ path: source });
  rejectPublication = true;

  const result = await kb.removeSource({ path: ingest.created[0] });

  assert.deepEqual(result.deleted, [ingest.created[0]]);
  assert.deepEqual(
    result.warnings.map((warning) => warning.code),
    ["reindex_failed"],
  );
  assert.equal(await baseStore.exists(ingest.created[0]), false);
});

test("provenance and impact reads expose stable direct source dependencies", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.ingest({
    path: { kind: "text", text: "# Alpha\n\nEvidence.", title: "Alpha" },
  });
  const source = first.created[0];
  await kb.writeConcept({
    path: "concepts/provenance.md",
    title: "Provenance",
    body: `Cites [Alpha](../${source}#section).`,
    sourcePaths: [source],
    frontmatter: { sources: [`/${source}`] },
  });

  assert.deepEqual(await kb.getConceptEvidence("concepts/provenance.md"), {
    conceptPath: "concepts/provenance.md",
    sources: [
      {
        path: source,
        relations: ["frontmatter_source_paths", "legacy_sources", "markdown_citation"],
      },
    ],
  });
  assert.deepEqual(await kb.getSourceDependents(source), [
    {
      conceptPath: "concepts/provenance.md",
      relations: ["frontmatter_source_paths", "legacy_sources", "markdown_citation"],
      stale: false,
      reviewRequired: false,
    },
  ]);
  const impact = await kb.analyzeImpact({ sourcePaths: [source] });
  assert.equal(impact.revision, (await kb.status()).revision);
  assert.deepEqual(impact.sources[0]?.dependents, await kb.getSourceDependents(source));
  await assert.rejects(() => kb.getSourceDependents("concepts/provenance.md"), /unavailable/);
  await assert.rejects(() => kb.getSourceDependents("sources/missing.md"), /unavailable/);
  await assert.rejects(() => kb.analyzeImpact({ sourcePaths: ["concepts/provenance.md"] }), /unavailable/);
});

test("getSource and listSources expose source provenance without store access", async () => {
  const root = await tempRoot();
  const parser = {
    async parse(input) {
      return {
        title: input.title,
        description: `Description for ${input.title}`,
        body: `# ${input.title}\n\nScoped source body.`,
        metadata: input.metadata,
      };
    },
  };
  const kb = await createKnowledgeBase({ root, parser });
  const first = await kb.ingest({
    path: { kind: "text", text: "alpha", title: "Alpha", metadata: { source_scope: "catalog" } },
  });
  await kb.ingest({
    path: { kind: "text", text: "beta", title: "Beta", metadata: { source_scope: "support" } },
  });
  await writeFile(
    join(root, "concepts", "misplaced-source.md"),
    "---\ntype: Source Document\ntitle: Misplaced\nsource_scope: catalog\n---\n\nMisplaced.\n",
    "utf8",
  );

  const source = await kb.getSource(first.created[0]);
  assert.equal(source?.path, first.created[0]);
  assert.equal(source?.frontmatter.type, "Source Document");
  assert.equal(source?.frontmatter.source_scope, "catalog");
  assert.match(source?.body ?? "", /Scoped source body/);
  assert.deepEqual(
    (await kb.listSources({ scope: "catalog" })).map((document) => document.path),
    [first.created[0]],
  );
  assert.deepEqual(await kb.getSource("sources/missing.md"), undefined);
});

test("syncSources reconciles an explicit complete scope and marks removed derivations stale", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:alpha",
        input: { kind: "text", text: "# Alpha\n\nAlpha original.", title: "Alpha", contentType: "text/markdown" },
        resource: "https://reader:secret@example.test/alpha?token=private",
        observedAt: "2026-01-02T03:04:05.000Z",
      },
      {
        identity: "catalog:beta",
        input: { kind: "text", text: "# Beta\n\nBeta original.", title: "Beta", contentType: "text/markdown" },
      },
    ],
  });
  assert.deepEqual(first.failed, []);
  assert.deepEqual(first.created, ["sources/alpha.md", "sources/beta.md"]);
  const alpha = await kb.getSource("sources/alpha.md");
  assert.equal(alpha?.frontmatter.source_scope, "catalog");
  assert.equal(alpha?.frontmatter.resource, "https://example.test/alpha");
  assert.equal(alpha?.frontmatter.observed_at, "2026-01-02T03:04:05.000Z");
  await kb.writeConcept({
    path: "concepts/beta-status.md",
    title: "Beta Status",
    body: "Beta status.",
    sourcePaths: ["sources/beta.md"],
  });

  const second = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:alpha",
        input: { kind: "text", text: "# Alpha\n\nAlpha updated.", title: "Alpha", contentType: "text/markdown" },
      },
    ],
  });

  assert.deepEqual(second.updated, ["sources/alpha.md"]);
  assert.deepEqual(second.deleted, ["sources/beta.md"]);
  assert.deepEqual(second.stale, ["concepts/beta-status.md"]);
  assert.equal(await kb.getSource("sources/beta.md"), undefined);
});

test("syncSources marks changed dependents review-required and source removal dominates review state", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      { identity: "alpha", input: { kind: "text", text: "# Alpha\n\nOriginal.", title: "Alpha" } },
      { identity: "beta", input: { kind: "text", text: "# Beta\n\nCurrent.", title: "Beta" } },
    ],
  });
  await kb.writeConcept({
    path: "concepts/shared.md",
    title: "Shared",
    body: "Derived from both.",
    sourcePaths: first.created,
  });

  const changed = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      { identity: "alpha", input: { kind: "text", text: "# Alpha\n\nUpdated.", title: "Alpha" } },
      { identity: "beta", input: { kind: "text", text: "# Beta\n\nCurrent.", title: "Beta" } },
    ],
  });
  assert.deepEqual(changed.reviewRequired, ["concepts/shared.md"]);

  const removed = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [{ identity: "beta", input: { kind: "text", text: "# Beta\n\nCurrent.", title: "Beta" } }],
  });
  assert.deepEqual(removed.deleted, ["sources/alpha.md"]);
  assert.deepEqual(removed.stale, ["concepts/shared.md"]);
  const shared = await readFile(join(root, "concepts", "shared.md"), "utf8");
  assert.match(shared, /^stale: "true"$/m);
  assert.doesNotMatch(shared, /review_required/);
});

test("syncSources retains every removed source in shared stale provenance", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      { identity: "alpha", input: { kind: "text", text: "# Alpha\n\nAlpha.", title: "Alpha" } },
      { identity: "beta", input: { kind: "text", text: "# Beta\n\nBeta.", title: "Beta" } },
    ],
  });
  await kb.writeConcept({
    path: "concepts/shared-derivation.md",
    title: "Shared Derivation",
    body: "Derived from both sources.",
    sourcePaths: first.created,
  });

  const removed = await kb.syncSources({ scope: "catalog", completeSnapshot: true, sources: [] });

  assert.deepEqual(removed.deleted, ["sources/alpha.md", "sources/beta.md"]);
  assert.deepEqual(removed.stale, ["concepts/shared-derivation.md"]);
  const derivation = await readFile(join(root, "concepts/shared-derivation.md"), "utf8");
  assert.match(derivation, /^stale_source_paths: \[sources\/alpha\.md, sources\/beta\.md\]$/m);
});

test("syncSources marks dependents review-required when a stable source identity moves to a new resource", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:policy",
        input: { kind: "text", text: "# Policy\n\nStable policy body.", title: "Policy" },
        resource: "connector://catalog/policy/revision-a",
      },
    ],
  });
  const sourcePath = first.created[0];
  await kb.writeConcept({
    path: "concepts/policy.md",
    title: "Policy",
    body: "Derived policy.",
    sourcePaths: [sourcePath],
  });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:policy",
        input: { kind: "text", text: "# Policy\n\nStable policy body.", title: "Policy" },
        resource: "connector://catalog/policy/revision-b",
      },
    ],
  });

  assert.deepEqual(result.updated, [sourcePath]);
  assert.deepEqual(result.reviewRequired, ["concepts/policy.md"]);
  const source = await kb.getSource(sourcePath);
  assert.equal(source?.frontmatter.resource, "connector://catalog/policy/revision-b");
  assert.match(String(source?.frontmatter.source_revision_hash), /^[a-f0-9]{64}$/);
  assert.equal(
    (await kb.listConcepts()).find((concept) => concept.path === "concepts/policy.md")?.frontmatter.review_required,
    "true",
  );
});

test("syncSources backfills source revision metadata without reviewing unchanged legacy evidence", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:legacy",
        input: { kind: "text", text: "# Legacy\n\nStable body.", title: "Legacy" },
        resource: "connector://catalog/legacy",
      },
    ],
  });
  const sourcePath = first.created[0];
  await kb.writeConcept({
    path: "concepts/legacy.md",
    title: "Legacy",
    body: "Derived legacy statement.",
    sourcePaths: [sourcePath],
  });
  const sourceFile = join(root, sourcePath);
  const legacy = await readFile(sourceFile, "utf8");
  await writeFile(sourceFile, legacy.replace(/^source_revision_hash: .*\n/m, ""), "utf8");

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:legacy",
        input: { kind: "text", text: "# Legacy\n\nStable body.", title: "Legacy" },
        resource: "connector://catalog/legacy",
      },
    ],
  });

  assert.deepEqual(result.updated, [sourcePath]);
  assert.deepEqual(result.reviewRequired, []);
  assert.match(await readFile(sourceFile, "utf8"), /^source_revision_hash: [a-f0-9]{64}$/m);
});

test("syncSources keeps one source when a stable identity changes its resource", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "product:alpha",
        input: { kind: "text", text: "# Alpha\n\nOld content.", title: "Old Name", contentType: "text/markdown" },
      },
    ],
  });

  const second = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "product:alpha",
        input: { kind: "text", text: "# Alpha\n\nNew content.", title: "New Name", contentType: "text/markdown" },
      },
    ],
  });

  assert.deepEqual(second.updated, [first.created[0]]);
  assert.equal((await kb.listSources({ scope: "catalog" })).length, 1);
  assert.equal((await kb.listSources({ scope: "catalog" }))[0]?.path, first.created[0]);
  assert.match((await kb.getSource(first.created[0]))?.body ?? "", /New content/);
});

test("syncSources rejects duplicate identities before writing ambiguous snapshots", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      { identity: "duplicate", input: { kind: "text", text: "# First\n\nFirst.", title: "First" } },
      { identity: "duplicate", input: { kind: "text", text: "# Second\n\nSecond.", title: "Second" } },
    ],
  });

  assert.equal(result.failed[0]?.code, "duplicate_source_identity");
  assert.deepEqual(result.created, []);
  assert.deepEqual(await kb.listSources({ scope: "catalog" }), []);
});

test("syncSources keeps same source identities isolated by scope and reports output collisions", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const source = {
    identity: "homepage",
    input: { kind: "text", text: "# Home\n\nShared homepage.", title: "Home", contentType: "text/markdown" },
  };

  const catalog = await kb.syncSources({ scope: "catalog", completeSnapshot: true, sources: [source] });
  const support = await kb.syncSources({ scope: "support", completeSnapshot: true, sources: [source] });

  assert.equal(catalog.created.length, 1);
  assert.equal(support.created.length, 1);
  assert.equal(support.warnings[0]?.code, "source_output_collision");
  const catalogSource = (await kb.listSources({ scope: "catalog" }))[0];
  const supportSource = (await kb.listSources({ scope: "support" }))[0];
  assert.notEqual(catalogSource?.path, supportSource?.path);

  const removed = await kb.syncSources({ scope: "catalog", completeSnapshot: true, sources: [] });

  assert.deepEqual(removed.deleted, [catalogSource?.path]);
  assert.equal(await kb.getSource(catalogSource?.path ?? "sources/missing.md"), undefined);
  assert.equal((await kb.listSources({ scope: "support" }))[0]?.path, supportSource?.path);
});

test("syncSources allocates distinct paths for colliding source titles in one snapshot", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const changeSet = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      { identity: "catalog:first", input: { kind: "text", title: "Home", text: "# First\n\nFirst content." } },
      { identity: "catalog:second", input: { kind: "text", title: "Home", text: "# Second\n\nSecond content." } },
    ],
  });

  assert.equal(changeSet.created.length, 2);
  assert.equal(new Set(changeSet.created).size, 2);
  assert.ok(changeSet.warnings.some((warning) => warning.code === "source_output_collision"));
  const contents = (await kb.listSources({ scope: "catalog" })).map((source) => source.body);
  assert.ok(contents.some((content) => content.includes("First content.")));
  assert.ok(contents.some((content) => content.includes("Second content.")));
});

test("syncSources clears an empty complete scope with one audit entry and index rebuild", async () => {
  const root = await tempRoot();
  const indexedGenerations = [];
  const search = {
    async publish(publication) {
      indexedGenerations.push(publication.documents.map((document) => document.path));
    },
    async activeRevision() {
      return "test-revision";
    },
    async search() {
      return [];
    },
  };
  const kb = await createKnowledgeBase({ root, search });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:retired",
        input: { kind: "text", text: "# Retired\n\nRetired body.", title: "Retired", contentType: "text/markdown" },
      },
    ],
  });
  const sourcePath = first.created[0];
  const logBefore = await readFile(join(root, "log.md"), "utf8");
  const indexCallsBefore = indexedGenerations.length;

  const removed = await kb.syncSources({ scope: "catalog", completeSnapshot: true, sources: [] });

  assert.deepEqual(removed.deleted, [sourcePath]);
  assert.equal(indexedGenerations.length, indexCallsBefore + 1);
  assert.ok(!indexedGenerations.at(-1).includes(sourcePath));
  const logAfter = await readFile(join(root, "log.md"), "utf8");
  assert.equal(logAfter.slice(logBefore.length).match(/\* \*\*syncSources\*\*/g)?.length, 1);
});

test("syncSources rejects incomplete snapshots without changing a managed scope", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:stable",
        input: { kind: "text", text: "# Stable\n\nStable body.", title: "Stable", contentType: "text/markdown" },
      },
    ],
  });
  const sourceBefore = await readFile(join(root, "sources", "stable.md"), "utf8");
  const logBefore = await readFile(join(root, "log.md"), "utf8");

  const result = await kb.syncSources({ scope: "catalog", completeSnapshot: false, sources: [] });

  assert.equal(result.warnings[0]?.code, "incomplete_snapshot");
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.deleted, []);
  assert.equal(await readFile(join(root, "sources", "stable.md"), "utf8"), sourceBefore);
  assert.equal(await readFile(join(root, "log.md"), "utf8"), logBefore);
});

test("syncSources preserves a managed scope after an identified observation fails", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:stable",
        input: { kind: "text", text: "# Stable\n\nStable body.", title: "Stable", contentType: "text/markdown" },
      },
      {
        identity: "catalog:other",
        input: { kind: "text", text: "# Other\n\nOther body.", title: "Other", contentType: "text/markdown" },
      },
    ],
  });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:stable",
        input: { kind: "text", text: "\n", title: "Stable", contentType: "text/plain" },
      },
    ],
  });

  assert.equal(result.failed.length, 1);
  assert.deepEqual(result.deleted, []);
  assert.ok(await kb.getSource("sources/stable.md"));
  assert.ok(await kb.getSource("sources/other.md"));
});

test("syncSources marks dependents review-required for a changed source despite a sibling failure", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  const first = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:valid",
        input: { kind: "text", text: "# Valid\n\nOriginal.", title: "Valid" },
        observedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  });
  await kb.writeConcept({
    path: "concepts/dependent.md",
    title: "Dependent",
    body: "Derived from valid evidence.",
    sourcePaths: first.created,
  });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:valid",
        input: { kind: "text", text: "# Valid\n\nChanged.", title: "Valid" },
        observedAt: "2026-01-02T00:00:00.000Z",
      },
      {
        identity: "catalog:invalid",
        input: { kind: "text", text: "# Invalid\n\nInvalid.", title: "Invalid" },
        observedAt: 'x"\nforged: true',
      },
    ],
  });

  assert.equal(result.failed[0]?.code, "invalid_observed_at");
  assert.deepEqual(result.reviewRequired, ["concepts/dependent.md"]);
  assert.equal(
    (await kb.listConcepts()).find((concept) => concept.path === "concepts/dependent.md")?.frontmatter.review_required,
    "true",
  );
});

test("syncSources retains valid observations when a sibling timestamp is malformed", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:valid",
        input: { kind: "text", text: "# Valid\n\nValid body.", title: "Valid" },
        observedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        identity: "catalog:invalid",
        input: { kind: "text", text: "# Invalid\n\nInvalid body.", title: "Invalid" },
        observedAt: 'x"\nforged: true',
      },
    ],
  });

  assert.deepEqual(result.created, ["sources/valid.md"]);
  assert.equal(result.failed[0]?.code, "invalid_observed_at");
  assert.deepEqual(
    (await kb.listSources()).map((source) => source.path),
    ["sources/valid.md"],
  );
});

test("syncSources rejects malformed lifecycle timestamps without persisting a source", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:unsafe",
        input: { kind: "text", text: "# Unsafe\n\nBody.", title: "Unsafe" },
        observedAt: 'x"\nforged: true',
      },
    ],
  });

  assert.equal(result.failed[0]?.code, "invalid_observed_at");
  assert.deepEqual(
    (await kb.listSources()).map((source) => source.path),
    [],
  );
});

test("syncSources skips unchanged content despite a later observation time", async () => {
  const root = await tempRoot();
  let indexCalls = 0;
  const search = {
    async publish() {
      indexCalls += 1;
    },
    async activeRevision() {
      return "test-revision";
    },
    async search() {
      return [];
    },
  };
  const kb = await createKnowledgeBase({ root, search });
  const source = {
    identity: "catalog:stable",
    input: { kind: "text", text: "# Stable\n\nStable body.", title: "Stable" },
  };
  await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [{ ...source, observedAt: "2026-01-01T00:00:00.000Z" }],
  });
  const logBefore = await readFile(join(root, "log.md"), "utf8");
  const indexCallsBefore = indexCalls;

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [{ ...source, observedAt: "2026-01-02T00:00:00.000Z" }],
  });

  assert.deepEqual(result.skipped, ["sources/stable.md"]);
  assert.equal(
    await kb.getSource("sources/stable.md").then((document) => document?.frontmatter.observed_at),
    "2026-01-01T00:00:00.000Z",
  );
  assert.equal(await readFile(join(root, "log.md"), "utf8"), logBefore);
  assert.equal(indexCalls, indexCallsBefore);
});

test("syncSources skips an unchanged complete snapshot without audit or index churn", async () => {
  const root = await tempRoot();
  let indexCalls = 0;
  const search = {
    async publish() {
      indexCalls += 1;
    },
    async activeRevision() {
      return "test-revision";
    },
    async search() {
      return [];
    },
  };
  const kb = await createKnowledgeBase({ root, search });
  const options = {
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:stable",
        input: { kind: "text", text: "# Stable\n\nStable body.", title: "Stable", contentType: "text/markdown" },
      },
    ],
  };
  await kb.syncSources(options);
  const sourceBefore = await readFile(join(root, "sources", "stable.md"), "utf8");
  const logBefore = await readFile(join(root, "log.md"), "utf8");
  const indexCallsBefore = indexCalls;

  const result = await kb.syncSources(options);

  assert.deepEqual(result.skipped, ["sources/stable.md"]);
  assert.deepEqual(result.created, []);
  assert.deepEqual(result.updated, []);
  assert.deepEqual(result.deleted, []);
  assert.equal(await readFile(join(root, "sources", "stable.md"), "utf8"), sourceBefore);
  assert.equal(await readFile(join(root, "log.md"), "utf8"), logBefore);
  assert.equal(indexCalls, indexCallsBefore);
});

test("syncSources continues valid observations after an unidentifiable observation failure", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:existing",
        input: { kind: "text", text: "# Existing\n\nExisting body.", title: "Existing", contentType: "text/markdown" },
      },
    ],
  });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      { identity: " ", input: { kind: "text", text: "ignored", title: "Ignored" } },
      {
        identity: "catalog:new",
        input: { kind: "text", text: "# New\n\nNew body.", title: "New", contentType: "text/markdown" },
      },
    ],
  });

  assert.equal(result.failed[0]?.code, "invalid_source_identity");
  assert.deepEqual(result.created, ["sources/new.md"]);
  assert.deepEqual(result.deleted, []);
  assert.ok(await kb.getSource("sources/existing.md"));
  assert.ok(await kb.getSource("sources/new.md"));
});

test("syncSources does not infer scope deletions after an unidentifiable observation failure", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [
      {
        identity: "catalog:stable",
        input: { kind: "text", text: "# Stable\n\nStable body.", title: "Stable", contentType: "text/markdown" },
      },
    ],
  });

  const result = await kb.syncSources({
    scope: "catalog",
    completeSnapshot: true,
    sources: [{ identity: "  ", input: { kind: "text", text: "ignored", title: "Ignored" } }],
  });

  assert.equal(result.failed[0]?.code, "invalid_source_identity");
  assert.deepEqual(result.deleted, []);
  assert.ok(await kb.getSource("sources/stable.md"));
});

test("writeConcept rejects catalog and audit basenames under concept paths", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  for (const path of ["concepts/index.md", "concepts/topic/index.md", "concepts/log.md"]) {
    const result = await kb.writeConcept({ path, title: "Reserved", body: "This path is reserved." });
    assert.equal(result.failed[0]?.code, "invalid_document_path");
  }
  assert.equal((await kb.listConcepts()).length, 0);
});

test("writeConcept creates a concept document, audit entry, and searchable index", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const changeSet = await kb.writeConcept({
    path: "concepts/company-overview.md",
    title: "Company Overview",
    description: "Public company positioning.",
    tags: ["company", "overview"],
    body: "StellarLink builds AI digital transformation products.",
    sourcePaths: ["sources/home.md"],
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.created, ["concepts/company-overview.md"]);

  const conceptDoc = await readFile(join(root, "concepts", "company-overview.md"), "utf8");
  assert.match(conceptDoc, /^type: Concept$/m);
  assert.match(conceptDoc, /^title: Company Overview$/m);
  assert.match(conceptDoc, /source_paths: \[sources\/home\.md\]/);
  assert.match(conceptDoc, /StellarLink builds AI digital transformation products/);

  const log = await readFile(join(root, "log.md"), "utf8");
  assert.match(log, /\*\*writeConcept\*\*: Created: concepts\/company-overview\.md/);

  const results = await kb.search("digital transformation products");
  assert.equal(results[0].path, "concepts/company-overview.md");
  assert.equal(results[0].type, "Concept");
});

test("writeConcept round-trips unknown OKF type and custom frontmatter through public APIs", async () => {
  const root = await tempRoot();
  const exportRoot = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  const changeSet = await kb.writeConcept({
    path: "concepts/vendor-artifact.md",
    type: "VendorSpecificThing",
    title: "Vendor Artifact",
    description: "Domain-specific OKF metadata.",
    tags: ["vendor"],
    body: "Vendor-specific body.",
    frontmatter: {
      owner: "platform",
      retention_policy: "gold",
      custom_tuple: ["alpha", "beta"],
    },
  });

  assert.deepEqual(changeSet.failed, []);
  const validation = await kb.validate();
  assert.deepEqual(validation.errors, []);

  const concepts = await kb.listConcepts({ type: "VendorSpecificThing" });
  assert.equal(concepts.length, 1);
  assert.equal(concepts[0].frontmatter.type, "VendorSpecificThing");
  assert.equal(concepts[0].frontmatter.owner, "platform");
  assert.equal(concepts[0].frontmatter.retention_policy, "gold");
  assert.deepEqual(concepts[0].frontmatter.custom_tuple, ["alpha", "beta"]);

  const exportResult = await kb.export({ path: exportRoot });
  assert.deepEqual(exportResult.failed, []);
  const exported = await readFile(join(exportRoot, "concepts", "vendor-artifact.md"), "utf8");
  assert.match(exported, /^type: VendorSpecificThing$/m);
  assert.match(exported, /^owner: platform$/m);
  assert.match(exported, /^retention_policy: gold$/m);
  assert.match(exported, /^custom_tuple: \[alpha, beta\]$/m);
});

test("guarded writeConcept reports failed update before dropping frontmatter, headings, or citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/guarded.md",
    type: "VendorSpecificThing",
    title: "Guarded Concept",
    body: "# Existing Heading\n\nKeep this citation [Source](sources/source.md).\n",
    frontmatter: {
      owner: "platform",
      custom_metadata: "preserve me",
    },
  });

  const before = await readFile(join(root, "concepts", "guarded.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/guarded.md",
    type: "VendorSpecificThing",
    title: "Guarded Concept",
    body: "Replacement without the heading or citation.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/guarded.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /heading/i);
  assert.match(changeSet.failed[0].error, /citation/i);
  assert.equal(await readFile(join(root, "concepts", "guarded.md"), "utf8"), before);
});

test("guarded writeConcept rejects dropping reference-style bundle citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/reference-citation.md",
    title: "Reference Citation",
    body: [
      "# Summary",
      "",
      "See [Source][src-ref] for proof.",
      "",
      '[src-ref]: sources/reference.md "Primary source"',
    ].join("\n"),
  });

  const before = await readFile(join(root, "concepts", "reference-citation.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/reference-citation.md",
    title: "Reference Citation",
    body: "# Summary\n\nNo reference left.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /citation/i);
  assert.match(changeSet.failed[0].error, /sources\/reference\.md/);
  assert.equal(await readFile(join(root, "concepts", "reference-citation.md"), "utf8"), before);
});

test("guarded writeConcept rejects dropping second-level headings", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/second-level-heading.md",
    title: "Second Level Heading",
    body: "# Summary\n\n## Details\n\nKeep this subsection.\n",
  });

  const before = await readFile(join(root, "concepts", "second-level-heading.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/second-level-heading.md",
    title: "Second Level Heading",
    body: "# Summary\n\nDetails removed without a heading.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /heading/i);
  assert.match(changeSet.failed[0].error, /Details/);
  assert.equal(await readFile(join(root, "concepts", "second-level-heading.md"), "utf8"), before);
});

test("guarded writeConcept rejects dropping H2 when H1 shares the same heading text", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/duplicate-heading-text.md",
    title: "Duplicate Heading Text",
    body: "# Overview\n\nTop section.\n\n## Overview\n\nNested subsection to preserve.\n",
  });

  const before = await readFile(join(root, "concepts", "duplicate-heading-text.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/duplicate-heading-text.md",
    title: "Duplicate Heading Text",
    body: "# Overview\n\nTop section only.\n",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /heading/i);
  assert.match(changeSet.failed[0].error, /Overview/);
  assert.equal(await readFile(join(root, "concepts", "duplicate-heading-text.md"), "utf8"), before);
});

test("guarded writeConcept rejects dropping bare bundle path citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/bare-citation.md",
    title: "Bare Citation",
    body: "# Evidence\n\nSee sources/evidence.md for proof.\n",
  });

  const before = await readFile(join(root, "concepts", "bare-citation.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/bare-citation.md",
    title: "Bare Citation",
    body: "# Evidence\n\nNo citation left.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /citation/i);
  assert.match(changeSet.failed[0].error, /sources\/evidence\.md/);
  assert.equal(await readFile(join(root, "concepts", "bare-citation.md"), "utf8"), before);
});

test("guarded writeConcept allows removing fenced code headings while preserving real top-level headings", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/fenced-example.md",
    title: "Fenced Example",
    body: "# Real\n\n```md\n# Example\n```\n",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/fenced-example.md",
    title: "Fenced Example",
    body: "# Real\n\nNo code block now.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/fenced-example.md"]);
  assert.match(await readFile(join(root, "concepts", "fenced-example.md"), "utf8"), /No code block now\./);
});

test("guarded writeConcept allows explicit frontmatter and title updates", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/explicit-meta.md",
    title: "Old Title",
    frontmatter: { owner: "platform" },
    body: "# Summary\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/explicit-meta.md",
    title: "New Title",
    frontmatter: { owner: "data-team" },
    body: "# Summary\n\nUpdated body.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/explicit-meta.md"]);
  const updated = await readFile(join(root, "concepts", "explicit-meta.md"), "utf8");
  assert.match(updated, /^title: New Title$/m);
  assert.match(updated, /^owner: data-team$/m);
});

test("guarded writeConcept allows bundle citation path normalization", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/normalized-citation.md",
    title: "Normalized Citation",
    body: "# Evidence\n\nSee [Src](/sources/a.md).\n",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/normalized-citation.md",
    title: "Normalized Citation",
    body: "# Evidence\n\nSee [Src](sources/a.md).\n",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/normalized-citation.md"]);
});

test("guarded writeConcept allows description updates via frontmatter", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/frontmatter-description.md",
    title: "Description Guard",
    description: "Old description.",
    body: "# Summary\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/frontmatter-description.md",
    title: "Description Guard",
    frontmatter: { description: "New description." },
    body: "# Summary\n\nExisting body.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.match(
    await readFile(join(root, "concepts", "frontmatter-description.md"), "utf8"),
    /^description: New description\.$/m,
  );
});

test("guarded writeConcept allows source path updates via frontmatter", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/frontmatter-sources.md",
    title: "Source Paths",
    sourcePaths: ["sources/a.md"],
    body: "# Summary\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/frontmatter-sources.md",
    title: "Source Paths",
    frontmatter: { source_paths: ["sources/b.md"] },
    body: "# Summary\n\nExisting body.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.match(await readFile(join(root, "concepts", "frontmatter-sources.md"), "utf8"), /sources\/b\.md/);
});

test("guarded writeConcept accepts scalar YAML tags when update omits tags", async () => {
  const root = await tempRoot();
  await mkdir(join(root, "concepts"), { recursive: true });
  await writeFile(
    join(root, "concepts", "scalar-tags.md"),
    [
      "---",
      "type: Concept",
      "title: Scalar Tags",
      "tags: preserve",
      "timestamp: 2020-01-01T00:00:00.000Z",
      "---",
      "",
      "# Summary",
      "",
      "Existing body.",
    ].join("\n"),
    "utf8",
  );

  const kb = await createKnowledgeBase({ root });
  const changeSet = await kb.writeConcept({
    path: "concepts/scalar-tags.md",
    title: "Scalar Tags",
    body: "# Summary\n\nUpdated body.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.match(await readFile(join(root, "concepts", "scalar-tags.md"), "utf8"), /Updated body\./);
});

test("guarded writeConcept ignores bare bundle paths inside fenced code blocks", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/fenced-citation.md",
    title: "Fenced Citation",
    body: "# Main\n\n```md\nsources/example.md\n```\n",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/fenced-citation.md",
    title: "Fenced Citation",
    body: "# Main\n\nNo code block now.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/fenced-citation.md"]);
});

test("guarded writeConcept ignores headings and citations inside indented backtick and tilde fences", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/fenced-variants.md",
    title: "Fenced Variants",
    body: [
      "# Real",
      "",
      "   ```md",
      "# Example Only",
      "sources/fenced-backtick.md",
      "   ```",
      "",
      "  ~~~md",
      "## Tilde Example Only",
      "[Tilde](sources/fenced-tilde.md)",
      "  ~~~",
    ].join("\n"),
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/fenced-variants.md",
    title: "Fenced Variants",
    body: "# Real\n\nFenced examples removed.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/fenced-variants.md"]);
});

test("guarded writeConcept ignores bare bundle paths inside inline code", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/inline-citation.md",
    title: "Inline Citation",
    body: "# Main\n\nExample: `sources/example.md`\n",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/inline-citation.md",
    title: "Inline Citation",
    body: "# Main\n\nNo inline code now.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/inline-citation.md"]);
});

test("guarded writeConcept rejects dropping HTML bundle citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/html-citation.md",
    title: "HTML Citation",
    body: '# Summary\n\nSee <a href="sources/html-source.md">Source</a>.\n',
  });

  const before = await readFile(join(root, "concepts", "html-citation.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/html-citation.md",
    title: "HTML Citation",
    body: "# Summary\n\nNo HTML citation left.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.match(changeSet.failed[0].error, /citation/i);
  assert.match(changeSet.failed[0].error, /sources\/html-source\.md/);
  assert.equal(await readFile(join(root, "concepts", "html-citation.md"), "utf8"), before);
});

test("guarded writeConcept allows removing external HTML hrefs", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/external-html.md",
    title: "External HTML",
    body: '# Summary\n\nSee <a href="https://example.com/docs">Docs</a>.\n',
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/external-html.md",
    title: "External HTML",
    body: "# Summary\n\nExternal link removed during enrichment.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/external-html.md"]);
});

test("guarded writeConcept allows type updates via frontmatter", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/frontmatter-type.md",
    type: "Concept",
    title: "Frontmatter Type",
    body: "# Summary\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/frontmatter-type.md",
    title: "Frontmatter Type",
    frontmatter: { type: "VendorSpecificThing" },
    body: "# Summary\n\nExisting body.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.match(await readFile(join(root, "concepts", "frontmatter-type.md"), "utf8"), /^type: VendorSpecificThing$/m);
});

test("guarded writeConcept allows tag updates via frontmatter", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/frontmatter-tags.md",
    title: "Frontmatter Tags",
    tags: ["old-tag"],
    body: "# Summary\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/frontmatter-tags.md",
    title: "Frontmatter Tags",
    frontmatter: { tags: ["new-tag"] },
    body: "# Summary\n\nExisting body.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.match(await readFile(join(root, "concepts", "frontmatter-tags.md"), "utf8"), /new-tag/);
});

test("guarded writeConcept preserves an existing open OKF type when update omits type", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/vendor-open-type.md",
    type: "VendorSpecificThing",
    title: "Vendor Open Type",
    body: "# Overview\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/vendor-open-type.md",
    title: "Vendor Open Type",
    body: "# Overview\n\nExisting body with a guarded addition.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/vendor-open-type.md"]);
  const updated = await readFile(join(root, "concepts", "vendor-open-type.md"), "utf8");
  assert.match(updated, /^type: VendorSpecificThing$/m);
  assert.match(updated, /guarded addition/);
});

test("guarded writeConcept preserves existing tags when update omits tags", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/tagged.md",
    title: "Tagged",
    tags: ["preserve"],
    body: "# Summary\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/tagged.md",
    title: "Tagged",
    body: "# Summary\n\nExisting body with a guarded addition.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/tagged.md"]);
  const updated = await readFile(join(root, "concepts", "tagged.md"), "utf8");
  assert.match(updated, /^tags: \[preserve\]$/m);
});

test("guarded writeConcept rejects explicit tag clearing", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/tagged-clear.md",
    title: "Tagged Clear",
    tags: ["preserve"],
    body: "# Summary\n\nExisting body.",
  });

  const before = await readFile(join(root, "concepts", "tagged-clear.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/tagged-clear.md",
    title: "Tagged Clear",
    tags: [],
    body: "# Summary\n\nExisting body with a guarded addition.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /tags/i);
  assert.equal(await readFile(join(root, "concepts", "tagged-clear.md"), "utf8"), before);
});

test("guarded writeConcept rejects shrinking schema-like fenced sections", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/schema-guarded.md",
    title: "Schema Guarded",
    body: [
      "# Summary",
      "",
      "Overview text.",
      "",
      "## Schema",
      "",
      "```json",
      "{",
      '  "type": "object",',
      '  "properties": {',
      '    "name": { "type": "string" }',
      "  }",
      "}",
      "```",
    ].join("\n"),
  });

  const before = await readFile(join(root, "concepts", "schema-guarded.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/schema-guarded.md",
    title: "Schema Guarded",
    body: [
      "# Summary",
      "",
      "Overview text.",
      "",
      "## Schema",
      "",
      "```json",
      "{",
      '  "type": "object"',
      "}",
      "```",
    ].join("\n"),
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/schema-guarded.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /schema/i);
  assert.equal(await readFile(join(root, "concepts", "schema-guarded.md"), "utf8"), before);
});

test("guarded writeConcept rejects schema shrinkage in indented backtick and tilde fences", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/schema-fence-variants.md",
    title: "Schema Fence Variants",
    body: [
      "# Summary",
      "",
      "## Backtick Schema",
      "",
      "   ```json",
      "line-a",
      "line-b",
      "line-c",
      "   ```",
      "",
      "## Tilde Schema",
      "",
      "  ~~~json",
      "field-a",
      "field-b",
      "  ~~~",
    ].join("\n"),
  });

  const before = await readFile(join(root, "concepts", "schema-fence-variants.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/schema-fence-variants.md",
    title: "Schema Fence Variants",
    body: [
      "# Summary",
      "",
      "## Backtick Schema",
      "",
      "   ```json",
      "line-a",
      "   ```",
      "",
      "## Tilde Schema",
      "",
      "  ~~~json",
      "field-a",
      "  ~~~",
    ].join("\n"),
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/schema-fence-variants.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /Backtick Schema/);
  assert.match(changeSet.failed[0].error, /Tilde Schema/);
  assert.equal(await readFile(join(root, "concepts", "schema-fence-variants.md"), "utf8"), before);
});

test("guarded writeConcept rejects same-length schema fenced block content replacement", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/schema-content.md",
    title: "Schema Content",
    body: [
      "# Summary",
      "",
      "## Schema",
      "",
      "```json",
      "{",
      '  "type": "object",',
      '  "properties": {',
      '    "name": { "type": "string" }',
      "  }",
      "}",
      "```",
    ].join("\n"),
  });

  const before = await readFile(join(root, "concepts", "schema-content.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/schema-content.md",
    title: "Schema Content",
    body: [
      "# Summary",
      "",
      "## Schema",
      "",
      "```json",
      "{",
      '  "type": "object",',
      '  "properties": {',
      '    "title": { "type": "string" }',
      "  }",
      "}",
      "```",
    ].join("\n"),
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.match(changeSet.failed[0].error, /schema/i);
  assert.equal(await readFile(join(root, "concepts", "schema-content.md"), "utf8"), before);
});

test("guarded writeConcept allows appending lines to schema fenced blocks", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/schema-append.md",
    title: "Schema Append",
    body: ["# Summary", "", "## Schema", "", "```json", "line-a", "line-b", "```"].join("\n"),
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/schema-append.md",
    title: "Schema Append",
    body: ["# Summary", "", "## Schema", "", "```json", "line-a", "line-b", "line-c appended", "```"].join("\n"),
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/schema-append.md"]);
});

test("guarded writeConcept rejects dropping H2 schema block when H1 shares the same heading text", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/schema-levels.md",
    title: "Schema Levels",
    body: [
      "# Schema",
      "",
      "```json",
      '{ "level": "h1" }',
      "```",
      "",
      "## Schema",
      "",
      "```json",
      '{ "level": "h2" }',
      "```",
    ].join("\n"),
  });

  const before = await readFile(join(root, "concepts", "schema-levels.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/schema-levels.md",
    title: "Schema Levels",
    body: ["# Schema", "", "```json", '{ "level": "h1" }', "```"].join("\n"),
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.match(changeSet.failed[0].error, /schema/i);
  assert.equal(await readFile(join(root, "concepts", "schema-levels.md"), "utf8"), before);
});

test("guarded writeConcept accepts body-only updates when frontmatter key order differs", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/frontmatter-order.md",
    title: "Frontmatter Order",
    tags: ["keep"],
    frontmatter: { meta: { z: 1, a: 2 } },
    body: "# Summary\n\nExisting body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/frontmatter-order.md",
    title: "Frontmatter Order",
    body: "# Summary\n\nExisting body with a guarded addition.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/frontmatter-order.md"]);
});

test("writeConcept update preserves existing custom frontmatter and open type without guardedUpdate", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/custom-update.md",
    type: "VendorSpecificThing",
    title: "Custom Update",
    tags: ["keep"],
    frontmatter: { owner: "platform" },
    body: "Existing body.",
  });

  const changeSet = await kb.writeConcept({
    path: "concepts/custom-update.md",
    title: "Custom Update",
    body: "Updated body.",
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/custom-update.md"]);
  const updated = await readFile(join(root, "concepts", "custom-update.md"), "utf8");
  assert.match(updated, /^type: VendorSpecificThing$/m);
  assert.match(updated, /^owner: platform$/m);
  assert.match(updated, /^tags: \[keep\]$/m);
  assert.match(updated, /Updated body\./);
});

test("guarded writeConcept rejects dropping root-relative and relative bundle citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await kb.writeConcept({
    path: "concepts/bundle-citations.md",
    title: "Bundle Citations",
    body: "Keep [Root](/sources/root.md) and [Relative](../sources/relative.md).",
  });

  const before = await readFile(join(root, "concepts", "bundle-citations.md"), "utf8");
  const changeSet = await kb.writeConcept({
    path: "concepts/bundle-citations.md",
    title: "Bundle Citations",
    body: "Replacement without bundle-local citations.",
    guardedUpdate: true,
  });

  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/bundle-citations.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /citation/i);
  assert.match(changeSet.failed[0].error, /sources\/root\.md/);
  assert.match(changeSet.failed[0].error, /sources\/relative\.md/);
  assert.equal(await readFile(join(root, "concepts", "bundle-citations.md"), "utf8"), before);
});

test("search ranks broad concept matches above repeated single-term source noise", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "noisy-feed.md");
  await writeFile(source, `# Noisy Feed\n\n${"agent ".repeat(120)}\n`, "utf8");

  const kb = await createKnowledgeBase({ root });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/product-interfaces.md",
    title: "Product Interfaces",
    body: "StellarLink products expose agent interfaces for AI discovery.",
  });

  const results = await kb.search("StellarLink products agent interfaces", { limit: 2 });
  assert.equal(results[0].path, "concepts/product-interfaces.md");
});

test("search matches Chinese queries without whitespace token boundaries", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({
    path: "concepts/core-capabilities.md",
    title: "星纬智联核心能力",
    body: "星纬智联提供微信小程序、GEO优化、RPA+Agent自动化和FDE全流程交付工程。",
  });

  const results = await kb.search("星纬智联有哪些核心能力", { limit: 1 });

  assert.equal(results[0]?.path, "concepts/core-capabilities.md");
});

test("search supports MiniSearch prefix and fuzzy product matches", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({
    path: "concepts/products.md",
    title: "Product Portfolio",
    body: "DeepResearch and vibeBuilder are StellarLink products.",
  });

  assert.equal((await kb.search("vibeBuil", { limit: 1 }))[0]?.path, "concepts/products.md");
  assert.equal((await kb.search("DeepReserch", { limit: 1 }))[0]?.path, "concepts/products.md");
});

test("writeIndex creates a bundle entry point listing sources and concepts", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "company.md");
  await writeFile(source, "# Company Source\n\nSource body.\n", "utf8");

  const kb = await createKnowledgeBase({ root });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/company-overview.md",
    title: "Company Overview",
    body: "Concept body.",
  });
  const changeSet = await kb.writeIndex({
    title: "Company Knowledge Base",
    description: "Generated bundle entry point.",
  });

  assert.deepEqual(changeSet.failed, []);
  assert.ok(changeSet.updated.includes("index.md"));
  assert.ok(changeSet.created.includes("sources/index.md"));
  assert.ok(changeSet.created.includes("concepts/index.md"));
  const indexDoc = await readFile(join(root, "index.md"), "utf8");
  assert.match(indexDoc, /^# Company Knowledge Base$/m);
  assert.match(indexDoc, /Generated bundle entry point/);
  assert.match(indexDoc, /\[Sources\]\(sources\/index\.md\)/);
  assert.match(indexDoc, /\[Concepts\]\(concepts\/index\.md\)/);
  const sourcesIndex = await readFile(join(root, "sources", "index.md"), "utf8");
  assert.match(sourcesIndex, /- \[Company Source\]\(company\.md\) — Source Document/);
  const conceptsIndex = await readFile(join(root, "concepts", "index.md"), "utf8");
  assert.match(conceptsIndex, /- \[Company Overview\]\(company-overview\.md\) — Concept/);
  assert.deepEqual((await kb.validate()).errors, []);
});

test("writeIndex produces byte-identical progressive indexes on repeated calls with unchanged bundle", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "company.md");
  await writeFile(source, "# Company Source\n\nSource body.\n", "utf8");

  const kb = await createKnowledgeBase({ root });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/company-overview.md",
    title: "Company Overview",
    body: "Concept body.",
  });
  const options = {
    title: "Company Knowledge Base",
    description: "Generated bundle entry point.",
  };

  const firstChangeSet = await kb.writeIndex(options);
  const firstPaths = [...firstChangeSet.created, ...firstChangeSet.updated].sort();
  const firstSnapshots = new Map(
    await Promise.all(firstPaths.map(async (path) => [path, await readFile(join(root, ...path.split("/")))])),
  );
  const secondChangeSet = await kb.writeIndex(options);

  assert.deepEqual(secondChangeSet.created, []);
  assert.deepEqual(secondChangeSet.updated, []);
  assert.deepEqual(secondChangeSet.deleted, []);
  for (const path of firstSnapshots.keys()) {
    assert.deepEqual(firstSnapshots.get(path), await readFile(join(root, ...path.split("/"))), path);
  }
});

test("status reports source documents separately from concept documents", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "company.md");
  await writeFile(source, "# Company\n\nSource body.\n", "utf8");

  const kb = await createKnowledgeBase({ root });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/company.md",
    title: "Company",
    body: "Concept body.",
  });

  const status = await kb.status();
  assert.equal(status.concepts, 1);
  assert.equal(status.sourceDocuments, 1);
  assert.equal(status.documents, 2);
});

test("crawl ingests same-origin sitemap URLs through the public SDK workflow", async () => {
  const root = await tempRoot();
  await withUrlRequester(
    {
      "https://public.example/sitemap.xml": {
        contentType: "application/xml",
        body: `<?xml version="1.0" encoding="UTF-8"?>
<urlset>
  <url><loc>https://public.example/docs/one.md</loc></url>
  <url><loc>https://other.example/docs/skip.md</loc></url>
  <url><loc>https://public.example/docs/two.md</loc></url>
</urlset>`,
      },
      "https://public.example/docs/one.md": { contentType: "text/markdown", body: "# One\n\nFirst crawled source." },
      "https://public.example/docs/two.md": { contentType: "text/markdown", body: "# Two\n\nSecond crawled source." },
    },
    async () => {
      const kb = await createKnowledgeBase({ root });
      const changeSet = await kb.crawl({ sitemapUrl: "https://public.example/sitemap.xml" });

      assert.deepEqual(changeSet.failed, []);
      assert.deepEqual(changeSet.created, ["sources/one.md", "sources/two.md"]);
      assert.deepEqual(changeSet.skipped, ["https://other.example/docs/skip.md"]);
      const results = await kb.search("crawled source");
      assert.deepEqual(results.map((result) => result.path).sort(), ["sources/one.md", "sources/two.md"]);
    },
  );
});

test("crawl skips a byte-identical snapshot without audit or index churn", async () => {
  const root = await tempRoot();
  let indexCalls = 0;
  const search = {
    async publish() {
      indexCalls += 1;
    },
    async activeRevision() {
      return "test-revision";
    },
    async search() {
      return [];
    },
  };
  await withUrlRequester(
    {
      "https://public.example/sitemap.xml": {
        contentType: "application/xml",
        body: "<urlset><url><loc>https://public.example/docs/stable.md</loc></url></urlset>",
      },
      "https://public.example/docs/stable.md": {
        contentType: "text/markdown",
        body: "# Stable\n\nUnchanged crawled source.",
      },
    },
    async () => {
      const kb = await createKnowledgeBase({ root, search });
      await kb.crawl({ sitemapUrl: "https://public.example/sitemap.xml" });
      const logBefore = await readFile(join(root, "log.md"), "utf8");
      const indexCallsBefore = indexCalls;

      const second = await kb.crawl({ sitemapUrl: "https://public.example/sitemap.xml" });

      assert.deepEqual(second.created, []);
      assert.deepEqual(second.updated, []);
      assert.deepEqual(second.skipped, ["sources/stable.md"]);
      assert.equal(await readFile(join(root, "log.md"), "utf8"), logBefore);
      assert.equal(indexCalls, indexCallsBefore);
    },
  );
});

test("crawl keeps the default safe sitemap reader with a custom parser", async () => {
  const root = await tempRoot();
  const parser = {
    async parse(input) {
      const url = typeof input === "string" ? input : input.url;
      return {
        title: "Custom Crawl",
        description: "Parsed by a custom parser.",
        body: `Custom parser body from ${url}.`,
      };
    },
  };

  await withUrlRequester(
    {
      "https://public.example/sitemap.xml": {
        contentType: "application/xml",
        body: "<urlset><url><loc>https://public.example/docs/custom.md</loc></url></urlset>",
      },
    },
    async () => {
      const kb = await createKnowledgeBase({ root, parser });
      const changeSet = await kb.crawl({ sitemapUrl: "https://public.example/sitemap.xml" });

      assert.deepEqual(changeSet.failed, []);
      assert.deepEqual(changeSet.created, ["sources/custom.md"]);
    },
  );
});

test("crawl reports sitemap fetch failure without writing source documents", async () => {
  const root = await tempRoot();
  await withUrlRequester(
    {
      "https://public.example/sitemap.xml": { status: 403, contentType: "application/xml", body: "Forbidden" },
    },
    async () => {
      const kb = await createKnowledgeBase({ root });
      const changeSet = await kb.crawl({ sitemapUrl: "https://public.example/sitemap.xml" });

      assert.equal(changeSet.created.length, 0);
      assert.equal(changeSet.failed.length, 1);
      assert.equal(changeSet.failed[0].code, "FETCH_FAILED");
      assert.deepEqual(await readdir(join(root, "sources")), []);
    },
  );
});

test("synthesize writes LLM-produced concepts from retrieved source context", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "company.md");
  await writeFile(source, "# Company\n\nStellarLink builds AI knowledge systems for enterprises.\n", "utf8");
  const requests = [];
  const llm = {
    async generate(request) {
      requests.push(request);
      assert.equal(request.structuredOutput?.type, "json");
      assert.match(request.messages.at(-1).content, /sources\/company\.md/);
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/company-overview.md",
              title: "Company Overview",
              description: "Synthesized company positioning.",
              tags: ["company"],
              body: "StellarLink builds AI knowledge systems for enterprises.",
              sourcePaths: ["sources/company.md"],
            },
          ],
        }),
        json: {
          concepts: [
            {
              path: "concepts/company-overview.md",
              title: "Company Overview",
              description: "Synthesized company positioning.",
              tags: ["company"],
              body: "StellarLink builds AI knowledge systems for enterprises.",
              sourcePaths: ["sources/company.md"],
            },
          ],
        },
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  const changeSet = await kb.synthesize({
    query: "StellarLink enterprises",
    instructions: "Create a company overview concept.",
    limit: 3,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.created, ["concepts/company-overview.md"]);
  assert.equal(requests.length, 1);
  const conceptDoc = await readFile(join(root, "concepts", "company-overview.md"), "utf8");
  assert.match(conceptDoc, /^generated_by: llm-wiki-sdk$/m);
  assert.match(conceptDoc, /source_paths: \[sources\/company\.md\]/);
  assert.match(conceptDoc, /StellarLink builds AI knowledge systems/);
});

test("synthesize uses guardedUpdate when updating an existing concept path", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "official.md");
  await writeFile(source, "# Official\n\nStellarLink interfaces are live in public source documents.\n", "utf8");
  const llm = {
    async generate() {
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/interfaces.md",
              title: "Interfaces",
              body: "Replacement without the protected heading or citation.",
            },
          ],
        }),
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/interfaces.md",
    title: "Interfaces",
    body: "# Protected\n\nKeep [Source](sources/official.md).\n",
  });

  const before = await readFile(join(root, "concepts", "interfaces.md"), "utf8");
  const changeSet = await kb.synthesize({
    query: "StellarLink interfaces",
    instructions: "Update interfaces concept.",
    limit: 5,
  });

  assert.deepEqual(changeSet.created, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/interfaces.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.equal(await readFile(join(root, "concepts", "interfaces.md"), "utf8"), before);
});

test("synthesize rejects protected frontmatter loss on existing concept paths", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "official.md");
  await writeFile(source, "# Official\n\nStellarLink interface ownership is documented in sources.\n", "utf8");
  const llm = {
    async generate() {
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/protected-metadata.md",
              title: "Protected Metadata",
              frontmatter: { owner: "other-team" },
              body: "# Summary\n\nKeep [Source](sources/official.md).\n\nReplacement text.",
            },
          ],
        }),
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/protected-metadata.md",
    title: "Protected Metadata",
    frontmatter: { owner: "platform", retention_policy: "gold" },
    body: "# Summary\n\nKeep [Source](sources/official.md).\n",
  });

  const before = await readFile(join(root, "concepts", "protected-metadata.md"), "utf8");
  const changeSet = await kb.synthesize({
    query: "StellarLink interface ownership",
    instructions: "Update protected metadata concept.",
    limit: 5,
  });

  assert.deepEqual(changeSet.created, []);
  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/protected-metadata.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /frontmatter/i);
  assert.match(changeSet.failed[0].error, /owner/);
  assert.match(changeSet.failed[0].error, /retention_policy/);
  assert.equal(await readFile(join(root, "concepts", "protected-metadata.md"), "utf8"), before);
});
test("synthesize rejects provider top-level metadata replacement on existing concept paths", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "official.md");
  await writeFile(source, "# Official\n\nStellarLink interface metadata is documented in sources.\n", "utf8");
  const llm = {
    async generate() {
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/top-level-metadata.md",
              type: "ProviderGeneratedType",
              title: "Top Level Metadata",
              description: "Provider replacement description.",
              tags: ["provider-tag"],
              sourcePaths: ["sources/provider.md"],
              body: "# Summary\n\nKeep [Source](sources/official.md).\n\nReplacement text.",
            },
          ],
        }),
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/top-level-metadata.md",
    type: "Concept",
    title: "Top Level Metadata",
    description: "Original protected description.",
    tags: ["protected-tag"],
    sourcePaths: ["sources/official.md"],
    body: "# Summary\n\nKeep [Source](sources/official.md).\n",
  });

  const before = await readFile(join(root, "concepts", "top-level-metadata.md"), "utf8");
  const changeSet = await kb.synthesize({
    query: "StellarLink interface metadata",
    instructions: "Update top-level metadata concept.",
    limit: 5,
  });

  assert.deepEqual(changeSet.created, []);
  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/top-level-metadata.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /type/i);
  assert.match(changeSet.failed[0].error, /description/i);
  assert.match(changeSet.failed[0].error, /tags/i);
  assert.match(changeSet.failed[0].error, /source_paths/i);
  assert.equal(await readFile(join(root, "concepts", "top-level-metadata.md"), "utf8"), before);
});

test("synthesize rejects schema-like fenced-section shrinkage on existing concept paths", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "official.md");
  await writeFile(source, "# Official\n\nStellarLink schema metadata is documented in sources.\n", "utf8");
  const llm = {
    async generate() {
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/schema-synthesis.md",
              title: "Schema Synthesis",
              body: [
                "# Summary",
                "",
                "Updated synthesis keeps the heading but shrinks schema detail.",
                "",
                "## Interface Schema",
                "",
                "```json",
                "{",
                '  "name": "interface"',
                "}",
                "```",
              ].join("\n"),
            },
          ],
        }),
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/schema-synthesis.md",
    title: "Schema Synthesis",
    body: [
      "# Summary",
      "",
      "Keep deterministic schema detail.",
      "",
      "## Interface Schema",
      "",
      "```json",
      "{",
      '  "name": "interface",',
      '  "fields": ["owner", "status"]',
      "}",
      "```",
    ].join("\n"),
  });

  const before = await readFile(join(root, "concepts", "schema-synthesis.md"), "utf8");
  const changeSet = await kb.synthesize({
    query: "StellarLink schema metadata",
    instructions: "Update schema synthesis concept.",
    limit: 5,
  });

  assert.deepEqual(changeSet.created, []);
  assert.deepEqual(changeSet.updated, []);
  assert.equal(changeSet.failed.length, 1);
  assert.equal(changeSet.failed[0].path, "concepts/schema-synthesis.md");
  assert.equal(changeSet.failed[0].code, "guarded_update_rejected");
  assert.match(changeSet.failed[0].error, /schema/i);
  assert.match(changeSet.failed[0].error, /Interface Schema/);
  assert.equal(await readFile(join(root, "concepts", "schema-synthesis.md"), "utf8"), before);
});

test("synthesize updates an existing concept body and title when guarded metadata is preserved", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "official.md");
  await writeFile(source, "# Official\n\nStellarLink interfaces are live in public source documents.\n", "utf8");
  const llm = {
    async generate() {
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/interfaces.md",
              title: "Updated Interfaces",
              body: "# Protected\n\nKeep [Source](sources/official.md).\n\nAdded detail from synthesis.",
            },
          ],
        }),
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/interfaces.md",
    title: "Interfaces",
    description: "Original description.",
    body: "# Protected\n\nKeep [Source](sources/official.md).\n",
  });

  const changeSet = await kb.synthesize({
    query: "StellarLink interfaces",
    instructions: "Update interfaces concept.",
    limit: 5,
  });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.updated, ["concepts/interfaces.md"]);
  const updated = await readFile(join(root, "concepts", "interfaces.md"), "utf8");
  assert.match(updated, /^title: Updated Interfaces$/m);
  assert.match(updated, /Added detail from synthesis\./);
  assert.match(updated, /Keep \[Source\]\(sources\/official\.md\)/);
  assert.match(updated, /^description: Original description\.$/m);
});

test("synthesize grounds prompts in source documents rather than existing concepts", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "official.md");
  await writeFile(source, "# Official\n\nStellarLink interfaces are live in public source documents.\n", "utf8");
  let prompt = "";
  const llm = {
    async generate(request) {
      prompt = request.messages.at(-1).content;
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/interfaces.md",
              title: "Interfaces",
              body: "StellarLink interfaces are live.",
            },
          ],
        }),
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  await kb.writeConcept({
    path: "concepts/stale.md",
    title: "Stale Concept",
    body: "StellarLink interfaces are not live.",
  });
  await kb.synthesize({ query: "StellarLink interfaces", instructions: "Update interfaces concept.", limit: 5 });

  assert.match(prompt, /sources\/official\.md/);
  assert.doesNotMatch(prompt, /concepts\/stale\.md/);
});

test("synthesize records a bundle-level audit entry", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "company.md");
  await writeFile(source, "# Company\n\nStellarLink builds AI knowledge systems for enterprises.\n", "utf8");
  const llm = {
    async generate() {
      return {
        text: JSON.stringify({
          concepts: [
            {
              path: "concepts/company-overview.md",
              title: "Company Overview",
              body: "StellarLink builds AI knowledge systems for enterprises.",
            },
          ],
        }),
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm });
  await kb.ingest({ path: source });
  await kb.synthesize({ query: "StellarLink enterprises", instructions: "Create a company overview concept." });

  const log = await readFile(join(root, "log.md"), "utf8");
  assert.match(log, /\*\*synthesize\*\*: Query: StellarLink enterprises; Created: concepts\/company-overview\.md/);
});

test("URL-looking text titles do not escape ChangeSet failures", async () => {
  const root = await tempRoot();
  const parser = {
    async parse() {
      return { title: "https://user:pass@@", description: "bad title", body: "URL-looking title body" };
    },
  };

  const kb = await createKnowledgeBase({ root, parser });
  const changeSet = await kb.ingest({ path: { kind: "text", title: "https://user:pass@@", text: "body" } });

  assert.deepEqual(changeSet.failed, []);
  assert.equal(changeSet.created.length, 1);
});

test("listConcepts filters arbitrary OKF types and export copies bundle files without cache", async () => {
  const root = await tempRoot();
  const exportRoot = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await writeFile(
    join(root, "concepts", "metric.md"),
    "---\ntype: Metric\ntitle: Weekly Active Users\nextra_field: preserved\n---\n\nA product metric.\n",
    "utf8",
  );
  await kb.reindex();

  const concepts = await kb.listConcepts({ type: "Metric" });
  assert.equal(concepts.length, 1);
  assert.equal(concepts[0].frontmatter.type, "Metric");
  assert.equal(concepts[0].frontmatter.extra_field, "preserved");

  const changeSet = await kb.export({ path: exportRoot });
  assert.deepEqual(changeSet.failed, []);
  assert.match(await readFile(join(exportRoot, "concepts", "metric.md"), "utf8"), /extra_field: preserved/);
  await assert.rejects(() => readFile(join(exportRoot, ".llm-wiki", "search-index.json"), "utf8"));
});

test("export resolves relative destinations before store export", async () => {
  const root = await mkdtemp(join(tmpdir(), "llm-wiki-export-relative-"));
  const kb = await createKnowledgeBase({ root });
  const destination = `./llm-wiki-export-${Date.now()}`;

  try {
    const result = await kb.export({ path: destination });
    assert.ok(result.created.includes("index.md"));
    assert.match(await readFile(resolve(destination, "index.md"), "utf8"), /Knowledge Bundle/);
  } finally {
    await rm(resolve(destination), { recursive: true, force: true });
  }
});

test("export rejects destinations inside the bundle root", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await assert.rejects(
    () => kb.export({ path: join(root, "export") }),
    (error) => error instanceof ConfigurationError && /inside the bundle root/.test(error.message),
  );
});

test("ingest keeps same-basename sources distinct by path identity", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  await writeFile(join(sourceRoot, "service-a.md"), "placeholder", "utf8");
  const dirA = join(sourceRoot, "service-a");
  const dirB = join(sourceRoot, "service-b");
  await import("node:fs/promises").then(({ mkdir }) => Promise.all([mkdir(dirA), mkdir(dirB)]));
  const sourceA = join(dirA, "README.md");
  const sourceB = join(dirB, "README.md");
  await writeFile(sourceA, "# Service A\n\nAlpha service owns billing.\n", "utf8");
  await writeFile(sourceB, "# Service B\n\nBeta service owns support.\n", "utf8");

  const kb = await createKnowledgeBase({ root });
  const first = await kb.ingest({ path: sourceA });
  const second = await kb.ingest({ path: sourceB });

  assert.equal(first.created.length, 1);
  assert.equal(second.created.length, 1);
  assert.notEqual(first.created[0], second.created[0]);
  assert.equal((await kb.search("service owns", { limit: 10 })).length, 2);
});

test("ingest truncates long URL slugs before writing source documents", async () => {
  const root = await tempRoot();
  const longSlug = "spec-" + "very-long-title-".repeat(30);
  const url = `https://public.example/articles/${longSlug}`;
  await withUrlRequester(
    {
      [url]: { contentType: "text/markdown", body: "# Long Article\n\nLong URL body." },
    },
    async () => {
      const kb = await createKnowledgeBase({ root });
      const changeSet = await kb.ingest({ path: url });

      assert.deepEqual(changeSet.failed, []);
      assert.equal(changeSet.created.length, 1);
      assert.ok(changeSet.created[0].length < 240);
      assert.match(await readFile(join(root, changeSet.created[0]), "utf8"), /Long URL body/);
    },
  );
});

test("validate treats root-absolute links in URL sources as external site links", async () => {
  const root = await tempRoot();
  await withUrlRequester(
    {
      "https://public.example/docs/page.md": {
        contentType: "text/markdown",
        body: "# Page\n\nSee [Guide](/posts/guide).\n",
      },
    },
    async () => {
      const kb = await createKnowledgeBase({ root });
      await kb.ingest({ path: "https://public.example/docs/page.md" });
      const validation = await kb.validate();

      assert.deepEqual(validation.errors, []);
      assert.deepEqual(validation.warnings, []);
    },
  );
});

test("validate treats relative links in URL sources as external site links", async () => {
  const root = await tempRoot();
  await withUrlRequester(
    {
      "https://public.example/docs/page.md": {
        contentType: "text/markdown",
        body: "# Page\n\nSee [Sibling](sibling.md) and [Parent](../README.md).\n",
      },
    },
    async () => {
      const kb = await createKnowledgeBase({ root });
      await kb.ingest({ path: "https://public.example/docs/page.md" });
      const validation = await kb.validate();

      assert.deepEqual(validation.errors, []);
      assert.deepEqual(validation.warnings, []);
    },
  );
});

test("ingest avoids OKF reserved filenames for source concepts", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "index.md");
  await writeFile(source, "# Source Index\n\nReserved filenames should not become concept IDs.\n", "utf8");

  const kb = await createKnowledgeBase({ root });
  const changeSet = await kb.ingest({ path: source });

  assert.deepEqual(changeSet.created, ["sources/source-index.md"]);
  assert.deepEqual((await kb.validate()).errors, []);
  assert.equal((await kb.search("reserved filenames")).length, 1);
});

test("ingest reports an existing byte-identical source as skipped", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "duplicate.md");
  await writeFile(source, "# Duplicate\n\nStable duplicate body.\n", "utf8");
  const kb = await createKnowledgeBase({ root });
  const first = await kb.ingest({ path: source });

  const second = await kb.ingest({ path: source });

  assert.deepEqual(second.created, []);
  assert.deepEqual(second.updated, []);
  assert.deepEqual(second.skipped, [first.created[0]]);
});

test("ingest repairs a persisted source whose body no longer matches its content hash", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "repair.md");
  await writeFile(source, "# Repair\n\nCanonical source body.\n", "utf8");
  const kb = await createKnowledgeBase({ root });
  const first = await kb.ingest({ path: source });
  const sourcePath = join(root, first.created[0]);
  const persisted = await readFile(sourcePath, "utf8");
  await writeFile(sourcePath, persisted.replace("Canonical source body.", "Out-of-band edit."), "utf8");

  const second = await kb.ingest({ path: source });

  assert.deepEqual(second.skipped, []);
  assert.deepEqual(second.updated, [first.created[0]]);
  const repaired = await readFile(sourcePath, "utf8");
  assert.match(repaired, /Canonical source body\./);
  assert.doesNotMatch(repaired, /Out-of-band edit\./);
});

test("ingest skips an unchanged custom parser body without a trailing newline", async () => {
  const root = await tempRoot();
  const parser = {
    async parse() {
      return {
        title: "Canonical body",
        description: "Custom parser output.",
        body: "Custom parser body without trailing newline.",
      };
    },
  };
  const kb = await createKnowledgeBase({ root, parser });
  const input = { kind: "text", text: "stable custom identity" };
  const first = await kb.ingest({ path: input });

  const second = await kb.ingest({ path: input });

  assert.deepEqual(second.updated, []);
  assert.deepEqual(second.skipped, [first.created[0]]);
});

test("update persists parser metadata changes when source body is unchanged", async () => {
  const root = await tempRoot();
  let title = "Original title";
  const parser = {
    async parse() {
      return {
        title,
        description: "Stable description.",
        body: "Stable parsed body.\n",
        metadata: { parser: "custom" },
      };
    },
  };
  const kb = await createKnowledgeBase({ root, parser });
  const input = { kind: "text", text: "stable identity" };
  const first = await kb.ingest({ path: input });
  title = "Corrected title";

  const second = await kb.update({ path: input });

  assert.deepEqual(second.skipped, []);
  assert.deepEqual(second.updated, [first.created[0]]);
  assert.match(await readFile(join(root, first.created[0]), "utf8"), /^title: Corrected title$/m);
});

test("update skips byte-identical sources without file, log, or index writes", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "unchanged.md");
  await writeFile(source, "# Unchanged\n\nStable source body.\n", "utf8");

  const backingStore = new FilesystemBundleStore(root);
  let commitCount = 0;
  const store = wrappingBundleStore(backingStore, async (request) => {
    commitCount += 1;
    return await backingStore.commit(request);
  });
  const search = revisionSearch();
  const kb = await createKnowledgeBase({ store, search });
  const first = await kb.ingest({ path: source });
  const sourcePath = join(root, first.created[0]);
  const sourceBefore = await readFile(sourcePath, "utf8");
  const logBefore = await readFile(join(root, "log.md"), "utf8");
  const commitsBefore = commitCount;
  const indexCallsBefore = search.publications.length;

  const second = await kb.update({ path: source });

  assert.deepEqual(second.updated, []);
  assert.deepEqual(second.skipped, [first.created[0]]);
  assert.equal(await readFile(sourcePath, "utf8"), sourceBefore);
  assert.equal(await readFile(join(root, "log.md"), "utf8"), logBefore);
  assert.equal(commitCount, commitsBefore);
  assert.equal(search.publications.length, indexCallsBefore);
});

test("update marks direct source dependents review-required and repeated unchanged updates are no-ops", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "review-evidence.md");
  await writeFile(source, "# Evidence\n\nFirst version.\n", "utf8");
  const kb = await createKnowledgeBase({ root });
  const first = await kb.ingest({ path: source });
  const sourcePath = first.created[0];
  await kb.writeConcept({
    path: "concepts/affected.md",
    title: "Affected",
    body: "Derived from the source.",
    sourcePaths: [sourcePath],
  });
  await kb.writeConcept({ path: "concepts/unrelated.md", title: "Unrelated", body: "Independent." });

  await writeFile(source, "# Evidence\n\nSecond version.\n", "utf8");
  const changed = await kb.update({ path: source });

  assert.deepEqual(changed.updated, [sourcePath]);
  assert.deepEqual(changed.reviewRequired, ["concepts/affected.md"]);
  const affected = await readFile(join(root, "concepts", "affected.md"), "utf8");
  assert.match(affected, /^review_required: "true"$/m);
  assert.match(affected, /^review_required_reason: source_changed$/m);
  assert.match(affected, /^review_required_source_paths: \[sources\/review-evidence\.md\]$/m);
  assert.doesNotMatch(await readFile(join(root, "concepts", "unrelated.md"), "utf8"), /review_required/);

  const unchanged = await kb.update({ path: source });
  assert.deepEqual(unchanged.updated, []);
  assert.deepEqual(unchanged.reviewRequired, []);
  assert.deepEqual(unchanged.skipped, [sourcePath]);
});

test("update writes update audit entries instead of ingest entries", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nFirst version.\n", "utf8");

  const kb = await createKnowledgeBase({ root });
  await kb.update({ path: source });

  const log = await readFile(join(root, "log.md"), "utf8");
  assert.match(log, /\*\*update\*\*/);
  assert.doesNotMatch(log, /\*\*ingest\*\*/);
});

test("custom parser and search adapters are injectable through the root factory", async () => {
  const root = await tempRoot();
  const search = revisionSearch((query, options) => [
    {
      path: `custom:${query}:${options.limit}`,
      title: "Custom",
      type: "Injected",
      score: 1,
      snippet: "custom",
      tags: [],
    },
  ]);
  const parser = {
    async parse() {
      return { title: "Parsed Title", description: "Parsed description", body: "Injected adapter body" };
    },
  };

  const kb = await createKnowledgeBase({ root, parser, search });
  const changeSet = await kb.ingest({ path: join(root, "virtual-source.md") });
  const results = await kb.search("adapter", { limit: 3 });

  assert.deepEqual(changeSet.failed, []);
  assert.equal(search.publications.flat()[0].title, "Parsed Title");
  assert.deepEqual(results, [
    { path: "custom:adapter:3", title: "Custom", type: "Injected", score: 1, snippet: "custom", tags: [] },
  ]);
});

test("ingest preserves plain metadata while redacting URL credentials and query values", async () => {
  const root = await tempRoot();
  const parser = {
    async parse() {
      return {
        title: "Metadata fidelity",
        description: "Metadata fidelity source.",
        body: "Metadata fidelity body.",
        metadata: {
          owner: "alice@example.com",
          note: "What? yes",
          callback: "https://user:secret@example.com/hook?token=secret",
          contacts: ["alice@example.com", "https://user:secret@example.com/contacts?token=secret"],
        },
      };
    },
  };
  const kb = await createKnowledgeBase({ root, parser });
  const result = await kb.ingest({ path: { kind: "text", text: "metadata fidelity", title: "Metadata fidelity" } });
  const source = await kb.getSource(result.created[0]);

  assert.equal(source?.frontmatter.owner, "alice@example.com");
  assert.equal(source?.frontmatter.note, "What? yes");
  assert.equal(source?.frontmatter.callback, "https://example.com/hook");
  assert.deepEqual(source?.frontmatter.contacts, ["alice@example.com", "https://example.com/contacts"]);
});

test("ingest persists parser metadata and structured parser failures", async () => {
  const root = await tempRoot();
  const parser = {
    async parse(input) {
      if (typeof input !== "string" && input.kind === "url") {
        throw new ParserError("UNSUPPORTED_SOURCE", "No remote source.", { url: input.url });
      }
      return {
        title: "Audited Source",
        description: "Audited description",
        body: "Audited parser body",
        metadata: {
          parser: "custom",
          page_count: 2,
          warnings: ["lossy conversion"],
          url: "https://user:secret@example.com/private?token=secret",
          audit: { callback: "https://user:secret@example.com/hook?token=secret" },
        },
      };
    },
  };

  const kb = await createKnowledgeBase({ root, parser });
  const success = await kb.ingest({ path: join(root, "audited.md") });
  const sourceDoc = await readFile(join(root, "sources", "audited.md"), "utf8");
  const failure = await kb.ingest({ path: "ftp://example.com/remote.md" });

  assert.deepEqual(success.failed, []);
  assert.match(sourceDoc, /parser: custom/);
  assert.match(sourceDoc, /page_count: 2/);
  assert.match(sourceDoc, /warnings: \[lossy conversion\]/);
  assert.doesNotMatch(sourceDoc, /secret/);
  assert.equal(failure.failed[0].code, "UNSUPPORTED_SOURCE");
  assert.equal(failure.failed[0].source.url, "ftp://example.com/remote.md");
});

test("ingest reports committed source when reindex fails after write", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "indexed.md");
  await writeFile(source, "# Indexed\n\nCommitted before index failure.\n", "utf8");
  let rejectPublication = false;
  const search = {
    async publish() {
      if (rejectPublication) throw new Error("index unavailable");
    },
    async activeRevision() {
      return undefined;
    },
    async search() {
      return [];
    },
  };

  const kb = await createKnowledgeBase({ root, search });
  rejectPublication = true;
  const changeSet = await kb.ingest({ path: source });

  assert.deepEqual(changeSet.failed, []);
  assert.deepEqual(changeSet.created, ["sources/indexed.md"]);
  assert.equal(changeSet.warnings[0].code, "reindex_failed");
  assert.match(await readFile(join(root, "sources", "indexed.md"), "utf8"), /Committed before index failure/);
});
