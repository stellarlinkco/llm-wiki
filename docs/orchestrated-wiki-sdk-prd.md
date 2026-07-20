# PRD + Execution Spec: Orchestrated Wiki SDK

**Version:** 1.1
**Date:** 2026-07-19
**Status:** Approved public contract — implementation in progress
**Owner:** Repository maintainers

> This is the next active forward plan after `docs/living-knowledge-sdk-upgrade-prd.md`, whose Issues 1-16 are locally implemented. The registry publication issue remains separate and human-authorized. This plan turns the existing safe concept-maintenance primitives into a reviewable workflow for initializing and continuously curating useful multi-page Wikis. It borrows OpenWiki product lessons - inventory, coverage, navigation, and surgical updates - without importing OpenWiki's CLI, agent runtime, credentials, Git integration, connector implementations, or scheduling.

## Converged Context

**Goal:** Enable embedding applications to turn normalized source material into a reviewable, multi-page, navigable Wiki and to keep derived knowledge visibly trustworthy as its sources change.

**Non-goals:** Merge OpenWiki wholesale; add DeepAgents, LangChain, React/Ink, shell access, Git subprocesses, OAuth, credential management, telemetry, schedulers, source-specific connector runtimes, graph/vector databases, a hosted service, or automatic external publishing.

**Users / actors:**

- Application developers embedding `@llm-wiki/sdk`.
- Knowledge maintainers who review Blueprints and maintenance plans.
- Ingestion workers that synchronize caller-owned source scopes.
- Consumption agents querying governed bundles.
- Provider adapters that can propose structured, evidence-bound data but never mutate a Bundle.

**Constraints:** OKF Bundle Markdown remains canonical; unknown OKF types/frontmatter remain open; mutations return `ChangeSet`; deterministic methods work without an LLM; all LLM output is advisory structured data; existing revision/index/citation/guarded-write contracts remain binding; Node >=20.19, ESM, strict TypeScript; the Domain/Application/Infrastructure import direction remains binding; no new dependency without necessity and license review.

**Known context:** The completed living-knowledge phase provides Filesystem/SQLite/Postgres stores, revision-aware search publication, normalized source synchronization, deletion-staleness propagation, `WikiMaintainer.plan/apply`, deterministic directory indexes, citation-safe query, and packed-consumer E2E. The real generated artifact was structurally valid but only a thin one-page summary. Current `init` only restricts maintenance actions to create/skip; it does not require inventory, coverage, relationships, navigation, or a backlog. Current source removal marks dependent concepts stale, but a material source-body update does not mark dependent concepts for review.

**Assumptions:**

- A managed source body/content-hash change is material evidence change; `observed_at`-only change is not.
- Source removal and source modification are different states. Removal remains `stale`; modification becomes `review_required` and must not silently claim a concept is current.
- The embedding application owns domain vocabulary, source cursors/revisions, authorization, model choice, and quality release gates.
- First delivery is deterministic quality evaluation. LLM semantic scoring follows only after a versioned human-reviewed evaluation corpus exists.

**Blocking questions:** No product blocker. Exact public TypeScript signatures, clean-cutover policy, and catalog-ownership migration require human approval before their implementation slice begins.

---

# Product Requirements

## Problem Statement

The SDK can safely generate and maintain concept files, but it does not yet provide a complete Wiki-building workflow. `synthesize()` is query-directed and prompt-defined by the caller. `WikiMaintainer` accepts `init`, but it does not require a source inventory, canonical page map, coverage accounting, semantic relationship plan, or navigation target. A result can therefore be structurally valid and evidence-linked while still being a sparse, low-value summary.

The larger trust issue is lifecycle correctness. A removed source marks dependents stale; an updated authoritative source leaves dependent concepts apparently current. A changed policy, product, process, or architecture source can therefore expose stale derived knowledge to callers without an explicit review signal.

OpenWiki demonstrates the desired user experience through initial discovery, page organization, an explicit backlog, deterministic indexes, and surgical update discipline. Most of those guarantees are instructions in a long agent prompt rather than verified SDK invariants. The SDK must own the deterministic contracts that an agent prompt cannot reliably enforce.

## Goals

- **G1 - Derived-knowledge trust:** Detect direct dependents of materially changed source evidence and mark them explicitly for review.
- **G2 - Reviewable initial design:** Produce a serializable, revision-bound Wiki Blueprint containing page inventory, evidence, relationships, backlog, and entry-point intent before prose is written.
- **G3 - Controlled multi-page initialization:** Generate only Blueprint-approved concepts through existing revision, evidence, path, citation, validation, and guarded-write enforcement.
- **G4 - Durable information architecture:** Reconcile SDK-owned catalog indexes deterministically without overwriting or deleting unowned index content.
- **G5 - Evaluatable asset health:** Provide deterministic diagnostics for provenance, freshness/review state, coverage, navigation, duplication, and thin/orphan content.
- **G6 - Surgical update workflow:** Give update planning direct source impact data and bounded candidate scope while preserving true no-op behavior.

## Non-goals

- Treating a source change as authorization for an automatic prose rewrite.
- Automatically deleting derived concepts when evidence changes or disappears.
- Introducing closed business types such as `company`, `product`, or `policy`, or OpenWiki personal-memory categories.
- Persisting raw connector data, provider credentials, prompt transcripts, model logs, or hidden plan state as canonical Bundle content.
- Requiring live OpenAI/Anthropic calls in local tests or CI.
- Claiming that deterministic evaluation proves factual correctness, semantic completeness, or writing quality.
- Changing query/retrieval ranking or adding a UI/CLI/job runner as part of this phase.

## User Stories

- **US-001:** As an ingestion worker, when a source body changes, I receive the exact direct derived concepts that require review so the product does not silently serve obsolete knowledge as current.
- **US-002:** As a maintainer, I can inspect source-to-concept evidence and dependents without parsing frontmatter and Markdown myself.
- **US-003:** As a maintainer, I can review an initial Wiki Blueprint with proposed pages, evidence, relationships, entry point, and deferred topics before content is written.
- **US-004:** As an application developer, I can apply only a current, approved Blueprint-derived plan and receive a deterministic catalog in the governed mutation.
- **US-005:** As a maintainer, I can run a provider-independent quality evaluation that identifies unsupported, stale/review-required, duplicate, thin, orphaned, missing-planned, and navigation-drifted pages.
- **US-006:** As an application developer, I can use changed-source impact to generate a small update plan and get a no-op when no material knowledge change remains.

## Functional Requirements

### A. Source-change impact and review lifecycle

- **FR-001:** Every SDK-managed source mutation (`ingest`, `update`, and successful complete `syncSources`) MUST compare the current and prospective `content_hash` before committing a changed source.
- **FR-002:** If the source body/content hash is byte-identical, the current no-op semantics remain: no source rewrite, dependent review write, revision increment, audit entry, or index publication.
- **FR-003:** If a source content hash changes, the SDK MUST identify all direct dependent non-source concepts from canonical `source_paths`, legacy `sources`, and canonical bundle Markdown citations. The single domain-owned extractor accepts the containing concept path plus frontmatter/body, resolves relative targets with POSIX bundle-relative semantics before filtering, handles fragments consistently, and excludes invalid, traversing, or external paths.
- **FR-004:** A material source update MUST mark every direct dependent concept that is not stale `review_required`, with `review_required_at`, `review_required_reason: source_changed`, and a normalized sorted `review_required_source_paths` list. The paths appear in `ChangeSet.reviewRequired`. Existing stale concepts retain stale state without a weakening transition.
- **FR-005:** Source removal retains the stronger existing `stale` lifecycle. Its write removes review metadata that refers to removed source paths; if review paths for remaining sources exist they are retained. A source update MUST NOT set `stale` merely because the source changed, and it must never clear or weaken existing stale metadata.
- **FR-006:** Repeated material changes to an already review-required concept merge a stable union of source paths. Repeating the same state is idempotent. Lifecycle state is governed by this matrix:

  | Prior concept state | Source body changes                       | Source is removed                                                                       | `resolveReview`                                                               | `resolveStale`                                                                                                                |
  | ------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
  | current             | become review-required for that source    | become stale for that source                                                            | reject                                                                        | reject                                                                                                                        |
  | review-required     | union changed source paths                | become stale; remove the deleted source from review paths and retain other review paths | clear all review fields only when evidence covers every remaining review path | reject                                                                                                                        |
  | stale               | remain stale; no review metadata is added | remain stale; union stale source paths                                                  | reject                                                                        | clear stale fields and every remaining review field only after guarded replacement evidence covers all stale and review paths |

- **FR-007:** `WikiMaintainer` gains explicit `resolveReview`. It may only target a current non-stale review-required concept, must cite all pending review source paths as approved evidence, and clears review metadata only after a guarded evidence-backed write succeeds at the plan revision.
- **FR-008:** `create`, `update`, and a no-op action MUST NOT silently clear review lifecycle metadata. `resolveStale` remains the only stale-clear path. It clears stale and any remaining review fields only after replacement evidence covers both pending lifecycle evidence sets; stale and review-required are not interchangeable.
- **FR-009:** Update planning receives direct source impact and current review state in its provider context. Deterministic plan normalization/apply own state transitions. Every `ChangeSet` construction, aggregation, commit-failure rollback, and audit projection includes `reviewRequired`; forced commit failure and revision-conflict tests prove it cannot report uncommitted lifecycle changes.

### B. Provenance and impact read model

- **FR-010:** The SDK exposes deterministic public reads equivalent to `getConceptEvidence`, `getSourceDependents`, and `analyzeImpact`; exact signatures require the public-interface gate.
- **FR-011:** Concept evidence returns canonical source paths and relation metadata: `frontmatter_source_paths`, `legacy_sources`, and/or `markdown_citation`. Relations describe provenance mechanics, not semantic truth.
- **FR-012:** Source dependents returns stable path-sorted direct dependent concepts, relations, and their `stale`/`reviewRequired` state.
- **FR-013:** `analyzeImpact` is revision-bound, accepts only existing canonical source paths, rejects unavailable/non-source paths without mutation, and returns direct impacts with reasons. It may expose concept links informationally but MUST NOT do transitive propagation in this phase.
- **FR-014:** The read model derives from the current Bundle snapshot. No graph database, store table, or secondary canonical source of truth is introduced.

### C. Orchestrated Wiki Blueprint

- **FR-015:** `WikiMaintainer` gains a side-effect-free discovery operation `discover(options: WikiDiscoveryOptions): Promise<WikiBlueprint>`. `WikiDiscoveryOptions` explicitly carries selected `evidencePaths`, optional organization policy, and optional provider runtime controls. It requires a provider and returns a serializable Blueprint bound to current Bundle revision.
- **FR-016:** A Blueprint contains version, base revision, selected evidence, normalized organization policy, pages, per-page title/description/type/tags/evidence/reason, evidence-backed page relationships, and explicit backlog items for deferred coverage. `NormalizedWikiOrganizationPolicy` has every scalar/defaulted structural control resolved but retains `catalog` as optional; no `Required<WikiOrganizationPolicy>` may make catalog configuration mandatory.
- **FR-016a:** `WikiEvaluationOptions` explicitly carries optional Blueprint, organization policy, and deterministic thresholds (`minimumBodyCharacters`, duplicate-title comparison, and orphan-entry-point exclusion). Invalid negative/non-finite thresholds reject; omitted thresholds disable their corresponding optional findings. Baseline provenance/lifecycle/catalog checks always run.
- **FR-017:** A Blueprint page is an inventory decision, not generated prose. Paths are canonical `concepts/*.md`; page evidence is a subset of supplied evidence; relation targets are existing concepts or exactly one Blueprint page; self-links and duplicate page paths are invalid.
- **FR-018:** Discovery deterministically enforces unique paths, allowed prefixes, max nesting, max pages, entry-point validity, evidence membership, and required-topic coverage/backlog accounting. Violations reject the Blueprint before any Bundle mutation.
- **FR-019:** Discovery is byte-stable for the same snapshot/options/fake-provider response and never writes documents, logs, revisions, or indexes.
- **FR-020:** Orchestrated `init` planning consumes a current Blueprint. It may create only Blueprint-listed pages and preserves their evidence/path constraints. Stale/malformed Blueprint is rejected before a body-producing LLM response is applied.
- **FR-021:** Blueprint init plans contain a versioned serialized `initDescriptor`: Blueprint version/identity/base revision, normalized organization policy, authorized page paths with title/description/type/tags/evidence metadata, declared directed edges, and catalog entry-point policy. Plan normalization binds omitted page metadata from the descriptor and rejects explicit substitutions; apply rejects descriptor tampering, mismatched Blueprint revision, unauthorized pages, or malformed policy without re-running discovery. An init is atomic: if any authorized page cannot be applied, no Blueprint page or catalog write commits. During Blueprint init planning/apply, a concept-to-concept Markdown link is valid only when it maps to a descriptor edge from that page to its target and resolves in the projected Bundle. Every non-skip maintenance body MUST link every declared source/reference evidence path, and may not link an undeclared source/reference path. Undeclared concept links are rejected; relationship declaration never authorizes a source/reference citation.
- **FR-021a:** Provider requests for discovery and maintenance contain selected evidence bodies plus concept inventory metadata (`path`, `title`, `type`) only. They MUST NOT include concept Markdown/frontmatter bodies unless a future caller-authorized public context-scope contract explicitly permits it.
- **FR-022:** Existing `synthesize()` remains caller-directed focused generation. The existing unstructured `mode: "init"` path is cleanly cut over to Blueprint-required initialization after public-interface approval.

### D. Organization policy and deterministic catalogs

- **FR-023:** Define an open caller-supplied `WikiOrganizationPolicy` with structural controls only: allowed concept prefixes, max concept path depth, max pages, optional required-topic labels, and catalog metadata/entry-point configuration. It has no closed business taxonomy.
- **FR-024:** A policy may nominate one Blueprint page as catalog entry point. A generated root index contains deterministic `Start here` navigation only when that page resolves in the projected snapshot.
- **FR-025:** Catalog generation remains deterministic and snapshot-derived. The catalog desired/reconciliation primitive is available to Blueprint init so it can reconcile the configured catalog in the same revision-bound commit as concept writes; catalog changes do not consume page change budget.
- **FR-026:** SDK-generated index files contain a stable body ownership marker compatible with the restricted index frontmatter convention. `KnowledgeBase.create()` writes a marked SDK-owned root `index.md` only when the root index is absent. Existing unmarked root or nested indexes are never implicitly adopted, overwritten, or deleted. Reconciliation only writes/deletes marked SDK-owned indexes; a collision is reported, not overwritten.
- **FR-027:** Existing `writeIndex()` migrates to the same reconciliation semantics after the primitive is introduced: it removes obsolete marked catalog indexes, leaves unmarked conflicts intact, and is a no-op when bytes match.

### E. Deterministic Wiki quality evaluation

- **FR-028:** `KnowledgeBase` gains a side-effect-free `evaluate(options?): WikiQualityReport`; `validate()` stays limited to structural/frontmatter/link integrity.
- **FR-029:** The quality report is revision-bound and stable-sorted. Findings have severity, code, optional path, and actionable message. It detects at least: missing/unresolvable provenance; stale concepts; review-required concepts; policy-configured thin pages; policy-configured duplicate normalized titles; orphan concepts excluding configured entry point; missing Blueprint pages; unresolved/missing Blueprint relationships; catalog drift; and unowned index conflicts.
- **FR-030:** Evaluation does not invent global word-count/tag/taxonomy requirements. Thresholds and required topics are caller policy. Missing evidence and unresolved canonical links remain baseline diagnostics.
- **FR-031:** A passed quality report means configured deterministic provenance/organization rules passed. It MUST NOT claim factual correctness, semantic completeness, or prose quality.
- **FR-032:** LLM semantic assessment is deferred. A future grounding/contradiction/completeness/readability evaluator must be evidence-bound, serializable, advisory-only, non-mutating, and validated on a versioned human-reviewed corpus before release.

### F. Update workflow and auditability

- **FR-033:** A caller can use `ChangeSet.updated` source paths or explicit canonical source paths with `analyzeImpact`, then pass affected evidence/current concepts to `WikiMaintainer.plan({ mode: "update" })` for bounded surgical repair.
- **FR-034:** A plan with no material concept/catalog changes yields `no-op`. Repeated unchanged synchronization/evaluation/planning causes no lifecycle, revision, index, or audit churn. `ingestMany`, direct ingest/update, and complete `syncSources` all share the changed-source lifecycle path; no public source mutation route may omit review marking.
- **FR-035:** Maintenance audit records mode, selected evidence, created/updated/resolved-review/resolved-stale paths, and catalog reconciliation without prompts, secrets, credentials, or raw source content.
- **FR-036:** Blueprint, plan, impact, and quality report are serializable caller-retainable artifacts. The SDK does not silently persist them as competing canonical state.

## Acceptance Criteria

- **AC-001:** With one dependent and one unrelated concept, changing a source body via complete `syncSources` marks only the dependent concept review-required, advances revision once, and reports it in `ChangeSet.reviewRequired`; re-syncing the same body is a no-op.
- **AC-002:** Source removal still marks direct dependents stale and does not replace existing stale lifecycle state with review-required.
- **AC-003:** `source_paths`, legacy `sources`, Markdown citations, fragments, root-relative links, and `../` citations normalize to canonical deduplicated ordered provenance. Invalid/traversing links do not become dependencies.
- **AC-004:** `resolveReview` rejects non-review-required/stale/missing-evidence/stale-revision plans and clears review fields only after valid guarded apply.
- **AC-005:** Fake-provider `discover()` is reproducible and has zero writes. Invalid evidence/path/duplicate/relation/entry-point/budget output rejects before mutations.
- **AC-006:** Multi-page Blueprint init writes only listed pages, creates resolving evidence/declared-relationship links and catalog atomically, and has zero `validate()` errors/warnings. An undeclared concept link or a source citation outside approved evidence rejects before commit.
- **AC-007:** A stale marked nested index is removed after its directory becomes empty; an unmarked index is untouched and produces an explicit conflict finding.
- **AC-008:** Evaluation flags fixtures for every required issue class with byte-stable order. A well-formed supported Blueprint fixture has no error-level quality findings.
- **AC-009:** Tarball consumer E2E completes: create -> multi-source sync -> discover -> init apply -> source change -> impact analysis -> resolve review -> evaluate -> validate -> export -> unchanged repeat no-op.
- **AC-010:** Fast tests require no live provider. A real provider run is separate, explicitly authorized evidence and never a local correctness prerequisite.

## Edge Cases / Failure Handling

- Observation timestamp only: source skip/no-op; no review state.
- Multiple changed sources: review source paths are stable union; `resolveReview` must cover all pending paths, not a subset.
- Existing stale concept: source change cannot weaken stale lifecycle; stale resolution remains explicit.
- Failed/partial source discovery: preserve existing sync safety; no inferred deletion or review state from failed parsing.
- Manual Bundle edits: snapshot/revision safety governs; evaluator reports current-state findings but cannot infer unobserved source history.
- Missing evidence during review: reject; maintainer must use replacement evidence/appropriate stale handling.
- Missing required topic: Blueprint contains explicit backlog item with evidence/reason; it cannot vanish silently.
- Blueprint future relation: valid only when target occurs once in same Blueprint and projected link resolves.
- Unmanaged index conflict: do not overwrite/delete. Report it for caller action.
- Small corpus: one page and no backlog is valid when policy/evidence justify it; SDK never forces arbitrary page count.
- No quality policy: run baseline provenance/review/stale/catalog checks only; omit configurable thresholds.

## Constraints

- Shared provenance/citation normalization belongs in `sdk/src/domain/markdown.ts`; no divergent lifecycle/evaluator regex helpers.
- Public interface changes go through `sdk/src/domain/types.ts` and `sdk/src/index.ts`, both critical human white-box review paths.
- Lifecycle writes use revision-bearing `BundleStore.commit()` and existing search publication. No direct filesystem/LLM/shell write path is introduced.
- Preserve unknown frontmatter/open `type`; additive lifecycle fields are SDK-owned but cannot forbid unrelated fields.
- `ChangeSet` remains the mutation result. Its `reviewRequired` extension is a clean public-contract decision and every caller/test must migrate in one cutover.
- No new runtime dependency for planning/graph storage/evaluation unless standard library/current code is insufficient and dependency review approves it.

## Out of Scope

- General concept graph traversal/query language.
- Transitive staleness/review propagation.
- Automatic semantic conflict resolution or autonomous rewriting.
- Persisted Blueprint registry/hidden plan cache.
- LLM rubric scoring in first release.
- Git diff collection/repository auto-docs/OpenWiki code-mode behavior.
- Connector packages/provider credential flows.
- npm publish, tags, commits, pushes, deploys, or live provider calls.

---

# Execution Spec

## Goal

Deliver a vertical SDK-native workflow that detects source-change impact, exposes provenance, designs multi-page WIkis before writing them, reconciles deterministic catalogs, and evaluates configured knowledge-asset health. The workflow must strengthen, never bypass, existing revision/evidence/guarded-write contracts.

## Scope

### In scope

- Changed-source dependency detection and `review_required` lifecycle.
- Deterministic provenance/dependents/impact public reads.
- Revision-bound `WikiBlueprint` discovery and Blueprint-constrained init.
- Domain-neutral structural organization policy.
- SDK-owned catalog reconciliation with safe ownership markers.
- Deterministic `evaluate()` report.
- Update impact workflow, packaged E2E, docs/contracts/tests.

### Out of scope

All Product Non-goals and Out-of-scope items, including copied OpenWiki code and runtime dependencies.

## Relevant Context

| Surface                    | Owner / seam                                                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Public contracts           | `sdk/src/domain/types.ts`, `sdk/src/domain/errors.ts`, `sdk/src/index.ts`                                                                    |
| Markdown/OKF normalization | `sdk/src/domain/markdown.ts`                                                                                                                 |
| Public facade              | `sdk/src/application/knowledge-base.ts`                                                                                                      |
| Planning and apply         | `sdk/src/application/wiki-maintainer.ts`                                                                                                     |
| Source lifecycle           | `sdk/src/application/source-lifecycle.ts`, `sdk/src/application/sync-sources.ts`                                                             |
| Catalog generation         | `sdk/src/application/index-catalog.ts`                                                                                                       |
| Structural validation      | `sdk/src/application/validation.ts`                                                                                                          |
| Snapshot/document helpers  | `sdk/src/application/bundle-documents.ts`                                                                                                    |
| Maintenance tests          | `sdk/test/wiki-maintainer.test.js`                                                                                                           |
| Lifecycle/validation tests | `sdk/test/knowledge-base.test.js`, `sdk/test/batch-ingest.test.js`, `sdk/test/validation.test.js`                                            |
| Consumer E2E               | `sdk/test/pack-consumer-workflow.mjs`, `sdk/test/pack-consumer.test.js`                                                                      |
| Gates                      | `just check`, `just test-coverage`, `just test-guardrails`, `just pack-e2e`; `npm run test:pg` only if store-level/Postgres behavior changes |
| OpenWiki reference only    | `/Users/chenwenjie/workspaces/openwiki/src/agent/prompt.ts`, `index-middleware.ts`, `utils.ts`; never a runtime/build input                  |

## Terms / Assumptions

| Term                   | Definition                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Material source change | Prospective managed source `content_hash` differs from current `content_hash`.                                                   |
| Direct dependency      | Canonical source reference from concept `source_paths`, legacy `sources`, or a canonical Bundle Markdown citation.               |
| Review-required        | A non-stale concept derived from materially changed evidence; it needs explicit evidence-backed `resolveReview` to clear marker. |
| Stale                  | Existing stronger state for source removal. It is distinct from review-required.                                                 |
| Impact report          | Snapshot-local deterministic source-to-direct-concept projection.                                                                |
| Wiki Blueprint         | Provider-proposed but deterministically validated page inventory/evidence/relations/backlog, with no generated bodies.           |
| Organization policy    | Caller-owned structural path/page/coverage/catalog rules; it is open and domain-neutral.                                         |
| Catalog                | Snapshot-derived index projection. SDK-generated catalog files contain a body ownership marker.                                  |
| Quality report         | Deterministic diagnostics, not a factual/prose correctness guarantee.                                                            |

## Proposed Public Contracts - Human Interface Gate

The following are target contracts, not implementation authorization. Human approval is required for final naming, optionality, errors, ownership, and clean-cutover migration.

```ts
interface ChangeSet {
  // existing fields
  reviewRequired: string[];
}

type EvidenceRelation = "frontmatter_source_paths" | "legacy_sources" | "markdown_citation";

interface ConceptEvidence {
  conceptPath: string;
  sources: { path: string; relations: EvidenceRelation[] }[];
}

interface SourceDependent {
  conceptPath: string;
  relations: EvidenceRelation[];
  stale: boolean;
  reviewRequired: boolean;
}

interface SourceImpactReport {
  revision: string;
  sources: { path: string; dependents: SourceDependent[] }[];
}

interface WikiOrganizationPolicy {
  allowedConceptPrefixes?: string[];
  maxConceptPathDepth?: number;
  maxPages?: number;
  requiredTopics?: string[];
  catalog?: { title: string; description?: string; entryPointPath?: string };
}

interface NormalizedWikiOrganizationPolicy {
  allowedConceptPrefixes: string[];
  maxConceptPathDepth: number;
  maxPages: number;
  requiredTopics: string[];
  catalog?: { title: string; description?: string; entryPointPath?: string };
}

interface WikiDiscoveryOptions {
  evidencePaths: string[];
  organization?: WikiOrganizationPolicy;
  runtime?: LLMRuntimeControls;
}

interface WikiEvaluationOptions {
  blueprint?: WikiBlueprint;
  organization?: WikiOrganizationPolicy;
  minimumBodyCharacters?: number;
  detectDuplicateTitles?: boolean;
  excludeOrphanPaths?: string[];
}

interface WikiBlueprint {
  version: 1;
  baseRevision: string;
  evidencePaths: string[];
  organization: NormalizedWikiOrganizationPolicy;
  pages: {
    path: string;
    title: string;
    description: string;
    type: string;
    tags: string[];
    evidencePaths: string[];
    reason: string;
  }[];
  relationships: {
    from: string;
    to: string;
    meaning: string;
    evidencePaths: string[];
  }[];
  backlog: { topic: string; reason: string; evidencePaths: string[] }[];
}

interface WikiInitDescriptor {
  version: 1;
  blueprintVersion: 1;
  blueprintBaseRevision: string;
  organization: NormalizedWikiOrganizationPolicy;
  pages: {
    path: string;
    title: string;
    description: string;
    type: string;
    tags: string[];
    evidencePaths: string[];
  }[];
  relationships: { from: string; to: string }[];
}

interface MaintenancePlan {
  // existing fields
  initDescriptor?: WikiInitDescriptor;
}

interface WikiQualityReport {
  revision: string;
  findings: {
    severity: "error" | "warning" | "info";
    code: string;
    path?: string;
    message: string;
  }[];
}

interface WikiMaintainer {
  discover(options: WikiDiscoveryOptions): Promise<WikiBlueprint>;
  plan(options: MaintenancePlanOptions & { blueprint?: WikiBlueprint }): Promise<MaintenancePlan>;
  apply(plan: MaintenancePlan): Promise<MaintenanceResult>;
}

interface KnowledgeBase {
  getConceptEvidence(path: string): Promise<ConceptEvidence | undefined>;
  getSourceDependents(path: string): Promise<SourceDependent[]>;
  analyzeImpact(options: { sourcePaths: string[] }): Promise<SourceImpactReport>;
  evaluate(options?: WikiEvaluationOptions): Promise<WikiQualityReport>;
}
```

The approval gate must decide:

Approved decisions:

1. Clean cutover: `mode: "init"` requires a Blueprint; no compatibility unstructured init path.
2. Lifecycle metadata names are `review_required`, `review_required_at`, `review_required_reason`, and `review_required_source_paths`.
3. Review state clears only through explicit `resolveReview`.
4. `ChangeSet.reviewRequired` is a first-class result projection.
5. Blueprint relationship and page authorization use the versioned nested `initDescriptor` above; it is serialized and revision-bound.
6. Catalog uses a stable body marker. Adoption is deferred: unmarked legacy/user indexes are never inferred as SDK-owned. A newly absent root `index.md` is created marked.
7. Defaults are permissive paths, no arbitrary page/word/tag minimum, and no generated catalog beyond the marked root scaffold unless caller supplies catalog configuration.

## Affected Surfaces

- **Code:** domain types/errors/Markdown normalization; source lifecycle and sync; facade; maintainer prompts/normalization/apply; catalog; validation/evaluation; exports.
- **Data/schema:** additive concept lifecycle frontmatter and index body marker. No new canonical graph store.
- **API:** `ChangeSet`, maintenance action/header, provenance/impact/discovery/evaluation APIs, optional organization/canonical catalog inputs.
- **Tests:** domain dependency fixture, lifecycle, maintainer, index, validation/evaluation, SQLite E2E, packed consumer; Postgres only if relevant contract/schema changes.
- **Docs:** `CONTEXT.md` after interfaces are approved, README workflow, this document and status links.

## Technical Direction

### 1. Build one domain dependency projection

Create pure domain-owned source dependency extraction using the existing Markdown canonical citation/path rules. It accepts the containing document path plus concept frontmatter/body, resolves document-relative targets before source filtering, and returns canonical source-path plus relation set, stable ordered. Migrate existing source-removal stale propagation from its lifecycle regex to this projection before adding changed-source review behavior.

### 2. Add review-required lifecycle in the atomic source mutation

At source-write planning, retain prior source document. If pre/post `content_hash` differs, calculate direct dependents from pre-write snapshot and stage review metadata writes together with the source write in the same expected-revision commit. Retain removal's existing stale route, including the state matrix above. Extend `ingestMany`, direct ingest/update, and complete successful `syncSources`; never trigger on unchanged/failed/incomplete discovery. Every `ChangeSet` helper, merge, rollback, and audit line must handle `reviewRequired` atomically.

Extend plan parsing/normalization/apply/guard/audit behavior with `resolveReview`. It clears review metadata only when every pending source is approved evidence and the guarded content write commits. `resolveStale` needs replacement evidence for all stale/review lifecycle paths and then clears both state groups. Generic actions preserve lifecycle metadata.

### 3. Expose provenance and direct impact without persistence duplication

Use `store.snapshot()` and shared projection to implement public reads. Return canonical stable sorted values. `analyzeImpact` deliberately remains direct-only. A later transitive graph requires explicit relation meaning/cycle/retrieval policy and is not pre-implemented now.

### 4. Separate initial inventory from body generation

`discover()` passes selected source/reference evidence, concept inventory metadata (`path`, `title`, `type`) only, normalized organization policy, and required topics to provider. It must not send concept Markdown or frontmatter bodies. Provider returns JSON Blueprint only, never prose bodies. Normalization rejects invalid paths/evidence/relationships/budgets and returns no side effects.

`plan({ mode: "init", blueprint })` revalidates Blueprint/revision, then asks the provider for body-bearing changes only for Blueprint pages. The prompt includes page scope, evidence, relationship intent, and required canonical Markdown links. Existing apply normalizes document-relative links and validates citations/guards/projected Bundle before commit.

Refactor maintenance evidence validation into two explicit sets: every declared source/reference evidence path must appear as a resolving body citation, and body citations may not name a source/reference outside change evidence; concept citations must be a subset of declared directed Blueprint relationships for the exact source page and must resolve in the projected Bundle. This is the narrow authorization required for semantic Wiki links; it must not let a relationship authorize arbitrary source evidence.

Ad-hoc `synthesize()` remains focused. Do not overload it with inventory/coverage semantics.

### 5. Reconcile catalog safely

Introduce the desired catalog construction plus reconciliation primitive before Blueprint init. Generated Markdown has a stable body marker, and `KnowledgeBase.create()` emits a marked root index only when no root index exists. Reconciliation writes missing/changed desired marked files, deletes only no-longer-desired marked files, and reports unmarked index collisions. Blueprint apply calculates catalog from projected snapshot so concepts and generated index are committed together. Migrate legacy `writeIndex()` after init uses the primitive.

### 6. Keep structural validation separate from quality evaluation

Leave `validateBundleSnapshot()` as syntax/link validator. Add pure evaluator that consumes snapshot plus optional Blueprint/organization/evaluation policy and reuses dependency/catalog projections. Baseline includes missing evidence, stale/review state, Blueprint relation/page issues, and catalog drift; policy supplies thin/duplicate/orphan/required-topic thresholds. The facade reads only, never mutates or calls a provider.

### 7. Prove through tarball consumer before generation-quality claims

Extend isolated consumer with several enterprise sources and deterministic provider responses for Blueprint/init/update/resolve-review. Assert content, references, lifecycle frontmatter, reports, index artifacts, revision/no-op, not just counts. Real provider/project evidence follows only after explicit authorization.

## Validation Plan

| ID      | Behavior / verification seam         | Evidence                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VAL-001 | Domain dependency projection         | Red-first fixture covers every supported provenance form, relative/fragment handling, invalid/external/traversing negative cases, relation deduplication/order. A deliberate normalization fault must make the corresponding test fail.                                                                                                                                                                              |
| VAL-002 | Public source update lifecycle       | `ingestMany`, direct ingest/update, and `KnowledgeBase.syncSources` fixtures check changed body -> exact review-required concepts; unchanged body -> no-op; removal after review -> matrix-compliant stale metadata; partial failure -> neither. Inspect persisted frontmatter, revisions, ChangeSet/audit/index. Forced commit failure and revision conflict prove `reviewRequired` cannot survive a failed result. |
| VAL-003 | Explicit review resolution           | `WikiMaintainer.apply` tests reject non-review/stale/missing-evidence/stale-revision; valid resolution clears review fields only; generic update cannot clear. Multi-source review and stale resolution prove every pending lifecycle evidence path is required.                                                                                                                                                     |
| VAL-004 | Provenance/impact public boundary    | Built `dist` public test for evidence/dependents/impact sorted outputs and unavailable/non-source rejection.                                                                                                                                                                                                                                                                                                         |
| VAL-005 | Side-effect-free Blueprint discovery | Fake-provider tests for byte stability, zero mutations, invalid evidence/path/duplicate/relation/entry/budget/coverage rejection, optional-catalog defaults, and invalid discovery options.                                                                                                                                                                                                                          |
| VAL-006 | Blueprint init workflow              | Fake-provider multi-page Blueprint -> init plan -> apply. Verify paths, sources, semantic links, relative link resolution, catalog, revision/index, and `validate()` zero errors/warnings. Tamper the serialized `initDescriptor` fields independently to prove apply rejects altered pages, evidence, relationships, policy, and revision.                                                                          |
| VAL-007 | Catalog reconciliation               | Fixtures prove obsolete marked nested index deleted, unchanged desired index no-op, unmarked collision survives and is reported.                                                                                                                                                                                                                                                                                     |
| VAL-008 | Deterministic quality evaluation     | Fixture table covers every code and stable order; no mutation/revision advance; clean policy/Blueprint case has no error findings.                                                                                                                                                                                                                                                                                   |
| VAL-009 | Store parity                         | Filesystem and SQLite public lifecycle tests. Run `npm run test:pg` only if public BundleStore/database schema behavior changes; otherwise document no PG delta.                                                                                                                                                                                                                                                     |
| VAL-010 | Packaged consumer flow               | `just pack-e2e`: create -> multi-source sync -> Blueprint discover -> init apply -> changed source -> impact -> resolve review -> evaluate/validate -> export -> unchanged repeat no-op.                                                                                                                                                                                                                             |
| VAL-011 | Full local gates                     | `just check`, `just test-coverage`, `just test-guardrails`, `git diff --check` per sealed milestone.                                                                                                                                                                                                                                                                                                                 |
| VAL-012 | Optional real quality E2E            | Authorized sandbox provider plus independent local project: retain Blueprint/plan/impact/evaluation artifacts, inspect source-grounding and one surgical update. Separate from fast acceptance.                                                                                                                                                                                                                      |

## Risks / Open Questions

| Risk                                              | Impact                                                                        | Direction                                                                                                           |
| ------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Retrieval visibility for review-required concepts | Callers may query review-required material without an explicit banner/filter. | Persist/expose state now; caller-owned retrieval policy is a later separate contract. Do not silently hide content. |
| `ChangeSet` extension                             | Consumer code may rely on exact result shape.                                 | Human decides clean cutover/semver. Migrate all repository callers atomically.                                      |
| Body hash excludes source metadata semantics      | Some metadata changes may affect knowledge.                                   | V1 treats body hash as material. Add caller-supplied semantic revision only when a concrete connector requires it.  |
| Citation parsing false dependencies               | Incorrect normalizer can over-mark concepts.                                  | One domain owner plus negative fixtures; no lifecycle-local regex authority.                                        |
| Index ownership migration                         | Existing indexes might be user-authored or legacy SDK.                        | Never delete unmarked index. Explicit adoption is later behavior if necessary.                                      |
| Blueprint context limits                          | Passing all sources can exceed model input.                                   | Do not invent chunking now. Measure corpus then specify batching/hierarchical inventory separately.                 |
| Quality severity use                              | Different products gate differently.                                          | Report findings/severity only; embedding app owns release gate.                                                     |
| Real LLM output quality                           | Fake provider proves contracts, not prose quality.                            | Require separately authorized retained-artifact evaluation before product-quality claim.                            |

## Mission Handoff

**Suggested milestones:** M1 impact/review safety -> M2 provenance read model -> M3 Blueprint init -> M4 catalog reconcile -> M5 deterministic evaluation -> M6 packaged and optional real qualification.

**Required evidence:** Red-first public-boundary tests; exact command exit codes; filesystem/SQLite frontmatter/revision assertions; serialized fake-provider Blueprint/plan fixtures; tarball consumer output; full-gate output; diff self-review. Critical human review for `sdk/src/domain/types.ts`, `sdk/src/index.ts`, `sdk/src/domain/markdown.ts`, `sdk/src/application/knowledge-base.ts`, `sdk/src/application/wiki-maintainer.ts` whenever touched.

**Human gates:** The public contract, init cutover, lifecycle names, `reviewRequired`, `initDescriptor`, and marker policy are approved. Critical paths still require human white-box review before merge. Authorize sandbox credentials/network use before VAL-012; registry publication still requires separate npm/tag/release approval.

---

# Vertical Issue Slices

## Issue 1: Canonical source dependency projection

**Type:** HITL
**Blocked by:** None
**User stories covered:** US-001, US-002

### What to build

Create one pure domain-owned source dependency extractor that reads concept frontmatter/body and produces canonical source references with relation kinds. Replace the separate lifecycle citation regex used by stale propagation with that extractor. Export no public API in this slice; stabilize the internal invariant first.

### Acceptance criteria

- [ ] `source_paths`, legacy `sources`, and bundle Markdown citations normalize into canonical source paths and relation sets.
- [ ] Fragments, root-relative and document-relative citation forms normalize correctly using the containing document path.
- [ ] Invalid, external, source-escaping, and non-source paths cannot become dependencies.
- [ ] Existing source-removal stale behavior remains green with identical external results.

### Validation

- Add red-first fixture tests at domain/application boundary.
- Run affected lifecycle/maintenance/validation tests and `just check`.
- Evidence: stable test snapshots plus no duplicate regex owner remains in lifecycle code.

### Notes

Human review required because `markdown.ts` is a critical domain parser. No public API decision is needed yet.

## Issue 2: Mark changed-source dependents review-required

**Type:** HITL
**Blocked by:** Issue 1
**User stories covered:** US-001

### What to build

Add the distinct `review_required` lifecycle state and `ChangeSet.reviewRequired`. Extend direct source update and successful complete source synchronization to detect material body/hash changes, stage dependent review writes atomically, preserve stale semantics, and maintain idempotence.

### Acceptance criteria

- [ ] Changed source body marks only its direct non-source dependents review-required.
- [ ] Unchanged body/observation-only update does not mutate source/dependents/revision/index/audit.
- [ ] Multiple changed sources merge sorted review evidence paths; all public source mutation paths including `ingestMany` participate.
- [ ] Source removal remains stale; the review-to-removal state transition follows the specified matrix and stale state is never weakened.
- [ ] Commit failure/revision conflict leaves `ChangeSet.reviewRequired` and all lifecycle result arrays empty.
- [ ] Partial/failed sync cannot infer review-required state.

### Validation

- Public `KnowledgeBase.update` and `syncSources` filesystem/SQLite tests inspect ChangeSet, source/concept Markdown, revision, audit and active index revision.
- Run `just check`, `just test-coverage`, `just test-guardrails`, `git diff --check`.

### Notes

Human gate: approve `ChangeSet.reviewRequired` and lifecycle metadata clean cutover before editing `types.ts`/exports.

## Issue 3: Resolve review through evidence-bound maintenance

**Type:** HITL
**Blocked by:** Issue 2
**User stories covered:** US-001, US-006

### What to build

Add explicit `resolveReview` to maintenance actions, normalize/apply it under existing revision/evidence/guarded-write policy, preserve review metadata on ordinary updates, and log resolution accurately.

### Acceptance criteria

- [ ] Only an existing current review-required non-stale concept can resolve review.
- [ ] Plan evidence includes every pending review source path.
- [ ] Valid guarded resolution clears only review lifecycle fields.
- [ ] Stale/missing/non-review/stale-revision/missing-evidence plans reject without mutation.
- [ ] Generic update cannot clear review fields.

### Validation

- `wiki-maintainer.test.js` public plan/apply scenarios, including false-positive and no-op cases.
- All full gates.

### Notes

Human gate: approve new public action semantics and exact interaction with `resolveStale`.

## Issue 4: Expose provenance and direct impact reads

**Type:** HITL
**Blocked by:** Issues 1-2
**User stories covered:** US-001, US-002, US-006

### What to build

Add public snapshot-derived reads for concept evidence, source dependents, and direct impact report. Update maintenance planning context to include impact/review state while preserving provider advisory-only status.

### Acceptance criteria

- [ ] Public reads return canonical stable-sorted results with relation kinds/state.
- [ ] Nonexistent/non-source path behavior is typed/documented and causes no writes.
- [ ] Impact remains direct-only and has current revision.
- [ ] Plan context sees relevant changed-source/dependent data but cannot bypass deterministic apply enforcement.

### Validation

- Public built-`dist` test and package consumer import/type compile.
- Full gates, plus `npm run test:pg` only if public store contract changes.

### Notes

Human gate: approve public types/errors/exports. Do not introduce graph persistence.

## Issue 5: Define and discover Wiki Blueprints

**Type:** HITL
**Blocked by:** Issue 4
**User stories covered:** US-003

### What to build

Define organization policy and Blueprint contracts. Implement side-effect-free provider-driven `discover()` plus strict deterministic normalization for page inventory, evidence, relationships, required-topic backlog, entry point, and structural budgets.

### Acceptance criteria

- [ ] Discovery never mutates a Bundle and is reproducible for fake provider output.
- [ ] All paths/evidence/relation endpoints/budgets/prefixes/depths are validated before return.
- [ ] Required topics are either represented by a page or explicit backlog item.
- [ ] Open types and caller-owned domain vocabulary remain intact.

### Validation

- Fake provider snapshot/negative test matrix.
- `just check`, coverage and guardrails.

### Notes

Human gate: approve Blueprint and organization policy public interface/defaults before implementation.

## Issue 6: Catalog primitive and Blueprint-constrained multi-page init

**Type:** HITL
**Blocked by:** Issue 5
**User stories covered:** US-003, US-004

### What to build

First introduce the desired/reconcile catalog primitive and marked-root creation rule needed for atomic init. Then cleanly cut `mode: "init"` over to Blueprint-required planning. Revalidate Blueprint/revision, serialize a versioned `initDescriptor`, generate bodies only for Blueprint pages, enforce page/evidence/relationship constraints through existing plan/apply rules, calculate catalog writes from the projected snapshot, and retain caller-directed `synthesize()` unchanged.

### Acceptance criteria

- [ ] An absent root index created by `KnowledgeBase.create()` is marked SDK-owned; an existing unmarked root remains untouched.
- [ ] Init rejects missing/stale/malformed Blueprint or altered init descriptor without write.
- [ ] Provider cannot create a page absent from descriptor or cite unavailable evidence.
- [ ] Valid multi-page init writes resolving concept/source links and catalog atomically.
- [ ] Existing unstructured init route has no compatibility shim after clean-cutover approval.

### Validation

- Fake-provider init E2E: Blueprint -> plan -> apply -> validate -> revision/index assertions, including declared concept-link acceptance and undeclared concept-link/source-evidence rejection.
- Catalog fixtures for absent marked root, unmarked collision, desired/reconcile idempotence, nested directories, and resolving entry point.
- Tampered init descriptor test matrix and full gates with critical-path review.

### Notes

Human approval is recorded for init cutover and marker policy. This must not add OpenWiki-style shell/agent execution.

## Issue 7: Migrate legacy catalog writes and expose conflicts

**Type:** HITL
**Blocked by:** Issue 6
**User stories covered:** US-004, US-005

### What to build

Migrate existing `writeIndex()` to the established desired/reconcile catalog primitive. Surface unowned-index collisions to the caller/evaluator; legacy write reconciliation removes obsolete marked catalog indexes but never adopts user content.

### Acceptance criteria

- [ ] Marked obsolete catalog indexes are removed after document/directory changes.
- [ ] Unmarked indexes are never overwritten/deleted and produce explicit conflicts.
- [ ] Reconciliation is byte-idempotent and uses existing revision/index publication flow.

### Validation

- Catalog fixtures for marked deletion, unmarked conflict, idempotence, and nested directories.
- Existing index catalog tests plus full gates.

### Notes

Existing unmarked indexes remain unowned and cannot be auto-adopted or deleted in this slice.

## Issue 8: Add deterministic Wiki quality evaluation

**Type:** AFK
**Blocked by:** Issues 4, 6, and 7
**User stories covered:** US-005

### What to build

Add pure snapshot evaluator and public `evaluate()`. Reuse provenance/catalog projections. Report baseline and policy/Blueprint diagnostics with deterministic order while keeping `validate()` behavior unchanged.

### Acceptance criteria

- [ ] Report detects all specified baseline issues and configured thin/duplicate/orphan/required-topic checks.
- [ ] Evaluation is read-only, revision-bound, provider-free, and byte-stable.
- [ ] Clean fixture shows no error findings; structural validation semantics are unchanged.
- [ ] No factual/prose correctness claim is made by public docs/types.

### Validation

- Table-driven fixture suite for every finding code/severity/order.
- Full gates.

### Notes

No live provider needed. LLM semantic evaluator remains deferred.

## Issue 9: Seal consumer workflow and qualify real artifact

**Type:** HITL
**Blocked by:** Issues 2-8
**User stories covered:** US-001 through US-006

### What to build

Extend tarball consumer fixture to demonstrate full multi-page enterprise knowledge lifecycle. Update README and `CONTEXT.md` with approved vocabulary/contracts. Optionally run one authorized real-provider E2E on an independent local project and inspect generated Wiki/one surgical update.

### Acceptance criteria

- [ ] Tarball consumer proves source update impact, Blueprint init, catalog, resolve review, evaluation, validation, export, and repeat no-op.
- [ ] Docs state exactly what deterministic checks prove and what live generation still requires.
- [ ] Optional real run retains inspectable generated artifacts and reports source coverage/quality findings; no credential secret is persisted.

### Validation

- `just pack-e2e`, `just check`, `just test-coverage`, `just test-guardrails`, `git diff --check`.
- Real provider only after authorization; report provider/model/date and content artifacts without secrets.

### Notes

Human gate: sandbox credential/network authorization. It does not authorize publish, commit, push, or deployment.

## Slice Granularity Check

**Granularity:** Right-sized.

**Reason:** Each slice proves one contract-visible behavior through a single dominant seam: dependency parsing, lifecycle transition, explicit maintenance resolution, public impact reads, Blueprint discovery, Blueprint init, catalog ownership, evaluation, and consumer qualification. The high-risk public/state changes have independent human approval points.

**Adjustments:** Catalog reconciliation remains separate from Blueprint init because it owns user-content deletion rules. Evaluation remains separate because it has a distinct read-only oracle. Real-provider qualification is coupled only to final consumer sealing and is explicitly optional/authorized.

## Readiness

**Readiness:** Ready for public-interface review; implementation awaits the explicit interface gates.

**Reason:** The document names user behavior, non-goals, data/lifecycle distinctions, source seams, target contracts, deterministic enforcement, validation evidence, failure modes, milestones, and independently verifiable issue slices. No unseen OpenWiki runtime dependency or unbounded agent behavior is required.

**Next:** Review and approve the six public-contract decisions, then implement Issue 1 with a red-green test loop before any Blueprint or quality feature work.
