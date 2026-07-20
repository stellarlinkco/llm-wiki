import { assert, createKnowledgeBase, tempRoot, test } from "./helpers.js";

function result(path, score) {
  return { path, title: path, type: "Concept", score, snippet: path, tags: [] };
}

test("opt-in query decomposition deduplicates reranked results and restricts citations to final retained paths", async () => {
  const root = await tempRoot();
  let revision;
  const calls = [];
  const search = {
    capabilities: { filters: [] },
    async publish(publication) {
      revision = publication.revision;
    },
    async activeRevision() {
      return revision;
    },
    async search(query) {
      calls.push(query);
      return query.includes("alpha")
        ? [result("concepts/shared.md", 1), result("concepts/alpha.md", 0.8)]
        : [result("concepts/shared.md", 0.7), result("concepts/beta.md", 0.9)];
    },
  };
  const kb = await createKnowledgeBase({
    root,
    search,
    llm: {
      async generate() {
        return {
          text: "[Shared](concepts/shared.md) [Beta](concepts/beta.md) [Alpha](concepts/alpha.md)",
          citations: ["concepts/shared.md", "concepts/beta.md", "concepts/alpha.md"],
        };
      },
    },
  });
  await kb.writeConcept({ path: "concepts/shared.md", title: "Shared", body: "Shared context." });
  await kb.writeConcept({ path: "concepts/alpha.md", title: "Alpha", body: "Alpha context." });
  await kb.writeConcept({ path: "concepts/beta.md", title: "Beta", body: "Beta context." });

  const answer = await kb.query("alpha and beta", {
    limit: 2,
    retrieval: { decomposition: { maxIntents: 2 }, rerank: true, candidatesPerIntent: 3 },
  });

  assert.deepEqual(calls, ["alpha", "beta"]);
  assert.deepEqual(
    answer.retrieved.map((entry) => entry.path),
    ["concepts/shared.md", "concepts/beta.md"],
  );
  assert.deepEqual(answer.citations, ["concepts/shared.md", "concepts/beta.md"]);
  assert.equal(answer.metadata.candidateCount, 3);
  assert.equal(answer.metadata.reranked, true);
  assert.deepEqual(answer.metadata.intents, ["alpha", "beta"]);
});

test("default query keeps a single retrieval call and does not enable reranking", async () => {
  const root = await tempRoot();
  let revision;
  const calls = [];
  const search = {
    async publish(publication) {
      revision = publication.revision;
    },
    async activeRevision() {
      return revision;
    },
    async search(query) {
      calls.push(query);
      return [result("concepts/default.md", 1)];
    },
  };
  const kb = await createKnowledgeBase({
    root,
    search,
    llm: {
      async generate() {
        return { text: "[Default](concepts/default.md)", citations: ["concepts/default.md"] };
      },
    },
  });
  await kb.writeConcept({ path: "concepts/default.md", title: "Default", body: "Default context." });

  const answer = await kb.query("one request");

  assert.deepEqual(calls, ["one request"]);
  assert.equal(answer.metadata.reranked, false);
  assert.deepEqual(answer.metadata.intents, ["one request"]);
});
