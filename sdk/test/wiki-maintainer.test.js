import { FilesystemBundleStore } from "../dist/index.js";
import { test, assert, tempRoot, createKnowledgeBase, wrappingBundleStore, readFile, join } from "./helpers.js";

function maintenanceProvider(changes) {
  return {
    async generate() {
      return { text: "", json: { changes } };
    },
  };
}

test("WikiMaintainer.plan is byte-stable and side-effect free", async () => {
  const root = await tempRoot();
  const provider = maintenanceProvider([
    {
      action: "create",
      path: "concepts/maintenance.md",
      title: "Maintenance",
      body: "Evidence-backed maintenance guidance. [Evidence](sources/evidence.md)",
      sourcePaths: ["sources/evidence.md"],
      evidencePaths: ["sources/evidence.md"],
      reason: "The retrieved source documents the maintenance guidance.",
    },
  ]);
  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({
    path: {
      kind: "text",
      title: "Evidence",
      contentType: "text/markdown",
      text: "# Evidence\n\nEvidence-backed maintenance guidance.",
    },
  });
  const before = await kb.status();
  const maintainer = kb.maintainer();

  const first = await maintainer.plan({
    mode: "update",
    query: "maintenance guidance",
    instructions: "Propose only evidence-backed changes.",
  });
  const second = await maintainer.plan({
    mode: "update",
    query: "maintenance guidance",
    instructions: "Propose only evidence-backed changes.",
  });

  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.baseRevision, before.revision);
  assert.deepEqual(first.evidencePaths, ["sources/evidence.md"]);
  assert.equal(first.changes[0]?.action, "create");
  assert.equal((await kb.status()).revision, before.revision);
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/maintenance.md"),
    false,
  );
});

test("WikiMaintainer.discover returns a revision-bound side-effect-free Blueprint", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({
    root,
    llm: {
      async generate() {
        return {
          text: "",
          json: {
            pages: [
              {
                path: "concepts/overview.md",
                title: "Overview",
                description: "Evidence-backed overview.",
                type: "Concept",
                tags: ["company"],
                evidencePaths: ["sources/evidence.md"],
                reason: "This page provides the entry point.",
              },
            ],
            relationships: [],
            backlog: [],
          },
        };
      },
    },
  });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nCompany facts." },
  });
  const before = await kb.status();

  const blueprint = await kb.maintainer().discover({
    evidencePaths: ["sources/evidence.md"],
    organization: { catalog: { title: "Company Wiki", entryPointPath: "concepts/overview.md" } },
  });

  assert.equal(blueprint.baseRevision, before.revision);
  assert.deepEqual(
    blueprint.pages.map((page) => page.path),
    ["concepts/overview.md"],
  );
  assert.equal(blueprint.organization.catalog?.title, "Company Wiki");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply commits an evidence-backed plan at its base revision", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({
    root,
    llm: maintenanceProvider([
      {
        action: "create",
        path: "concepts/maintenance.md",
        title: "Maintenance",
        body: "Evidence-backed maintenance guidance. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "The source documents the maintenance guidance.",
      },
    ]),
  });
  await kb.ingest({
    path: {
      kind: "text",
      title: "Evidence",
      contentType: "text/markdown",
      text: "# Evidence\n\nEvidence-backed maintenance guidance.",
    },
  });
  const plan = await kb.maintainer().plan({
    mode: "update",
    query: "maintenance guidance",
    instructions: "Propose only evidence-backed changes.",
  });

  const result = await kb.maintainer().apply(plan);

  assert.equal(result.status, "applied");
  assert.equal(result.baseRevision, plan.baseRevision);
  assert.notEqual(result.committedRevision, plan.baseRevision);
  assert.equal(result.currentRevision, result.committedRevision);
  assert.deepEqual(result.changes.created, ["concepts/maintenance.md"]);
  assert.deepEqual(result.actions, [{ action: "create", path: "concepts/maintenance.md", status: "applied" }]);
  const concept = (await kb.listConcepts()).find((entry) => entry.path === "concepts/maintenance.md");
  assert.equal(concept?.body, "Evidence-backed maintenance guidance. [Evidence](../sources/evidence.md)\n");
  assert.equal((await kb.status()).searchIndexExists, true);
});

test("WikiMaintainer.plan requires Blueprint authorization for init and rejects descriptor tampering", async () => {
  const root = await tempRoot();
  const provider = {
    calls: 0,
    async generate() {
      this.calls += 1;
      return this.calls === 1
        ? {
            text: "",
            json: {
              pages: [
                {
                  path: "concepts/overview.md",
                  title: "Overview",
                  description: "Entry page.",
                  type: "Concept",
                  tags: [],
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Grounded entry page.",
                },
              ],
              relationships: [],
              backlog: [],
            },
          }
        : {
            text: "",
            json: {
              changes: [
                {
                  action: "create",
                  path: "concepts/overview.md",
                  title: "Overview",
                  body: "Grounded by [evidence](sources/evidence.md).",
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Write approved page.",
                },
              ],
            },
          };
    },
  };
  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nGrounded material." },
  });
  await assert.rejects(
    () => kb.maintainer().plan({ mode: "init", query: "initialize", instructions: "write pages" }),
    (error) => error?.code === "invalid_blueprint",
  );
  const blueprint = await kb.maintainer().discover({
    evidencePaths: ["sources/evidence.md"],
    organization: { catalog: { title: "Evidence Wiki", entryPointPath: "concepts/overview.md" } },
  });
  const plan = await kb.maintainer().plan({
    mode: "init",
    query: "initialize",
    instructions: "write pages",
    evidencePaths: ["sources/evidence.md"],
    blueprint,
  });
  assert.equal(plan.initDescriptor?.pages[0]?.path, "concepts/overview.md");
  const tampered = structuredClone(plan);
  tampered.initDescriptor.pages[0].path = "concepts/unapproved.md";
  const rejected = await kb.maintainer().apply(tampered);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.changes.failed[0]?.code, "invalid_plan");
  const applied = await kb.maintainer().apply(plan);
  assert.equal(applied.status, "applied");
  assert.ok((await kb.listConcepts()).some((concept) => concept.path === "concepts/overview.md"));
  const index = await readFile(join(root, "index.md"), "utf8");
  assert.match(index, /# Evidence Wiki/);
  assert.match(index, /## Start here/);
  assert.match(index, /\[Overview\]\(concepts\/overview\.md\)/);
});

test("WikiMaintainer.apply rejects a digest-consistent init descriptor outside organization policy", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();
  const descriptor = {
    version: 1,
    blueprintBaseRevision: before.revision,
    evidencePaths: ["sources/evidence.md"],
    organization: {
      allowedConceptPrefixes: ["concepts/allowed/"],
      maxConceptPathDepth: 8,
      maxPages: 1,
      requiredTopics: [],
    },
    pages: [
      {
        path: "concepts/outside.md",
        title: "Outside",
        description: "",
        type: "Concept",
        tags: [],
        evidencePaths: ["sources/evidence.md"],
      },
    ],
    relationships: [],
  };
  const crypto = await import("node:crypto");
  const stable = (value) => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  };
  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "init",
    query: "initialize",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    initDescriptor: {
      ...descriptor,
      blueprintDigest: crypto.createHash("sha256").update(stable(descriptor)).digest("hex"),
    },
    changes: [
      {
        action: "create",
        path: "concepts/outside.md",
        title: "Outside",
        body: "Grounded by [evidence](sources/evidence.md).",
        evidencePaths: ["sources/evidence.md"],
        reason: "Digest identity alone must not grant authorization.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_plan");
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/outside.md"),
    false,
  );
});

test("WikiMaintainer.plan binds Blueprint page metadata and rejects explicit replacements", async () => {
  const root = await tempRoot();
  const provider = {
    calls: 0,
    async generate() {
      this.calls += 1;
      return this.calls === 1
        ? {
            text: "",
            json: {
              pages: [
                {
                  path: "concepts/approved.md",
                  title: "Approved",
                  description: "Approved description.",
                  type: "Policy",
                  tags: ["approved"],
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Approved page metadata must remain binding.",
                },
              ],
              relationships: [],
              backlog: [],
            },
          }
        : {
            text: "",
            json: {
              changes: [
                {
                  action: "create",
                  path: "concepts/approved.md",
                  body: "Grounded body.",
                  evidencePaths: ["sources/evidence.md"],
                  reason: "This must not replace approved metadata.",
                },
              ],
            },
          };
    },
  };
  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const blueprint = await kb.maintainer().discover({ evidencePaths: ["sources/evidence.md"] });

  const plan = await kb.maintainer().plan({
    mode: "init",
    query: "initialize",
    instructions: "Write the approved page.",
    blueprint,
  });
  assert.deepEqual(plan.changes[0]?.tags, ["approved"]);
  assert.equal(plan.changes[0]?.title, "Approved");
  assert.equal(plan.changes[0]?.type, "Policy");

  const replaced = structuredClone(plan);
  replaced.changes[0].type = "Incident";
  const rejected = await kb.maintainer().apply(replaced);
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.changes.failed[0]?.code, "invalid_plan");
});

test("WikiMaintainer.apply rejects all Blueprint init writes when an authorized page cannot be created", async () => {
  const root = await tempRoot();
  const provider = {
    calls: 0,
    async generate() {
      this.calls += 1;
      return this.calls === 1
        ? {
            text: "",
            json: {
              pages: [
                {
                  path: "concepts/first.md",
                  title: "First",
                  description: "First description.",
                  type: "Concept",
                  tags: [],
                  evidencePaths: ["sources/evidence.md"],
                  reason: "First Blueprint page.",
                },
                {
                  path: "concepts/existing.md",
                  title: "Existing",
                  description: "Existing description.",
                  type: "Concept",
                  tags: [],
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Second Blueprint page.",
                },
              ],
              relationships: [],
              backlog: [],
            },
          }
        : {
            text: "",
            json: {
              changes: [
                {
                  action: "create",
                  path: "concepts/first.md",
                  title: "First",
                  description: "First description.",
                  type: "Concept",
                  tags: [],
                  body: "Grounded first page. [Evidence](sources/evidence.md)",
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Write first page.",
                },
                {
                  action: "create",
                  path: "concepts/existing.md",
                  title: "Existing",
                  description: "Existing description.",
                  type: "Concept",
                  tags: [],
                  body: "Grounded existing page. [Evidence](sources/evidence.md)",
                  evidencePaths: ["sources/evidence.md"],
                  reason: "This conflicts with an existing concept.",
                },
              ],
            },
          };
    },
  };
  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  await kb.writeConcept({ path: "concepts/existing.md", title: "Existing", body: "Pre-existing concept." });
  const blueprint = await kb.maintainer().discover({
    evidencePaths: ["sources/evidence.md"],
    organization: { catalog: { title: "Atomic Wiki" } },
  });
  const plan = await kb.maintainer().plan({
    mode: "init",
    query: "initialize",
    instructions: "Write the approved pages.",
    blueprint,
  });

  const result = await kb.maintainer().apply(plan);

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "concept_exists");
  assert.equal(result.actions.find((action) => action.path === "concepts/first.md")?.code, "init_page_rejected");
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/first.md"),
    false,
  );
  assert.equal(
    (await kb.listConcepts()).find((concept) => concept.path === "concepts/existing.md")?.body,
    "Pre-existing concept.\n",
  );
});

test("WikiMaintainer.apply rejects Blueprint init when its configured catalog collides with an unowned index", async () => {
  const root = await tempRoot();
  const provider = {
    calls: 0,
    async generate() {
      this.calls += 1;
      return this.calls === 1
        ? {
            text: "",
            json: {
              pages: [
                {
                  path: "concepts/overview.md",
                  title: "Overview",
                  description: "Entry page.",
                  type: "Concept",
                  tags: [],
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Grounded entry page.",
                },
              ],
              relationships: [],
              backlog: [],
            },
          }
        : {
            text: "",
            json: {
              changes: [
                {
                  action: "create",
                  path: "concepts/overview.md",
                  title: "Overview",
                  body: "Grounded by [evidence](sources/evidence.md).",
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Write approved page.",
                },
              ],
            },
          };
    },
  };
  const store = new FilesystemBundleStore(root);
  const kb = await createKnowledgeBase({ store, llm: provider });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nGrounded material." },
  });
  const before = await kb.status();
  await store.commit({
    expectedRevision: before.revision,
    writes: [{ path: "index.md", content: '---\nokf_version: "0.1"\n---\n\n# User index\n' }],
    deletes: [],
    audit: { operation: "fixture", lines: [] },
  });
  const blueprint = await kb.maintainer().discover({
    evidencePaths: ["sources/evidence.md"],
    organization: { catalog: { title: "Evidence Wiki", entryPointPath: "concepts/overview.md" } },
  });
  const plan = await kb.maintainer().plan({
    mode: "init",
    query: "initialize",
    instructions: "write pages",
    evidencePaths: ["sources/evidence.md"],
    blueprint,
  });

  const result = await kb.maintainer().apply(plan);

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "unowned_catalog_conflict");
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/overview.md"),
    false,
  );
});

test("WikiMaintainer.apply rejects undeclared relative concept links during Blueprint init", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();
  const descriptor = {
    version: 1,
    blueprintBaseRevision: before.revision,
    evidencePaths: ["sources/evidence.md"],
    organization: { allowedConceptPrefixes: ["concepts/"], maxConceptPathDepth: 8, maxPages: 50, requiredTopics: [] },
    pages: [
      {
        path: "concepts/nested/first.md",
        title: "First",
        description: "",
        type: "Concept",
        tags: [],
        evidencePaths: ["sources/evidence.md"],
      },
    ],
    relationships: [],
  };
  const crypto = await import("node:crypto");
  const stable = (value) => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  };
  const plan = {
    version: 1,
    baseRevision: before.revision,
    mode: "init",
    query: "initialize",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    initDescriptor: {
      ...descriptor,
      blueprintDigest: crypto.createHash("sha256").update(stable(descriptor)).digest("hex"),
    },
    changes: [
      {
        action: "create",
        path: "concepts/nested/first.md",
        title: "First",
        body: "See [other](../other.md).",
        evidencePaths: ["sources/evidence.md"],
        reason: "This must reject undeclared relative links.",
      },
    ],
  };

  const result = await kb.maintainer().apply(plan);
  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
});

test("WikiMaintainer.apply normalizes a declared Blueprint relationship to resolve after serialization", async () => {
  const root = await tempRoot();
  const provider = {
    calls: 0,
    async generate() {
      this.calls += 1;
      return this.calls === 1
        ? {
            text: "",
            json: {
              pages: [
                {
                  path: "concepts/first.md",
                  title: "First",
                  description: "First concept.",
                  type: "Concept",
                  tags: [],
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Grounded first concept.",
                },
                {
                  path: "concepts/second.md",
                  title: "Second",
                  description: "Second concept.",
                  type: "Concept",
                  tags: [],
                  evidencePaths: ["sources/evidence.md"],
                  reason: "Grounded second concept.",
                },
              ],
              relationships: [
                {
                  from: "concepts/first.md",
                  to: "concepts/second.md",
                  meaning: "First leads to second.",
                  evidencePaths: ["sources/evidence.md"],
                },
              ],
              backlog: [],
            },
          }
        : {
            text: "",
            json: {
              changes: [
                {
                  action: "create",
                  path: "concepts/first.md",
                  title: "First",
                  body: 'See [second](concepts/second.md "Related concept") and [evidence](sources/evidence.md).',
                  evidencePaths: ["sources/evidence.md"],
                  reason: "The declared relation must resolve after writing.",
                },
                {
                  action: "create",
                  path: "concepts/second.md",
                  title: "Second",
                  body: "Grounded second concept. [Evidence](sources/evidence.md)",
                  evidencePaths: ["sources/evidence.md"],
                  reason: "The declared target is written in the same transaction.",
                },
              ],
            },
          };
    },
  };
  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const blueprint = await kb.maintainer().discover({ evidencePaths: ["sources/evidence.md"] });
  const plan = await kb.maintainer().plan({
    mode: "init",
    query: "initialize linked concepts",
    instructions: "Write the discovered concepts.",
    blueprint,
  });

  const result = await kb.maintainer().apply(plan);

  assert.equal(result.status, "applied");
  const first = (await kb.listConcepts()).find((concept) => concept.path === "concepts/first.md");
  assert.match(first?.body ?? "", /\[second\]\(second\.md "Related concept"\)/);
  assert.equal((await kb.validate()).warnings.length, 0);
});

test("WikiMaintainer.apply rejects a Blueprint relationship found only in non-rendered Markdown", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();
  const descriptor = {
    version: 1,
    blueprintBaseRevision: before.revision,
    evidencePaths: ["sources/evidence.md"],
    organization: { allowedConceptPrefixes: ["concepts/"], maxConceptPathDepth: 8, maxPages: 50, requiredTopics: [] },
    pages: [
      {
        path: "concepts/first.md",
        title: "First",
        description: "",
        type: "Concept",
        tags: [],
        evidencePaths: ["sources/evidence.md"],
      },
      {
        path: "concepts/second.md",
        title: "Second",
        description: "",
        type: "Concept",
        tags: [],
        evidencePaths: ["sources/evidence.md"],
      },
    ],
    relationships: [{ from: "concepts/first.md", to: "concepts/second.md" }],
  };
  const crypto = await import("node:crypto");
  const stable = (value) => {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  };
  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "init",
    query: "coded relationship",
    policy: { maxChanges: 2, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    initDescriptor: {
      ...descriptor,
      blueprintDigest: crypto.createHash("sha256").update(stable(descriptor)).digest("hex"),
    },
    changes: [
      {
        action: "create",
        path: "concepts/first.md",
        title: "First",
        body: "\\[Second][relation]\n\n![Second][relation]\n\n    [Second](second.md)\n\n[relation]: second.md\n\n[Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "Code must not satisfy a required relationship.",
      },
      {
        action: "create",
        path: "concepts/second.md",
        title: "Second",
        body: "[Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "The relationship target is otherwise valid.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply writes canonical bundle citations as resolving concept-relative links", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "relative citation",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/relative-citation.md",
        title: "Relative citation",
        body: "See [evidence](sources/evidence.md).",
        sourcePaths: ["sources/evidence.md"],
        evidencePaths: ["sources/evidence.md"],
        reason: "The source supports this concept.",
      },
    ],
  });

  assert.equal(result.status, "applied");
  const concept = (await kb.listConcepts()).find((entry) => entry.path === "concepts/relative-citation.md");
  assert.equal(concept?.body, "See [evidence](../sources/evidence.md).\n");
  assert.deepEqual(concept?.frontmatter.source_paths, ["sources/evidence.md"]);
  assert.deepEqual((await kb.validate()).warnings, []);
});

test("WikiMaintainer.apply does not treat fenced or indented code as evidence citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });

  for (const body of [
    "```md\n[evidence](sources/evidence.md)\n```",
    "    [evidence](sources/evidence.md)",
    "\t[evidence](sources/evidence.md)",
    ">     [evidence](sources/evidence.md)",
    "> ```md\n> [evidence](sources/evidence.md)\n> ```",
  ]) {
    const before = await kb.status();
    const result = await kb.maintainer().apply({
      version: 1,
      baseRevision: before.revision,
      mode: "update",
      query: "citation code example",
      policy: { maxChanges: 1, protectedPaths: [] },
      evidencePaths: ["sources/evidence.md"],
      changes: [
        {
          action: "create",
          path: "concepts/code-only-citation.md",
          title: "Code-only citation",
          body,
          evidencePaths: ["sources/evidence.md"],
          reason: "A code example is not supporting evidence.",
        },
      ],
    });

    assert.equal(result.status, "rejected");
    assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
    assert.equal((await kb.status()).revision, before.revision);
  }
});

test("WikiMaintainer.apply rejects malformed, escaped, and commented evidence-link syntax", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });

  for (const body of [
    "Malformed citation ](sources/evidence.md).",
    "Escaped citation \\[Evidence](sources/evidence.md).",
    "Escaped closing bracket [Evidence\\](sources/evidence.md).",
    "[Evidence]`not a destination`(sources/evidence.md)",
    "`[Evidence](sources/evidence.md)\nstill code`",
    "<!-- Commented citation [Evidence](sources/evidence.md) -->",
  ]) {
    const before = await kb.status();
    const result = await kb.maintainer().apply({
      version: 1,
      baseRevision: before.revision,
      mode: "update",
      query: "non-rendered evidence link",
      policy: { maxChanges: 1, protectedPaths: [] },
      evidencePaths: ["sources/evidence.md"],
      changes: [
        {
          action: "create",
          path: "concepts/non-rendered-link.md",
          title: "Non-rendered link",
          body,
          evidencePaths: ["sources/evidence.md"],
          reason: "Only rendered Markdown links may support a maintenance change.",
        },
      ],
    });

    assert.equal(result.status, "rejected");
    assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
    assert.equal((await kb.status()).revision, before.revision);
  }
});

test("WikiMaintainer.apply accepts rendered inline evidence after code comment markers and with nested labels", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });

  for (const [suffix, body] of [
    ["after-code-comment-marker", "`<!--` [Evidence](sources/evidence.md)"],
    ["nested-label", "See [Evidence [current]](sources/evidence.md)."],
    ["escaped-bracket", "See [Evidence \\]](sources/evidence.md)."],
  ]) {
    const before = await kb.status();
    const result = await kb.maintainer().apply({
      version: 1,
      baseRevision: before.revision,
      mode: "update",
      query: "rendered inline evidence",
      policy: { maxChanges: 1, protectedPaths: [] },
      evidencePaths: ["sources/evidence.md"],
      changes: [
        {
          action: "create",
          path: `concepts/rendered-inline-evidence-${suffix}.md`,
          title: `Rendered inline evidence ${suffix}`,
          body,
          evidencePaths: ["sources/evidence.md"],
          reason: "Rendered inline Markdown must remain valid evidence.",
        },
      ],
    });

    assert.equal(result.status, "applied");
    assert.equal((await kb.validate()).warnings.length, 0);
  }
});

test("WikiMaintainer.apply preserves literal bundle links in code while normalizing evidence links", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();
  const body = [
    "See [evidence](sources/evidence.md).",
    "",
    "Literal `[example](sources/evidence.md)`.",
    "",
    "```md",
    "[fenced](sources/evidence.md)",
    "```",
  ].join("\n");

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "citation code examples",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/citation-examples.md",
        title: "Citation examples",
        body,
        evidencePaths: ["sources/evidence.md"],
        reason: "The source supports the examples.",
      },
    ],
  });

  assert.equal(result.status, "applied");
  const concept = (await kb.listConcepts()).find((entry) => entry.path === "concepts/citation-examples.md");
  assert.match(concept?.body ?? "", /See \[evidence\]\(\.\.\/sources\/evidence\.md\)\./);
  assert.match(concept?.body ?? "", /Literal `\[example\]\(sources\/evidence\.md\)`\./);
  assert.match(concept?.body ?? "", /```md\n\[fenced\]\(sources\/evidence\.md\)\n```/);
});

test("WikiMaintainer.apply rejects reference-style and HTML evidence links", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });

  for (const [path, body] of [
    ["concepts/reference-link.md", "See [Evidence][source].\n\n[source]: sources/evidence.md"],
    ["concepts/html-link.md", '<a href="sources/evidence.md">Evidence</a>'],
  ]) {
    const before = await kb.status();
    const result = await kb.maintainer().apply({
      version: 1,
      baseRevision: before.revision,
      mode: "update",
      query: "unsupported evidence link form",
      policy: { maxChanges: 1, protectedPaths: [] },
      evidencePaths: ["sources/evidence.md"],
      changes: [
        {
          action: "create",
          path,
          title: "Unsupported evidence link",
          body,
          evidencePaths: ["sources/evidence.md"],
          reason: "Maintenance links must use the canonical normalizable form.",
        },
      ],
    });

    assert.equal(result.status, "rejected");
    assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
    assert.equal((await kb.status()).revision, before.revision);
  }
});

test("WikiMaintainer.apply rejects a concept link with a fragment outside approved evidence", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  await kb.writeConcept({ path: "concepts/other.md", title: "Other", body: "# Section\n\nOther concept." });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "fragment bypass",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/fragment-bypass.md",
        title: "Fragment bypass",
        body: "Unapproved [concept](concepts/other.md#section).",
        evidencePaths: ["sources/evidence.md"],
        reason: "This must be rejected.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects Source Document types under concepts paths", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "invalid source document",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/stranded.md",
        type: "Source Document",
        title: "Stranded",
        body: "This must not become a source document.",
        evidencePaths: ["sources/evidence.md"],
        reason: "Invalid maintenance output.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_plan");
  assert.equal((await kb.status()).revision, before.revision);
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/stranded.md"),
    false,
  );
});

test("WikiMaintainer.apply rejects Source Document frontmatter under concepts paths", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "invalid source document frontmatter",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/frontmatter-source.md",
        title: "Stranded",
        body: "This must not become a source document.",
        frontmatter: { type: "Source Document" },
        evidencePaths: ["sources/evidence.md"],
        reason: "Invalid maintenance output.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_plan");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects a stale plan without writing its changes", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({
    root,
    llm: maintenanceProvider([
      {
        action: "create",
        path: "concepts/maintenance.md",
        title: "Maintenance",
        body: "Evidence-backed maintenance guidance. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "The source documents the maintenance guidance.",
      },
    ]),
  });
  await kb.ingest({
    path: {
      kind: "text",
      title: "Evidence",
      contentType: "text/markdown",
      text: "# Evidence\n\nEvidence-backed maintenance guidance.",
    },
  });
  const plan = await kb.maintainer().plan({
    mode: "update",
    query: "maintenance guidance",
    instructions: "Propose only evidence-backed changes.",
  });
  await kb.writeConcept({ path: "concepts/concurrent.md", title: "Concurrent", body: "A concurrent change." });

  const result = await kb.maintainer().apply(plan);

  assert.equal(result.status, "rejected");
  assert.equal(result.committedRevision, undefined);
  assert.equal(result.changes.failed[0]?.code, "revision_conflict");
  assert.equal(
    (await kb.listConcepts()).some((entry) => entry.path === "concepts/maintenance.md"),
    false,
  );
});

test("WikiMaintainer.apply rejects unsupported serialized plan headers", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 2,
    baseRevision: before.revision,
    mode: "unsupported",
    query: "invalid header",
    policy: { maxChanges: 0, protectedPaths: [] },
    evidencePaths: [],
    changes: [],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_plan");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects a non-object serialized plan", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const before = await kb.status();

  const result = await kb.maintainer().apply(null);

  assert.equal(result.status, "rejected");
  assert.equal(result.baseRevision, "");
  assert.equal(result.currentRevision, before.revision);
  assert.equal(result.changes.failed[0]?.code, "invalid_plan");
});

test("WikiMaintainer.apply rejects serialized plans with a malformed revision or policy", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const before = await kb.status();

  for (const plan of [
    {
      version: 1,
      baseRevision: 42,
      mode: "update",
      query: "invalid revision",
      policy: { maxChanges: 0, protectedPaths: [] },
      evidencePaths: [],
      changes: [],
    },
    {
      version: 1,
      baseRevision: before.revision,
      mode: "update",
      query: "missing policy",
      evidencePaths: [],
      changes: [],
    },
  ]) {
    const result = await kb.maintainer().apply(plan);
    assert.equal(result.status, "rejected");
    assert.equal(result.changes.failed[0]?.code, "invalid_plan");
  }
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects fabricated evidence without mutating the Bundle", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "fabricated evidence",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/missing.md"],
    changes: [
      {
        action: "create",
        path: "concepts/fabricated.md",
        title: "Fabricated",
        body: "This must not be written.",
        evidencePaths: ["sources/missing.md"],
        reason: "Fabricated source.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
  assert.equal((await kb.status()).revision, before.revision);
  assert.equal(
    (await kb.listConcepts()).some((entry) => entry.path === "concepts/fabricated.md"),
    false,
  );
});

test("WikiMaintainer.plan sends only selected evidence and no unselected concept bodies to the provider", async () => {
  const root = await tempRoot();
  let request;
  const kb = await createKnowledgeBase({
    root,
    llm: {
      async generate(value) {
        request = value;
        return { text: "", json: { changes: [] } };
      },
    },
  });
  const source = (
    await kb.ingest({
      path: { kind: "text", title: "Public Evidence", contentType: "text/markdown", text: "# Public\n\nPublic facts." },
    })
  ).created[0];
  await kb.writeConcept({
    path: "concepts/private.md",
    title: "Private",
    body: "UNSELECTED_SECRET_CONTEXT_9b6b36d7",
    sourcePaths: [source],
  });

  await kb.maintainer().plan({
    mode: "update",
    query: "public facts",
    instructions: "Propose a focused update.",
    evidencePaths: [source],
  });

  assert.equal(JSON.stringify(request.messages).includes("UNSELECTED_SECRET_CONTEXT_9b6b36d7"), false);
});

test("WikiMaintainer.apply rejects a write without a citation to its declared evidence", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const source = (
    await kb.ingest({
      path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nVerified fact." },
    })
  ).created[0];
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "unreferenced assertion",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [source],
    changes: [
      {
        action: "create",
        path: "concepts/unreferenced.md",
        title: "Unreferenced",
        body: "An unsupported assertion without a bundle citation.",
        evidencePaths: [source],
        reason: "The evidence is declared but not cited.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects unapproved source paths and citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "unapproved evidence",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/unsafe.md",
        title: "Unsafe",
        body: "Fabricated citation: sources/missing.md.",
        sourcePaths: ["sources/missing.md"],
        evidencePaths: ["sources/evidence.md"],
        reason: "This must be rejected.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
  assert.equal((await kb.status()).revision, before.revision);
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/unsafe.md"),
    false,
  );
});

test("WikiMaintainer.apply rejects a fabricated nested citation", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "nested fabricated evidence",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/geo/safe.md",
        title: "Safe",
        body: "Fabricated [nested citation](sources/geo/missing.md).",
        evidencePaths: ["sources/evidence.md"],
        reason: "This must be rejected.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects an unapproved reference-style citation", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "unapproved reference citation",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/reference-unsafe.md",
        title: "Reference Unsafe",
        body: "See [secret][source].\n\n[source]: sources/unapproved.md",
        evidencePaths: ["sources/evidence.md"],
        reason: "This must be rejected.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.plan rejects a provider plan that exceeds its change budget", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({
    root,
    llm: maintenanceProvider([
      {
        action: "create",
        path: "concepts/first.md",
        title: "First",
        body: "First change. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "Evidence.",
      },
      {
        action: "create",
        path: "concepts/second.md",
        title: "Second",
        body: "Second change. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "Evidence.",
      },
    ]),
  });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nSource evidence." },
  });

  await assert.rejects(
    () =>
      kb.maintainer().plan({
        mode: "update",
        query: "two changes",
        instructions: "Propose changes.",
        policy: { maxChanges: 1 },
      }),
    (error) => error?.code === "maintenance_budget_exceeded",
  );
});

test("WikiMaintainer.apply reports a true no-op for an unchanged update", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nSource evidence." },
  });
  await kb.writeConcept({
    path: "concepts/current.md",
    title: "Current",
    body: "Current content. [Evidence](../sources/evidence.md)",
    sourcePaths: ["sources/evidence.md"],
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "current content",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "update",
        path: "concepts/current.md",
        title: "Current",
        body: "Current content. [Evidence](sources/evidence.md)",
        sourcePaths: ["sources/evidence.md"],
        evidencePaths: ["sources/evidence.md"],
        reason: "Already current.",
      },
    ],
  });

  assert.equal(result.status, "no-op");
  assert.deepEqual(result.changes.skipped, ["concepts/current.md"]);
  assert.equal(result.actions[0]?.code, "unchanged");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects lifecycle frontmatter on ordinary updates", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const source = (
    await kb.ingest({
      path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nCurrent evidence." },
    })
  ).created[0];
  await kb.writeConcept({
    path: "concepts/current.md",
    title: "Current",
    body: "Current supported statement. [Evidence](sources/evidence.md)",
    sourcePaths: [source],
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "attempt lifecycle mutation",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [source],
    changes: [
      {
        action: "update",
        path: "concepts/current.md",
        title: "Current",
        body: "Mutated without an explicit resolution. [Evidence](sources/evidence.md)",
        evidencePaths: [source],
        frontmatter: { review_required: false },
        reason: "Generic updates cannot alter lifecycle state.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "lifecycle_state_mutation_forbidden");
  assert.equal((await kb.status()).revision, before.revision);
  const concept = (await kb.listConcepts()).find((entry) => entry.path === "concepts/current.md");
  assert.equal(concept?.body, "Current supported statement. [Evidence](sources/evidence.md)\n");
});

test("WikiMaintainer.apply resolves review while preserving existing concept navigation", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const source = (
    await kb.ingest({
      path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nFirst version." },
    })
  ).created[0];
  await kb.writeConcept({
    path: "concepts/linked.md",
    title: "Linked",
    body: "Linked concept.",
    sourcePaths: [source],
  });
  await kb.writeConcept({
    path: "concepts/review-navigation.md",
    title: "Review navigation",
    body: "First statement. [Evidence](sources/evidence.md) [Linked](linked.md)",
    sourcePaths: [source],
  });
  await kb.update({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nSecond version." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "resolve review without dropping navigation",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [source],
    changes: [
      {
        action: "resolveReview",
        path: "concepts/review-navigation.md",
        title: "Review navigation",
        body: "Second statement. [Evidence](sources/evidence.md) [Linked](linked.md)",
        sourcePaths: [source],
        evidencePaths: [source],
        reason: "Current evidence supports the reviewed statement while navigation remains valid.",
      },
    ],
  });

  assert.equal(result.status, "applied");
  const resolved = (await kb.listConcepts()).find((concept) => concept.path === "concepts/review-navigation.md");
  assert.equal(resolved?.frontmatter.review_required, "false");
  assert.match(resolved?.body ?? "", /\[Linked\]\(linked\.md\)/);
});

test("WikiMaintainer.apply rejects a new concept link while resolving review", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const source = (
    await kb.ingest({
      path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nFirst version." },
    })
  ).created[0];
  await kb.writeConcept({
    path: "concepts/new-target.md",
    title: "New target",
    body: "Target.",
    sourcePaths: [source],
  });
  await kb.writeConcept({
    path: "concepts/review-new-link.md",
    title: "Review new link",
    body: "First statement. [Evidence](sources/evidence.md)",
    sourcePaths: [source],
  });
  await kb.update({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nSecond version." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "resolve review with a new navigation link",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [source],
    changes: [
      {
        action: "resolveReview",
        path: "concepts/review-new-link.md",
        title: "Review new link",
        body: "Second statement. [Evidence](sources/evidence.md) [New target](new-target.md)",
        sourcePaths: [source],
        evidencePaths: [source],
        reason: "A review resolution must not add navigation without an approved relationship.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "invalid_evidence");
});

test("WikiMaintainer.apply resolves review only with all pending current evidence", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const first = await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nFirst version." },
  });
  const source = first.created[0];
  await kb.writeConcept({
    path: "concepts/review.md",
    title: "Review",
    body: "First supported statement. [Evidence](sources/evidence.md)",
    sourcePaths: [source],
  });
  await kb.update({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nSecond version." },
  });
  const before = await kb.status();

  const rejected = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "repair review",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [],
    changes: [
      {
        action: "resolveReview",
        path: "concepts/review.md",
        title: "Review",
        body: "Second supported statement. [Evidence](sources/evidence.md)",
        evidencePaths: [],
        reason: "Missing evidence must reject.",
      },
    ],
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.changes.failed[0]?.code, "invalid_evidence");

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "repair review",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [source],
    changes: [
      {
        action: "resolveReview",
        path: "concepts/review.md",
        title: "Review",
        body: "Second supported statement. [Evidence](sources/evidence.md)",
        sourcePaths: [source],
        evidencePaths: [source],
        reason: "Current evidence repairs the concept.",
      },
    ],
  });

  assert.equal(result.status, "applied");
  const resolved = (await kb.listConcepts()).find((concept) => concept.path === "concepts/review.md");
  assert.equal(resolved?.frontmatter.review_required, "false");
  assert.equal(resolved?.frontmatter.review_required_at, undefined);
  assert.equal(resolved?.frontmatter.review_required_source_paths, undefined);
});

test("WikiMaintainer.apply requires every remaining review source before resolving stale concepts", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  const removed = (
    await kb.ingest({
      path: { kind: "text", title: "Removed", contentType: "text/markdown", text: "# Removed\n\nOld evidence." },
    })
  ).created[0];
  const current = (
    await kb.ingest({
      path: { kind: "text", title: "Current", contentType: "text/markdown", text: "# Current\n\nFirst version." },
    })
  ).created[0];
  const replacement = (
    await kb.ingest({
      path: {
        kind: "text",
        title: "Replacement",
        contentType: "text/markdown",
        text: "# Replacement\n\nCurrent evidence.",
      },
    })
  ).created[0];
  await kb.writeConcept({
    path: "concepts/stale-with-review.md",
    title: "Stale with review",
    body: "Original statement. [Removed](sources/removed.md) [Current](sources/current.md)",
    sourcePaths: [removed, current],
  });
  await kb.update({
    path: { kind: "text", title: "Current", contentType: "text/markdown", text: "# Current\n\nUpdated version." },
  });
  await kb.removeSource({ path: removed });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "resolve stale concept without reviewing current evidence",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [replacement],
    changes: [
      {
        action: "resolveStale",
        path: "concepts/stale-with-review.md",
        title: "Stale with review",
        body: `Replacement statement. [Replacement](${replacement})`,
        sourcePaths: [replacement],
        evidencePaths: [replacement],
        reason: "Replacement does not cover the remaining review-required source.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.changes.failed[0]?.code, "review_evidence_incomplete");
  const concept = (await kb.listConcepts()).find((entry) => entry.path === "concepts/stale-with-review.md");
  assert.equal(concept?.frontmatter.stale, "true");
  assert.deepEqual(concept?.frontmatter.review_required_source_paths, [current]);
});

test("WikiMaintainer.apply resolves stale concepts by removing stale lifecycle metadata", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Removed Evidence", contentType: "text/markdown", text: "# Removed\n\nOld evidence." },
  });
  await kb.ingest({
    path: {
      kind: "text",
      title: "Replacement Evidence",
      contentType: "text/markdown",
      text: "# Replacement\n\nCurrent evidence.",
    },
  });
  const sources = await kb.listSources();
  const removed = sources.find((source) => source.frontmatter.title === "Removed Evidence");
  const replacement = sources.find((source) => source.frontmatter.title === "Replacement Evidence");
  assert.ok(removed);
  assert.ok(replacement);
  await kb.writeConcept({
    path: "concepts/stale.md",
    title: "Stale",
    body: `Current concept body. [Replacement Evidence](${replacement.path})`,
    sourcePaths: [removed.path],
  });
  await kb.removeSource({ path: removed.path });
  const stale = (await kb.listConcepts()).find((concept) => concept.path === "concepts/stale.md");
  assert.equal(stale?.frontmatter.stale, "true");
  assert.ok(stale?.frontmatter.stale_at);
  assert.equal(stale?.frontmatter.stale_reason, "source_removed");
  assert.deepEqual(stale?.frontmatter.stale_source_paths, [removed.path]);

  const before = await kb.status();
  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "resolve stale concept",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: [replacement.path],
    changes: [
      {
        action: "resolveStale",
        path: "concepts/stale.md",
        title: "Stale",
        body: `Current concept body. [Replacement Evidence](${replacement.path})`,
        sourcePaths: [replacement.path],
        evidencePaths: [replacement.path],
        reason: "Replacement evidence restores the concept.",
      },
    ],
  });

  assert.equal(result.status, "applied");
  const resolved = (await kb.listConcepts()).find((concept) => concept.path === "concepts/stale.md");
  assert.equal(resolved?.frontmatter.stale, "false");
  assert.equal(resolved?.frontmatter.stale_at, undefined);
  assert.equal(resolved?.frontmatter.stale_reason, undefined);
  assert.equal(resolved?.frontmatter.stale_source_paths, undefined);
  assert.deepEqual(resolved?.frontmatter.source_paths, [replacement.path]);
});

test("WikiMaintainer.apply does not report validation-rejected writes as applied", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "invalid concept type",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/invalid.md",
        type: "",
        title: "Invalid",
        body: "Invalid type should fail projection validation. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "This must be rejected.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.deepEqual(result.changes.created, []);
  assert.deepEqual(result.changes.updated, []);
  assert.equal(result.actions[0]?.status, "rejected");
  assert.equal(result.actions[0]?.code, "validation_rejected");
  assert.equal((await kb.status()).revision, before.revision);
});

test("WikiMaintainer.apply rejects a replacement validation error even when the count is unchanged", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  const kb = await createKnowledgeBase({ store, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const beforeInvalidDocument = await kb.status();
  await store.commit({
    expectedRevision: beforeInvalidDocument.revision,
    writes: [
      {
        path: "concepts/baseline.md",
        content:
          "---\ntitle: Valid baseline\ntype: Concept\ntimestamp: 1970-01-01T00:00:00.000Z\ntags: []\nsource_paths:\n  - sources/evidence.md\n---\n\nAn invalid [bundle link](../../outside.md).\n",
      },
    ],
    deletes: [],
    audit: { operation: "fixture", lines: [] },
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "replace one validation error with another",
    policy: { maxChanges: 2, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "update",
        path: "concepts/baseline.md",
        title: "Valid baseline",
        body: "This replaces the invalid baseline document. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "Repair the existing document.",
      },
      {
        action: "create",
        path: "concepts/new-invalid.md",
        type: "",
        title: "New invalid document",
        body: "This would introduce a different validation error. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "This must be rejected.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(
    result.actions.every((action) => action.status === "rejected"),
    true,
  );
  assert.equal(
    result.changes.failed.every((failure) => failure.code === "validation_rejected"),
    true,
  );
  assert.equal((await kb.status()).revision, before.revision);
  assert.equal(
    (await kb.listConcepts()).some((concept) => concept.path === "concepts/new-invalid.md"),
    false,
  );
});

test("WikiMaintainer.apply reports a committed result when post-commit inspection fails", async () => {
  const root = await tempRoot();
  const backingStore = new FilesystemBundleStore(root);
  let snapshotCalls = 0;
  let failSnapshotAt;
  const store = wrappingBundleStore(backingStore, (request) => backingStore.commit(request));
  const snapshot = store.snapshot;
  store.snapshot = async () => {
    snapshotCalls += 1;
    if (snapshotCalls === failSnapshotAt) throw new Error("snapshot unavailable");
    return await snapshot();
  };
  const kb = await createKnowledgeBase({ store, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  const before = await kb.status();
  failSnapshotAt = snapshotCalls + 3;

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "post-commit inspection failure",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/committed.md",
        title: "Committed",
        body: "Commit succeeds before inspection fails. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "The durable commit must remain accurately reported.",
      },
    ],
  });

  assert.equal(result.status, "applied");
  assert.equal(result.committedRevision === undefined, false);
  assert.deepEqual(result.changes.created, ["concepts/committed.md"]);
  assert.equal(result.actions[0]?.status, "applied");
  assert.equal(result.changes.warnings[0]?.code, "post_commit_inspection_failed");
  failSnapshotAt = undefined;
  assert.ok((await kb.listConcepts()).some((concept) => concept.path === "concepts/committed.md"));
});

test("WikiMaintainer.apply reports pending actions as rejected when the commit fails", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  const commit = store.commit.bind(store);
  let failCommits = false;
  store.commit = async (request) => {
    if (failCommits) throw new Error("commit unavailable");
    return await commit(request);
  };
  const kb = await createKnowledgeBase({ store, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nEvidence." },
  });
  failCommits = true;
  const before = await kb.status();
  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "commit failure",
    policy: { maxChanges: 1, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "create",
        path: "concepts/failed.md",
        title: "Failed",
        body: "Commit must fail. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "This should not report as applied.",
      },
    ],
  });

  assert.equal(result.status, "rejected");
  assert.deepEqual(result.changes.created, []);
  assert.equal(result.actions[0]?.status, "rejected");
  assert.equal(result.actions[0]?.code, "commit_failed");
});

test("WikiMaintainer.apply commits valid changes while reporting a guarded update rejection", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root, llm: maintenanceProvider([]) });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nSource evidence." },
  });
  await kb.writeConcept({
    path: "concepts/protected.md",
    title: "Protected",
    body: "# Contract\n\nKeep this source citation: sources/evidence.md.",
    sourcePaths: ["sources/evidence.md"],
  });
  const before = await kb.status();

  const result = await kb.maintainer().apply({
    version: 1,
    baseRevision: before.revision,
    mode: "update",
    query: "repair concepts",
    policy: { maxChanges: 2, protectedPaths: [] },
    evidencePaths: ["sources/evidence.md"],
    changes: [
      {
        action: "update",
        path: "concepts/protected.md",
        title: "Protected",
        body: "Replacement text drops the contract and citation. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "Unsafe update to reject.",
      },
      {
        action: "create",
        path: "concepts/valid.md",
        title: "Valid",
        body: "A separate evidence-backed change. [Evidence](sources/evidence.md)",
        evidencePaths: ["sources/evidence.md"],
        reason: "Safe change.",
      },
    ],
  });

  assert.equal(result.status, "partial");
  assert.deepEqual(result.changes.created, ["concepts/valid.md"]);
  assert.equal(result.changes.failed[0]?.code, "guarded_update_rejected");
  assert.equal(
    (await kb.listConcepts()).some((entry) => entry.path === "concepts/valid.md"),
    true,
  );
  const protectedConcept = (await kb.listConcepts()).find((entry) => entry.path === "concepts/protected.md");
  assert.match(protectedConcept?.body ?? "", /Keep this source citation/);
});
