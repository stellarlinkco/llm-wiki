import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createKnowledgeBase, tempRoot, test, assert } from "./helpers.js";
import { runFakeCompanyConnector } from "./consumer-connector-fixture.mjs";

test("consumer-owned connector normalizes sources, retains private raw evidence outside the Bundle, and syncs through the SDK", async () => {
  const root = await tempRoot();
  const rawEvidenceRoot = await tempRoot();
  const connector = await runFakeCompanyConnector({ rawEvidenceRoot });
  const kb = await createKnowledgeBase({ root });

  const changes = await kb.syncSources({
    scope: "company-directory",
    sources: connector.sources,
    completeSnapshot: connector.status === "complete",
  });

  assert.equal(connector.status, "complete");
  assert.equal(connector.cursor, "42");
  assert.deepEqual(connector.warnings, ["one optional profile field was unavailable"]);
  assert.deepEqual(changes.failed, []);
  assert.deepEqual(changes.created, ["sources/overview.md", "sources/policy.md"]);
  const sources = await kb.listSources({ scope: "company-directory" });
  assert.equal(sources.length, 2);
  assert.match(await readFile(connector.rawEvidencePath, "utf8"), /never-enters-bundle/);
  const exported = await kb.export({ path: await tempRoot() });
  assert.equal(
    exported.created.some((path) => path.includes("company-cursor-42.json")),
    false,
  );
  assert.doesNotMatch(JSON.stringify(await kb.listConcepts()), /never-enters-bundle/);
  assert.doesNotMatch(await readFile(join(root, "log.md"), "utf8"), /never-enters-bundle/);
});
