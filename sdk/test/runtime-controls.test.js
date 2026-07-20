import { LLMDeadlineExceededError, LLMRequestAbortedError } from "../dist/index.js";
import { assert, createKnowledgeBase, tempRoot, test } from "./helpers.js";

function pendingProvider(onRequest) {
  return {
    async generate(request) {
      onRequest(request);
      return await new Promise(() => {});
    },
  };
}

test("query forwards cancellation to the provider and rejects with a typed abort error", async () => {
  const root = await tempRoot();
  const controller = new AbortController();
  let received;
  const requested = new Promise((resolve) => {
    received = resolve;
  });
  const kb = await createKnowledgeBase({
    root,
    llm: pendingProvider((request) => received(request)),
  });
  await kb.writeConcept({ path: "concepts/cancel.md", title: "Cancel", body: "Cancel this request context." });

  const answer = kb.query("cancel this request", { runtime: { signal: controller.signal } });
  const request = await requested;
  assert.ok(request.runtime?.signal);
  controller.abort();

  await assert.rejects(answer, (error) => error instanceof LLMRequestAbortedError);
});

test("query rejects cancellation that occurs while the provider request starts", async () => {
  const root = await tempRoot();
  const controller = new AbortController();
  let calls = 0;
  const kb = await createKnowledgeBase({
    root,
    llm: {
      async generate() {
        calls += 1;
        controller.abort();
        return { text: "The provider ignored cancellation." };
      },
    },
  });
  await kb.writeConcept({ path: "concepts/race.md", title: "Race", body: "Cancellation race context." });

  await assert.rejects(
    kb.query("cancellation race context", { runtime: { signal: controller.signal } }),
    (error) => error instanceof LLMRequestAbortedError,
  );
  assert.equal(calls, 1);
});

test("query returns a grounded no-context answer without calling the provider", async () => {
  const root = await tempRoot();
  let calls = 0;
  const kb = await createKnowledgeBase({
    root,
    llm: {
      async generate() {
        calls += 1;
        return { text: "Ungrounded answer." };
      },
    },
  });

  const answer = await kb.query("What evidence exists?", { context: { maxDocuments: 0 } });

  assert.equal(calls, 0);
  assert.equal(answer.text, "");
  assert.deepEqual(answer.citations, []);
  assert.equal(answer.metadata.status, "no_context");
  assert.equal(answer.metadata.llmCalls, 0);
  assert.deepEqual(answer.metadata.context.retained, []);
});

test("query preserves nested citations and rejects fabricated nested citations", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({
    root,
    llm: {
      async generate() {
        return {
          text: "Valid [nested](concepts/geo/beijing.md) and invalid [fabricated](concepts/geo/missing.md).",
          citations: ["concepts/geo/beijing.md", "concepts/geo/missing.md"],
        };
      },
    },
  });
  await kb.writeConcept({ path: "concepts/geo/beijing.md", title: "Beijing", body: "Nested retrieval context." });

  const answer = await kb.query("nested retrieval context");

  assert.deepEqual(answer.citations, ["concepts/geo/beijing.md"]);
  assert.match(answer.text, /concepts\/geo\/beijing\.md/);
  assert.doesNotMatch(answer.text, /concepts\/geo\/missing\.md/);
});

test("synthesize deadline cancels the provider request without committing a partial mutation", async () => {
  const root = await tempRoot();
  let received;
  const requested = new Promise((resolve) => {
    received = resolve;
  });
  const kb = await createKnowledgeBase({
    root,
    llm: pendingProvider((request) => received(request)),
  });
  await kb.writeConcept({ path: "concepts/deadline.md", title: "Deadline", body: "Deadline context." });
  const before = await kb.status();
  const synthesis = kb.synthesize({
    query: "deadline",
    instructions: "Generate a concept.",
    runtime: { deadline: Date.now() + 2_000 },
  });
  const request = await requested;
  assert.ok(request.runtime?.signal);
  const rejection = assert.rejects(synthesis, (error) => error instanceof LLMDeadlineExceededError);
  const deadline = request.runtime?.deadline;
  assert.equal(typeof deadline, "number");
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now() + 5)));

  await rejection;
  assert.equal((await kb.status()).revision, before.revision);
  assert.deepEqual(
    (await kb.listConcepts()).map((concept) => concept.path),
    ["concepts/deadline.md"],
  );
});
