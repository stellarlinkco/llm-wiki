# LLM Wiki

> OKF (Open Knowledge Format) is an open specification formalized by Google Cloud — [read the announcement](https://cloud.google.com/blog/products/data-analytics/how-the-open-knowledge-format-can-improve-data-sharing) (local: `docs/okf-google-cloud-blog.md`).

Build persistent, compounding personal knowledge bases with LLMs. Inspired by [Andrej Karpathy's LLM Wiki pattern](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f).

**Not RAG — a living book that grows itself.** Knowledge is compiled once, kept current, and compounds over time.

[中文文档](./README.zh-CN.md)

## Architecture

```
Source files ──▶ KnowledgeBase SDK ──▶ OKF bundle (.md + frontmatter + search index)
                  parse / ingest       LLM synthesize / query / validate / export
```

The `@llm-wiki/sdk` TypeScript SDK manages the full knowledge-base lifecycle:

- **Ingest** — source parsing (URLs, files, buffers → Markdown with YAML frontmatter)
- **Search** — MiniSearch-based full-text search over bundle content
- **Synthesize** — LLM-driven concept generation from retrieved bundle context
- **Maintain** — reviewable, revision-bound LLM maintenance plans with guarded apply
- **Query** — LLM-powered Q&A with filters, bounded context, runtime controls, and citation-filtered bundle context
- **Validate** — OKF schema, frontmatter, and link integrity checks
- **Export** — safe bundle copy to external destinations

Three-layer wiki structure:

```
my-wiki/
├── sources/       # Ingested source documents (SDK writes, LLM reads)
├── concepts/      # LLM-synthesized concept pages
├── references/    # External reference links
├── index.md       # Bundle entry-point catalog
├── log.md         # Changelog of bundle operations
└── .llm-wiki/     # Search index + metadata
```

## Quick Start

The package is not published to an npm registry yet. Install from the workspace for development, or build a tarball for an isolated consumer:

```bash
cd sdk
npm run build
npm pack
# In the consuming project:
npm install /absolute/path/to/llm-wiki-sdk-0.1.0.tgz
```

```ts
import { createKnowledgeBase, OpenAIProvider } from "@llm-wiki/sdk";

const kb = await createKnowledgeBase({
  root: "./my-wiki",
  llm: new OpenAIProvider({
    apiKey: process.env.OPENAI_API_KEY!,
    model: "gpt-4o-mini",
  }),
});

// Crawl a sitemap and ingest matching pages
await kb.crawl({ sitemapUrl: "https://example.com/sitemap.xml", limit: 80 });

// Ingest individual sources
await kb.ingest({ path: { kind: "url", url: "https://example.com/index.md" } });
await kb.ingest({ path: "./local-doc.pdf" });

// Synthesize concepts from bundle context using LLM
await kb.synthesize({
  query: "company products and interfaces",
  instructions: "Generate one grounded concept under concepts/company-overview.md.",
  limit: 8,
});

// Regenerate the entry-point index
await kb.writeIndex({
  title: "Company Knowledge Base",
  description: "Generated from public source documents and SDK-synthesized concepts.",
});

// Review then atomically apply evidence-backed maintenance
const plan = await kb.maintainer().plan({
  mode: "update",
  query: "company policies",
  instructions: "Propose evidence-backed changes only.",
  policy: { maxChanges: 5 },
});
await kb.maintainer().apply(plan);

// Ask with deterministic filters and a bounded context
const answer = await kb.query("What does the policy require?", {
  filters: { type: "Source Document", sourceScope: "company" },
  context: { maxDocuments: 5, maxCharacters: 12_000 },
  runtime: { maxOutputTokens: 500, correlationId: "policy-query" },
});

// Validate bundle integrity
const report = await kb.validate();
console.log(report.valid ? "OK" : report.errors);

// Export the bundle
await kb.export({ path: "./backup" });
```

`crawl()` fetches a sitemap, skips off-origin URLs, and ingests same-origin pages through the same `ingest()` path used by direct sources. `synthesize()` retrieves bundle context with SDK search, calls the configured LLM provider with JSON structured output, writes `concepts/*.md` through `writeConcept()`, marks generated concept frontmatter with `generated_by: llm-wiki-sdk`, reindexes the bundle, and records a `synthesize` audit entry. `writeIndex()` regenerates `index.md` as the bundle entry point listing source documents and generated concepts. `status()` reports source documents separately from generated concept documents.

## Supported Formats

- **Documents**: PDF, DOCX, PPTX
- **Web**: HTML (via jsdom + Readability)
- **Text**: TXT, CSV, JSON, XML, Markdown
- **Buffers**: in-memory content with explicit metadata

## Search Features

- **MiniSearch** full-text search with typo tolerance and prefix matching
- **Relevance scoring** with title boost
- **Filters and bounded context** — type, tags, source scope, metadata, and deterministic retained/truncated context metadata
- **Citation integrity** — `query()` restricts citations to the final retained bundle paths
- **Runtime controls** — cancellation, deadline, output-token budget, and transient correlation metadata flow to providers
- **Deterministic independence** — search, validate, status, export work without an LLM provider

## Architecture Design

Follows **ports-and-adapters** (hexagonal) layering:

```
sdk/src/
├── domain/              # Inner ring: ports, errors, pure OKF rules
│   ├── types.ts         # Public contracts: KnowledgeBaseDependencies, ChangeSet, ...
│   ├── errors.ts        # Domain errors: ConfigurationError, ParserError
│   └── markdown.ts      # Pure OKF/frontmatter/Markdown rules
├── application/         # Middle ring: use-case orchestration
│   ├── knowledge-base.ts  # KnowledgeBase facade
│   ├── wiki-maintainer.ts # Serializable maintenance plan/apply service
│   ├── retrieval.ts       # Bounded, multi-intent retrieval orchestration
│   └── llm-runtime.ts     # Cancellation/deadline/budget request controls
└── infrastructure/      # Outer ring: concrete adapters
    ├── filesystem.ts       # atomicWrite, path utilities
    ├── filesystem-store.ts # Bundle store (OKF file layout)
    ├── node-composition.ts # Default Node adapter composition
    ├── local-search.ts     # MiniSearch adapter
    ├── source-parser.ts    # Composite source parser
    ├── parsers/            # Format-specific parsers (PDF, DOCX, PPTX, HTML, ...)
    └── providers/          # LLM provider adapters (OpenAI, Anthropic)
```

Dependency direction: `Infrastructure → Application → Domain` (inner ring has zero external imports).

## Testing

```bash
just setup
just check
just test-coverage
just test-guardrails
```

Test files by surface:

- `test/knowledge-base.test.js` — core KnowledgeBase workflows
- `test/source-parsers.test.js` — markdown/text/JSON/HTML/URL parsing
- `test/document-parsers.test.js` — PDF/DOCX/PPTX parser coverage
- `test/providers.test.js` — LLM provider contracts and citation filtering
- `test/validation.test.js` — OKF/frontmatter/link validation
- `test/helpers.js` — shared fixtures and test helpers

### Packaged SDK E2E

`test/pack-consumer.test.js` builds and packs `sdk`, installs the generated tarball into an isolated Node app, then verifies `create → sync → maintenance plan/apply → filtered query/citation check → source removal/stale repair → validate → export`. Registry publication is deliberately separate from this tarball acceptance test.

Live OpenAI/Anthropic API calls are not part of the default local test suite. Treat them as separate provider-boundary E2E checks requiring safe sandbox credentials.

### Demo

```bash
cd sdk
npm run demo:create-kb
```

The demo builds the SDK, creates an isolated knowledge-base directory under `/tmp`, ingests a markdown source, runs search, validates the OKF bundle, and prints a JSON summary with the generated root path.

## Release status

`@llm-wiki/sdk` is currently an **unpublished workspace package**. The supported installation paths are a workspace dependency or a tarball built with `npm pack`. A registry release, npm scope ownership, version selection, git tag, and release notes remain an explicit human-authorized operation; this repository does not yet configure changesets as its release mechanism.

`SKILL.md` is an optional agent integration guide, not an SDK CLI. The package does not ship `/llm-wiki` commands.

## Inspiration

> "The tedious part of maintaining a knowledge base is not the reading or the thinking — it's the bookkeeping. Updating cross-references, keeping summaries current, noting when new data contradicts old claims. Humans abandon wikis because the maintenance burden grows faster than the value. LLMs don't get bored, don't forget to update a cross-reference, and can touch 15 files in one pass."
>
> — Andrej Karpathy

## License

MIT
