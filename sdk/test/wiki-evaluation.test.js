import { FilesystemBundleStore } from "../dist/index.js";
import { test, assert, tempRoot, createKnowledgeBase } from "./helpers.js";

test("evaluate reports deterministic lifecycle and provenance diagnostics without mutation", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({ path: "concepts/unsupported.md", title: "Unsupported", body: "Thin." });
  const before = await kb.status();

  const report = await kb.evaluate({ minimumBodyCharacters: 20, detectDuplicateTitles: true });

  assert.equal(report.revision, before.revision);
  assert.deepEqual(
    report.findings.map((finding) => [finding.code, finding.path]),
    [
      ["missing_provenance", "concepts/unsupported.md"],
      ["thin_concept", "concepts/unsupported.md"],
    ],
  );
  assert.equal((await kb.status()).revision, before.revision);
});

test("evaluate detects declared Blueprint relationships that are absent from page links", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({ path: "concepts/first.md", title: "First", body: "First.", sourcePaths: [] });
  await kb.writeConcept({ path: "concepts/second.md", title: "Second", body: "Second.", sourcePaths: [] });
  const revision = (await kb.status()).revision;

  const report = await kb.evaluate({
    blueprint: {
      version: 1,
      baseRevision: revision,
      evidencePaths: [],
      organization: { allowedConceptPrefixes: ["concepts/"], maxConceptPathDepth: 8, maxPages: 50, requiredTopics: [] },
      pages: [],
      relationships: [{ from: "concepts/first.md", to: "concepts/second.md", meaning: "related", evidencePaths: [] }],
      backlog: [],
    },
  });

  assert.equal(
    report.findings.some((finding) => finding.code === "missing_blueprint_relationship"),
    true,
  );
});

test("evaluate ignores non-rendered links when checking orphan and Blueprint relationships", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({
    path: "concepts/first.md",
    title: "First",
    body: "```md\n[Second](second.md)\n```\n\n<!-- [Second](second.md) -->",
    sourcePaths: [],
    frontmatter: { related: "[Second](second.md)" },
  });
  await kb.writeConcept({ path: "concepts/second.md", title: "Second", body: "Second.", sourcePaths: [] });
  const revision = (await kb.status()).revision;

  const report = await kb.evaluate({
    organization: { catalog: { title: "Knowledge" } },
    blueprint: {
      version: 1,
      baseRevision: revision,
      evidencePaths: [],
      organization: { allowedConceptPrefixes: ["concepts/"], maxConceptPathDepth: 8, maxPages: 50, requiredTopics: [] },
      pages: [],
      relationships: [{ from: "concepts/first.md", to: "concepts/second.md", meaning: "related", evidencePaths: [] }],
      backlog: [],
    },
  });

  assert.equal(
    report.findings.some((finding) => finding.code === "orphan_concept" && finding.path === "concepts/second.md"),
    true,
  );
  assert.equal(
    report.findings.some((finding) => finding.code === "missing_blueprint_relationship"),
    true,
  );
});

test("evaluate recognizes a rendered reference-style Blueprint relationship after an even backslash run", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({
    path: "concepts/first.md",
    title: "First",
    body: "\\\\\\\\[Second][relation]\n\n[relation]: second.md",
    sourcePaths: [],
  });
  await kb.writeConcept({ path: "concepts/second.md", title: "Second", body: "Second.", sourcePaths: [] });
  const revision = (await kb.status()).revision;

  const report = await kb.evaluate({
    blueprint: {
      version: 1,
      baseRevision: revision,
      evidencePaths: [],
      organization: { allowedConceptPrefixes: ["concepts/"], maxConceptPathDepth: 8, maxPages: 50, requiredTopics: [] },
      pages: [],
      relationships: [{ from: "concepts/first.md", to: "concepts/second.md", meaning: "related", evidencePaths: [] }],
      backlog: [],
    },
  });

  assert.equal(
    report.findings.some((finding) => finding.code === "missing_blueprint_relationship"),
    false,
  );
});

test("evaluate reports owned nested catalog drift without organization policy", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.writeConcept({ path: "concepts/overview.md", title: "Overview", body: "Supported.", sourcePaths: [] });
  await kb.writeIndex({ title: "Company Wiki" });

  const baseline = await kb.evaluate();
  assert.equal(
    baseline.findings.some((finding) => finding.code === "catalog_drift"),
    true,
  );

  const report = await kb.evaluate({ organization: { catalog: { title: "Company Wiki" } } });
  assert.equal(
    report.findings.some((finding) => finding.code === "catalog_drift"),
    false,
  );
  assert.equal(
    report.findings.some((finding) => finding.code === "unowned_catalog_conflict"),
    false,
  );
});

test("evaluate reports a configured catalog entry point that is not a concept", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });
  await kb.ingest({
    path: { kind: "text", title: "Evidence", contentType: "text/markdown", text: "# Evidence\n\nCurrent source." },
  });

  const report = await kb.evaluate({
    organization: { catalog: { title: "Knowledge", entryPointPath: "concepts/missing.md" } },
  });

  assert.equal(
    report.findings.some((finding) => finding.code === "invalid_catalog_entry_point"),
    true,
  );
});

test("evaluate treats source documents at Blueprint paths as missing pages", async () => {
  const root = await tempRoot();
  const store = new FilesystemBundleStore(root);
  const kb = await createKnowledgeBase({ store });
  const before = await kb.status();
  await store.commit({
    expectedRevision: before.revision,
    writes: [
      {
        path: "concepts/not-a-concept.md",
        content:
          "---\ntype: Source Document\ntitle: Not a concept\ntimestamp: 1970-01-01T00:00:00.000Z\ntags: []\n---\n\nWrong document type.\n",
      },
    ],
    deletes: [],
    audit: { operation: "fixture", lines: [] },
  });
  const revision = (await kb.status()).revision;
  const report = await kb.evaluate({
    blueprint: {
      version: 1,
      baseRevision: revision,
      evidencePaths: [],
      organization: { allowedConceptPrefixes: ["concepts/"], maxConceptPathDepth: 8, maxPages: 50, requiredTopics: [] },
      pages: [
        {
          path: "concepts/not-a-concept.md",
          title: "Not a concept",
          description: "A malformed replacement.",
          type: "Concept",
          tags: [],
          evidencePaths: [],
          reason: "The page must be a concept.",
        },
      ],
      relationships: [],
      backlog: [],
    },
  });

  assert.equal(
    report.findings.some((finding) => finding.code === "missing_blueprint_page"),
    true,
  );
});
