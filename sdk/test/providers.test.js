import { LLMDeadlineExceededError } from "../dist/index.js";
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
  tempRoot,
  withUrlRequester,
  pdfFixture,
  docxFixture,
  pptxFixture,
  AnthropicProvider,
  createKnowledgeBase,
  ConfigurationError,
  DefaultSourceParser,
  OpenAIProvider,
  ParserError,
  setUrlHostResolverForTesting,
  setUrlRequesterForTesting,
} from "./helpers.js";

test("query does not fabricate citations when provider returns none", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nClean Architecture separates domain logic from infrastructure.\n", "utf8");
  const provider = {
    async generate() {
      return { text: "I cannot cite this answer." };
    },
  };

  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({ path: source });
  const answer = await kb.query("What does Clean Architecture separate?");

  assert.deepEqual(answer.citations, []);
});

test("query uses configured provider, returns citations, and omits API key from bundle", async () => {
  const root = await tempRoot();
  const secret = "sk-test-secret";
  const provider = {
    apiKey: secret,
    async generate(request) {
      assert.ok(request.messages.at(-1).content.includes("Clean Architecture"));
      return {
        text: "Clean Architecture separates domain logic from infrastructure.",
        citations: ["sources/architecture.md"],
        usage: { inputTokens: 12, outputTokens: 8 },
      };
    },
  };

  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nClean Architecture separates domain logic from infrastructure.\n", "utf8");

  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({ path: source });
  const answer = await kb.query("What does Clean Architecture separate?");

  assert.match(answer.text, /domain logic/);
  assert.deepEqual(answer.citations, ["sources/architecture.md"]);
  assert.equal(answer.retrieved[0].path, "sources/architecture.md");

  const sourceDoc = await readFile(join(root, "sources", "architecture.md"), "utf8");
  const log = await readFile(join(root, "log.md"), "utf8");
  assert.equal(sourceDoc.includes(secret), false);
  assert.equal(log.includes(secret), false);
});

test("query filters provider-supplied citations to bundle-local paths", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nClean Architecture separates domain logic from infrastructure.\n", "utf8");
  const provider = {
    async generate() {
      return {
        text: "answer",
        citations: ["../../secrets.md", "sources/architecture.md", "https://example.com/doc.md"],
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({ path: source });
  const answer = await kb.query("What does Clean Architecture separate?");

  assert.deepEqual(answer.citations, ["sources/architecture.md"]);
});

test("query filters provider citations to retrieved bundle documents", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nClean Architecture separates domain logic from infrastructure.\n", "utf8");
  const provider = {
    async generate() {
      return { text: "answer", citations: ["sources/missing.md", "sources/architecture.md"] };
    },
  };

  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({ path: source });
  const answer = await kb.query("What does Clean Architecture separate?");

  assert.deepEqual(answer.citations, ["sources/architecture.md"]);
});

test("query filters custom SearchAdapter provider citations to retrieved bundle documents", async () => {
  const root = await tempRoot();
  const provider = {
    async generate(request) {
      assert.ok(request.messages.at(-1).content.includes("Retrieved custom adapter concept"));
      assert.equal(request.messages.at(-1).content.includes("Non retrieved concept"), false);
      return {
        text: "answer",
        citations: ["concepts/retrieved.md", "concepts/not-retrieved.md", "https://example.com/not-bundle.md"],
      };
    },
  };
  const searchCalls = [];
  let revision;
  const search = {
    async publish(publication) {
      revision = publication.revision;
    },
    async activeRevision() {
      return revision;
    },
    async search(query, options) {
      searchCalls.push({ query, options });
      return [
        {
          path: "concepts/retrieved.md",
          title: "Retrieved",
          type: "Custom Result",
          score: 0.9,
          snippet: "Retrieved custom adapter concept",
          tags: ["custom"],
        },
      ];
    },
  };

  const kb = await createKnowledgeBase({ root, llm: provider, search });
  await kb.writeConcept({
    path: "concepts/retrieved.md",
    title: "Retrieved",
    body: "Retrieved custom adapter concept.",
  });
  await kb.writeConcept({
    path: "concepts/not-retrieved.md",
    title: "Not Retrieved",
    body: "Non retrieved concept.",
  });

  const answer = await kb.query("custom retrieval", { limit: 1 });

  assert.deepEqual(searchCalls, [{ query: "custom retrieval", options: { limit: 1 } }]);
  assert.deepEqual(answer.citations, ["concepts/retrieved.md"]);
  assert.deepEqual(
    answer.retrieved.map((result) => result.path),
    ["concepts/retrieved.md"],
  );
});

test("query strips non-retrieved bundle citations and external links from answer text", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nClean Architecture separates domain logic from infrastructure.\n", "utf8");
  const provider = {
    async generate() {
      return {
        text: [
          "See [missing](concepts/not-retrieved.md) and [ok](sources/architecture.md).",
          "Relative [missing](../concepts/not-retrieved.md) and [ok](../sources/architecture.md).",
          "External [fake](https://fake.example/doc) and autolink <https://fake.example/autolink>.",
          "Bare external https://fake.example/bare URL.",
          "Status:OK after retry and Error:TypeError from parser.",
          "Bare concepts/not-retrieved.md and ./concepts/not-retrieved.md mention.",
          'HTML <a href="concepts/not-retrieved.md">missing</a> and <a href="sources/architecture.md">ok</a>.',
          'External <a href="https://fake.example/html">fake</a>.',
        ].join(" "),
        citations: [],
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({ path: source });
  const answer = await kb.query("What does Clean Architecture separate?");

  assert.deepEqual(answer.citations, []);
  assert.match(answer.text, /\[ok\]\(sources\/architecture\.md\)/);
  assert.match(answer.text, /\[ok\]\(\.\.\/sources\/architecture\.md\)/);
  assert.doesNotMatch(answer.text, /concepts\/not-retrieved\.md/);
  assert.doesNotMatch(answer.text, /\.\/concepts\/not-retrieved\.md/);
  assert.doesNotMatch(answer.text, /https:\/\/fake\.example/);
  assert.match(answer.text, /<a href="sources\/architecture\.md">ok<\/a>/);
  assert.doesNotMatch(answer.text, /<a[^>]+concepts\/not-retrieved\.md/);
  assert.match(answer.text, /\bmissing\b/);
  assert.match(answer.text, /\bfake\b/);
  assert.match(answer.text, /Status:OK/);
  assert.match(answer.text, /Error:TypeError/);
});

test("query strips unquoted HTML hrefs except retrieved bundle links from answer text", async () => {
  const root = await tempRoot();
  const sourceRoot = await tempRoot();
  const source = join(sourceRoot, "architecture.md");
  await writeFile(source, "# Architecture\n\nClean Architecture separates domain logic from infrastructure.\n", "utf8");
  const provider = {
    async generate() {
      return {
        text: [
          "External <a href=https://fake.example/unquoted>external</a>.",
          "Missing <a href=concepts/not-retrieved.md>missing</a>.",
          "Retrieved <a href=sources/architecture.md>architecture</a>.",
        ].join(" "),
        citations: [],
      };
    },
  };

  const kb = await createKnowledgeBase({ root, llm: provider });
  await kb.ingest({ path: source });
  const answer = await kb.query("What does Clean Architecture separate?");

  assert.deepEqual(answer.citations, []);
  assert.doesNotMatch(answer.text, /https:\/\/fake\.example/);
  assert.doesNotMatch(answer.text, /concepts\/not-retrieved\.md/);
  assert.doesNotMatch(answer.text, /<a\s+href=>/i);
  assert.doesNotMatch(answer.text, /<a\s+href>\s*<\/a>/i);
  assert.match(answer.text, /\bexternal\b/);
  assert.match(answer.text, /\bmissing\b/);
  assert.match(answer.text, /<a href=sources\/architecture\.md>architecture<\/a>/);
});

test("query fails clearly without an LLM provider", async () => {
  const root = await tempRoot();
  const kb = await createKnowledgeBase({ root });

  await assert.rejects(
    () => kb.query("anything"),
    (error) => error instanceof ConfigurationError && /LLM provider/.test(error.message),
  );
});

test("provider constructors reject missing and blank API keys", () => {
  for (const Provider of [OpenAIProvider, AnthropicProvider]) {
    assert.throws(
      () => new Provider({}),
      (error) => error instanceof ConfigurationError && /non-empty apiKey/.test(error.message),
    );
    assert.throws(
      () => new Provider({ apiKey: " \t\n" }),
      (error) => error instanceof ConfigurationError && /non-empty apiKey/.test(error.message),
    );
  }
});

test("OpenAIProvider uses the official client without exposing the API key in responses", async () => {
  const requests = [];
  const client = {
    chat: {
      completions: {
        create: async (request) => {
          requests.push(request);
          return {
            choices: [{ message: { content: "answer" } }],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          };
        },
      },
    },
  };

  const provider = new OpenAIProvider({ apiKey: "sk-provider-secret", model: "gpt-test", client });
  const response = await provider.generate({ messages: [{ role: "user", content: "Question" }] });

  assert.equal(response.text, "answer");
  assert.deepEqual(response.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5 });
  assert.equal(requests[0].model, "gpt-test");
  assert.deepEqual(requests[0].messages, [{ role: "user", content: "Question" }]);
  assert.equal(JSON.stringify(response).includes("sk-provider-secret"), false);
});

test("official providers reject expired deadlines and invalid output budgets before client calls", async () => {
  for (const Provider of [OpenAIProvider, AnthropicProvider]) {
    let calls = 0;
    const client =
      Provider === OpenAIProvider
        ? {
            chat: {
              completions: { create: async () => ((calls += 1), { choices: [{ message: { content: "answer" } }] }) },
            },
          }
        : {
            messages: {
              create: async () => (
                (calls += 1),
                { content: [{ type: "text", text: "answer" }], usage: { input_tokens: 1, output_tokens: 1 } }
              ),
            },
          };
    const provider = new Provider({ apiKey: "test-key", client });

    await assert.rejects(
      () =>
        provider.generate({ messages: [{ role: "user", content: "Question" }], runtime: { deadline: Date.now() - 1 } }),
      (error) => error instanceof LLMDeadlineExceededError,
    );
    await assert.rejects(
      () => provider.generate({ messages: [{ role: "user", content: "Question" }], runtime: { maxOutputTokens: 0 } }),
      (error) => error instanceof RangeError,
    );
    assert.equal(calls, 0);
  }
});

test("official providers abort a direct request when its deadline elapses", async () => {
  const client = {
    chat: {
      completions: {
        create: async () =>
          await new Promise((resolve) =>
            setTimeout(() => resolve({ choices: [{ message: { content: "answer" } }] }), 30),
          ),
      },
    },
  };
  const provider = new OpenAIProvider({ apiKey: "test-key", client });

  await assert.rejects(
    () =>
      provider.generate({ messages: [{ role: "user", content: "Question" }], runtime: { deadline: Date.now() + 5 } }),
    (error) => error instanceof LLMDeadlineExceededError,
  );
});

test("official providers forward output budgets and abort signals", async () => {
  const signal = new AbortController().signal;
  const openAiRequests = [];
  const openAi = new OpenAIProvider({
    apiKey: "sk-provider-secret",
    client: {
      chat: {
        completions: {
          create: async (...args) => {
            openAiRequests.push(args);
            return { choices: [{ message: { content: "answer" } }] };
          },
        },
      },
    },
  });
  const anthropicRequests = [];
  const anthropic = new AnthropicProvider({
    apiKey: "sk-anthropic-secret",
    client: {
      messages: {
        create: async (...args) => {
          anthropicRequests.push(args);
          return { content: [{ type: "text", text: "answer" }], usage: { input_tokens: 1, output_tokens: 1 } };
        },
      },
    },
  });

  await openAi.generate({
    messages: [{ role: "user", content: "Question" }],
    runtime: { signal, maxOutputTokens: 42 },
  });
  await anthropic.generate({
    messages: [{ role: "user", content: "Question" }],
    runtime: { signal, maxOutputTokens: 42 },
  });

  assert.equal(openAiRequests[0][0].max_completion_tokens, 42);
  assert.ok(openAiRequests[0][1].signal instanceof AbortSignal);
  assert.notEqual(openAiRequests[0][1].signal, signal);
  assert.equal(anthropicRequests[0][0].max_tokens, 42);
  assert.ok(anthropicRequests[0][1].signal instanceof AbortSignal);
  assert.notEqual(anthropicRequests[0][1].signal, signal);
});

test("OpenAIProvider requests JSON mode and parses structured output", async () => {
  const requests = [];
  const client = {
    chat: {
      completions: {
        create: async (request) => {
          requests.push(request);
          return { choices: [{ message: { content: '{"concept":"Architecture"}' } }] };
        },
      },
    },
  };

  const provider = new OpenAIProvider({ apiKey: "sk-provider-secret", model: "gpt-test", client });
  const response = await provider.generate({
    messages: [{ role: "user", content: "Return a concept name." }],
    structuredOutput: { type: "json" },
  });

  assert.deepEqual(requests[0].response_format, { type: "json_object" });
  assert.match(requests[0].messages[0].content, /Return only valid JSON/);
  assert.deepEqual(response.json, { concept: "Architecture" });
});

test("AnthropicProvider parses structured JSON output through fallback validation", async () => {
  const requests = [];
  const client = {
    messages: {
      create: async (request) => {
        requests.push(request);
        return {
          content: [{ type: "text", text: '{"concept":"Architecture"}' }],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    },
  };

  const provider = new AnthropicProvider({ apiKey: "sk-anthropic-secret", model: "claude-test", client });
  const response = await provider.generate({
    messages: [{ role: "user", content: "Return a concept name." }],
    structuredOutput: { type: "json" },
  });

  assert.match(requests[0].system, /Return only valid JSON/);
  assert.deepEqual(response.json, { concept: "Architecture" });
});

test("OpenAIProvider extracts and filters bundle-path citations from model text", async () => {
  const client = {
    chat: {
      completions: {
        create: async () => ({
          choices: [
            {
              message: { content: "See sources/architecture.md and concepts/design.md, not sources/../../secrets.md." },
            },
          ],
        }),
      },
    },
  };

  const provider = new OpenAIProvider({ apiKey: "sk-provider-secret", model: "gpt-test", client });
  const response = await provider.generate({ messages: [{ role: "user", content: "Question" }] });

  assert.deepEqual(response.citations, ["sources/architecture.md", "concepts/design.md"]);
});

test("AnthropicProvider uses the official client and extracts bundle citations", async () => {
  const requests = [];
  const client = {
    messages: {
      create: async (request) => {
        requests.push(request);
        return {
          content: [{ type: "text", text: "Answer cites sources/architecture.md." }],
          usage: { input_tokens: 7, output_tokens: 4 },
        };
      },
    },
  };

  const provider = new AnthropicProvider({
    apiKey: "sk-anthropic-secret",
    model: "claude-test",
    maxTokens: 64,
    client,
  });
  const response = await provider.generate({
    messages: [
      { role: "system", content: "Use citations." },
      { role: "user", content: "Question" },
    ],
  });

  assert.equal(requests[0].model, "claude-test");
  assert.equal(requests[0].max_tokens, 64);
  assert.equal(requests[0].system, "Use citations.");
  assert.deepEqual(requests[0].messages, [{ role: "user", content: "Question" }]);
  assert.deepEqual(response.citations, ["sources/architecture.md"]);
  assert.deepEqual(response.usage, { inputTokens: 7, outputTokens: 4 });
  assert.equal(JSON.stringify(response).includes("sk-anthropic-secret"), false);
});
