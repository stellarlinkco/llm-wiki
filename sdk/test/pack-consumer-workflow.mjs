/**
 * Consumer workflow for packaged @llm-wiki/sdk E2E (VAL-PACK-001).
 * Run from an isolated npm project after `npm install <sdk-tarball>`.
 */
/* eslint-disable no-undef */
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKnowledgeBase, openKnowledgeBase, ConfigurationError } from "@llm-wiki/sdk";

const workspace = await mkdtemp(join(tmpdir(), "pack-consumer-workspace-"));
const bundleRoot = join(workspace, "kb");
const exportRoot = join(workspace, "export");
const sourcePath = join(workspace, "demo-source.md");

await mkdir(workspace, { recursive: true });
await writeFile(
  sourcePath,
  [
    "# Pack Consumer Demo",
    "",
    "This source verifies packaged SDK install: ingest, search, and validate.",
    "",
    "The important phrase is alpha launch checklist.",
    "",
  ].join("\n"),
  "utf8",
);

const provider = {
  async generate(request) {
    const content = request.messages.map((message) => message.content).join("\n");
    if (request.structuredOutput?.type === "json" && content.includes("Do not generate prose bodies")) {
      return {
        text: "",
        json: {
          pages: [
            {
              path: "concepts/company-policy.md",
              title: "Company Policy",
              description: "Policy requirements.",
              type: "Concept",
              tags: ["policy"],
              evidencePaths: ["sources/policy.md"],
              reason: "The policy source contains the review requirement.",
            },
          ],
          relationships: [],
          backlog: [],
        },
      };
    }
    if (request.structuredOutput?.type === "json") {
      return {
        text: "",
        json: {
          changes: [
            {
              action: "create",
              path: "concepts/company-policy.md",
              title: "Company Policy",
              body: "The company policy requires reviewed citations. Sources: [Policy](sources/policy.md).",
              evidencePaths: ["sources/policy.md"],
              reason: "The policy source contains the review requirement.",
            },
          ],
        },
      };
    }
    return {
      text: "Northstar policy requires reviewed citations from [Policy](sources/policy.md).",
      citations: ["sources/policy.md", "sources/product.md"],
    };
  },
};
const kb = await createKnowledgeBase({ root: bundleRoot, llm: provider });

const ingest = await kb.ingest({ path: sourcePath });
if (ingest.failed.length !== 0) {
  console.error("ingest failed", ingest.failed);
  process.exit(1);
}

const sync = await kb.syncSources({
  scope: "enterprise",
  completeSnapshot: true,
  sources: [
    {
      identity: "company:policy",
      resource: "connector://company/policy",
      observedAt: "2026-01-01T00:00:00.000Z",
      input: {
        kind: "text",
        title: "Policy",
        contentType: "text/markdown",
        text: "# Policy\n\nThe company policy requires reviewed citations.",
      },
    },
    {
      identity: "product:overview",
      resource: "connector://product/overview",
      observedAt: "2026-01-01T00:00:00.000Z",
      input: {
        kind: "text",
        title: "Product",
        contentType: "text/markdown",
        text: "# Product\n\nNorthstar products support enterprise knowledge retrieval.",
      },
    },
  ],
});
if (sync.failed.length !== 0) {
  console.error("sync failed", sync.failed);
  process.exit(1);
}

const writeConceptResult = await kb.writeConcept({
  path: "concepts/overview.md",
  title: "Overview",
  body: "Pack consumer concept for exported bundle verification.",
  sourcePaths: ["sources/overview.md"],
});
if (writeConceptResult.failed.length !== 0) {
  console.error("writeConcept failed", writeConceptResult.failed);
  process.exit(1);
}

const indexChangeSet = await kb.writeIndex({
  title: "Pack Consumer Knowledge Base",
  description: "Progressive disclosure indexes for packaged SDK verification.",
});
if (indexChangeSet.failed.length !== 0) {
  console.error("writeIndex failed", indexChangeSet.failed);
  process.exit(1);
}

const blueprint = await kb.maintainer().discover({
  evidencePaths: ["sources/policy.md"],
  organization: { catalog: { title: "Pack Consumer Wiki", entryPointPath: "concepts/company-policy.md" } },
});
const maintenancePlan = await kb.maintainer().plan({
  mode: "init",
  query: "company policy",
  instructions: "Propose evidence-backed policy concepts only.",
  evidencePaths: ["sources/policy.md"],
  policy: { maxChanges: 1 },
  blueprint,
});
const maintenance = await kb.maintainer().apply(maintenancePlan);
if (maintenance.status !== "applied") {
  console.error("maintenance failed", maintenance);
  process.exit(1);
}

const searchResults = await kb.search("alpha launch checklist", { limit: 3 });
if (searchResults.length === 0) {
  console.error("search returned no hits");
  process.exit(1);
}
const answer = await kb.query("What does company policy require?", {
  filters: { type: "Source Document", sourceScope: "enterprise" },
  context: { maxDocuments: 2, maxCharacters: 600 },
  runtime: { maxOutputTokens: 64, correlationId: "pack-consumer-query" },
});
if (!answer.citations.includes("sources/policy.md") || answer.citations.includes("sources/product.md")) {
  console.error("filtered query citations failed", answer);
  process.exit(1);
}
const productSource = (await kb.listSources({ scope: "enterprise" })).find(
  (source) => source.frontmatter.title === "Product",
);
if (productSource === undefined) {
  console.error("product source missing");
  process.exit(1);
}
const removal = await kb.removeSource({ path: productSource.path });
if (!removal.deleted.includes(productSource.path) || !removal.stale.includes("concepts/overview.md")) {
  console.error("source removal stale repair failed", removal);
  process.exit(1);
}
const staleResolution = await kb.maintainer().apply({
  version: 1,
  baseRevision: (await kb.status()).revision,
  mode: "update",
  query: "resolve the stale overview",
  policy: { maxChanges: 1, protectedPaths: [] },
  evidencePaths: ["sources/policy.md"],
  changes: [
    {
      action: "resolveStale",
      path: "concepts/overview.md",
      title: "Overview",
      body: "Pack consumer concept for exported bundle verification. [Policy](sources/policy.md)",
      sourcePaths: ["sources/policy.md"],
      evidencePaths: ["sources/policy.md"],
      reason: "The policy source provides replacement evidence.",
    },
  ],
});
const resolvedOverview = (await kb.listConcepts()).find((concept) => concept.path === "concepts/overview.md");
if (
  staleResolution.status !== "applied" ||
  resolvedOverview?.frontmatter.stale !== "false" ||
  resolvedOverview.frontmatter.stale_at !== undefined ||
  resolvedOverview.frontmatter.stale_reason !== undefined ||
  resolvedOverview.frontmatter.stale_source_paths !== undefined
) {
  console.error("stale resolution failed", { staleResolution, resolvedOverview });
  process.exit(1);
}

const evaluation = await kb.evaluate({ organization: blueprint.organization, blueprint });
if (evaluation.findings.some((finding) => finding.severity === "error")) {
  console.error("evaluation failed", evaluation);
  process.exit(1);
}

const validation = await kb.validate();
if (!validation.valid || validation.errors.length !== 0) {
  console.error("validation failed", validation);
  process.exit(1);
}

const reopened = await openKnowledgeBase({ root: bundleRoot });
const status = await reopened.status();
if (status.sourceDocuments < 1 || status.concepts < 1) {
  console.error("unexpected status", status);
  process.exit(1);
}

const concepts = await kb.listConcepts({ type: "Concept" });
if (concepts.length === 0) {
  console.error("listConcepts returned no concepts");
  process.exit(1);
}

const exportResult = await kb.export({ path: exportRoot });
if (exportResult.failed.length !== 0) {
  console.error("export failed", exportResult.failed);
  process.exit(1);
}

let queryRejected = false;
const noProvider = await createKnowledgeBase({ root: join(workspace, "no-provider") });
try {
  await noProvider.query("anything");
} catch (error) {
  if (error instanceof ConfigurationError && /LLM provider/.test(error.message)) {
    queryRejected = true;
  } else {
    console.error("query threw unexpected error", error);
    process.exit(1);
  }
}
if (!queryRejected) {
  console.error("query without LLM did not throw ConfigurationError");
  process.exit(1);
}

console.log(
  JSON.stringify({
    ok: true,
    bundleRoot,
    exportRoot,
    ingestCreated: ingest.created.length,
    syncCreated: sync.created.length,
    maintenanceStatus: maintenance.status,
    maintenanceCreated: maintenance.changes.created.length,
    blueprintPages: blueprint.pages.length,
    evaluationFindings: evaluation.findings.length,
    queryCitations: answer.citations,
    removalDeleted: removal.deleted,
    stale: removal.stale,
    staleResolutionStatus: staleResolution.status,
    indexCreated: indexChangeSet.created.length,
    indexUpdated: indexChangeSet.updated.length,
    searchHits: searchResults.length,
    validationValid: validation.valid,
    status,
    conceptCount: concepts.length,
    exportCreated: exportResult.created.length,
    queryRejected,
  }),
);
