# PRD + Execution Spec: Living Knowledge SDK Upgrade

**Version:** 1.0
**Date:** 2026-07-17
**Status:** Local implementation complete; registry release pending human authorization
**Owner:** Repository maintainers

> This document is the executable source of truth for the next `llm-wiki` evolution. It builds on the completed core recorded in `google-okf-distillation-prd.md`. The Python CLI PRD and source-parsing V1 PRD are historical inputs, not active implementation plans.

## Converged Context

**Goal:** Upgrade `@llm-wiki/sdk` from an OKF bundle/query foundation into a reusable Living Knowledge SDK that other products can embed to ingest, govern, maintain, retrieve, and audit enterprise knowledge.

**Non-goals:** Merge OpenWiki wholesale; put DeepAgents, LangChain, Ink, React, OAuth, ngrok, telemetry, scheduling, or personal-wiki taxonomy in SDK core; make vector search mandatory; build SaaS, UI, or an HTTP service; make the SDK own enterprise identity, authorization, secrets, or job scheduling.

**Users / actors:** Application developers embedding the SDK; knowledge maintainers reviewing changes; ingestion workers synchronizing approved sources; consumption agents querying governed knowledge; platform operators selecting stores/search/providers.

**Constraints:** OKF Bundle remains the canonical artifact; unknown OKF types and frontmatter remain open; mutations use `ChangeSet`; deterministic methods work without an LLM; citations remain restricted to retained bundle-local retrieval; Node.js >=20.19, ESM, strict TypeScript; existing ports-and-adapters direction; no Python runtime; public-contract and critical-path changes require human review.

**Known context:** The current SDK supports filesystem/SQLite/Postgres stores, MiniSearch/BigQuery search, common business-document parsing, OpenAI/Anthropic providers, guarded concept writes, progressive indexes, citation-safe query, and packaged-consumer E2E. `just check` passes 199 tests. Current gaps include unsafe store paths, non-functional coverage enforcement, unpublished package/version drift, stale indexes after out-of-band edits, no delete/reconciliation lifecycle, no mutation concurrency contract, and single-pass rather than planned wiki maintenance.

**Assumptions:** Node/TypeScript library embedding is the primary delivery surface; an HTTP gateway may wrap the SDK later; raw connector evidence stays outside the canonical Bundle; derived concepts are marked stale rather than automatically deleted when a source disappears. OpenWiki is reference material pinned to `langchain-ai/openwiki@d4e94ab513ab13908c6b61346b23dc17bbd59b1f` (MIT); any substantially reused code/text must add a repository-owned attribution artifact.

**Blocking questions:** None for implementation planning. Package publication requires a human with npm namespace/release authority; public API changes require interface approval before implementation.

# Product Requirements

## Problem Statement

The SDK reliably creates and queries OKF Bundles, but it does not yet own the full knowledge lifecycle required by long-lived enterprise products. `update()` currently re-ingests one source without reconciling removed sources or propagating impact. Existing indexes can remain stale after manual/git/parallel edits. Multi-step writes are not protected by a revision contract. OpenWiki demonstrates stronger planning and surgical update behavior, but its CLI/agent runtime and dependency graph are unsuitable for SDK core.

Other products need one embeddable source of truth that preserves deterministic safety while adding synchronization, reviewable maintenance, and higher-quality retrieval. The upgrade must deepen the existing SDK rather than introduce a parallel wiki implementation.

## Goals

- **G1 — Trustworthy core:** Enforce bundle path safety, real coverage gates, coherent architecture boundaries, and publication-ready package truth.
- **G2 — Governed lifecycle:** Synchronize added, changed, unchanged, and removed sources with stable identity, provenance, stale derivation handling, and auditable results.
- **G3 — Consistent state:** Detect stale indexes and conflicting writers through Bundle revisions and generation-based index publication.
- **G4 — Living maintenance:** Provide reviewable OpenWiki-inspired init/update planning and controlled application through SDK write guards.
- **G5 — Better retrieval:** Add filters, authority/freshness-aware retrieval, optional query decomposition/reranking, and bounded LLM requests without weakening citation integrity.
- **G6 — Extensibility:** Define connector integration as an optional package boundary using normalized source inputs, not credentials or agent runtimes in core.

## Non-goals

- Replacing OKF with a proprietary graph, vector, or database schema.
- Automatic deletion of derived concepts solely because a source disappears.
- Direct filesystem/shell writes by a maintenance agent.
- Credentials, OAuth flows, per-user home directories, schedulers, or telemetry in core.
- OpenWiki code-mode behavior, repository `AGENTS.md` injection, or personal files such as `commitments.md` as mandatory SDK conventions.
- Required live LLM/GCP/Postgres calls in the fast local test suite.
- Backward compatibility shims for unpublished or repository-controlled APIs when a clean cutover is safer; semver and release notes still document public changes.

## User Stories

- **US-001:** As an application developer, I can safely use any exported BundleStore without paths escaping a Bundle or export destination.
- **US-002:** As an ingestion worker, I can synchronize an authoritative source scope and receive created, updated, skipped, deleted, stale, failed, and warning outcomes.
- **US-003:** As a maintainer, I can preview a deterministic, reviewable maintenance plan before any LLM-proposed wiki changes are committed.
- **US-004:** As a concurrent product, I can reject writes based on a stale Bundle revision rather than silently losing another writer's work.
- **US-005:** As a querying product, I receive relevant answers constrained by filters, context limits, deadlines, and verifiable citations.
- **US-006:** As an integration author, I can fetch external data into private raw evidence and submit normalized sources without importing connector credentials/runtime into SDK core.
- **US-007:** As a package consumer, I can install a version whose npm metadata, git tag, docs, generated types, and release evidence agree.

## Functional Requirements

### Core integrity and release

- **FR-001:** Every BundleStore operation MUST normalize and validate a bundle-relative path; absolute paths, traversal, empty path segments that escape the root, and platform-specific traversal MUST fail before I/O.
- **FR-002:** Export MUST validate every persisted path and MUST never write outside the destination, including corrupted database rows and symlink-mediated filesystem escapes.
- **FR-003:** `sdk/package.json` MUST own one explicit non-Postgres test corpus (the same named test files as default `npm test`, never the `test/*.test.js` glob) and a coverage script that builds then runs c8 over that corpus with source-map attribution, `--check-coverage --lines 90`. `just test-coverage` and one blocking CI job MUST invoke that script; `cd sdk && npm run test:pg` remains a separate explicit gate.
- **FR-004:** Documentation, package version, git tag, release mechanism, and npm availability MUST state the same truth. The repository MUST either implement changesets or remove that claim and document the actual release path.
- **FR-005:** Application code MUST depend only on domain ports. Default adapter wiring MUST move to a composition root/factory, and ESLint MUST enforce the documented boundary.
- **FR-006:** `KnowledgeBaseOptions.metadata` MUST either gain defined behavior and tests or be removed in the same clean cutover.

### Source lifecycle

- **FR-007:** A normalized source MUST have stable source identity, source scope, public resource/provenance, content hash, and observed timestamp; secret-bearing query values MUST remain redacted.
- **FR-008:** Re-ingesting identical content MUST return `skipped` and MUST NOT rewrite the source, append log noise, increment revision, or rebuild the index.
- **FR-009:** `syncSources()` MUST reconcile the complete caller-declared scope: create new sources, update changed sources, skip unchanged sources, and remove previously managed sources absent from the new snapshot.
- **FR-010:** Source removal MUST delete the source document and mark dependent concepts stale through explicit metadata/warnings; it MUST NOT silently delete derived concepts.
- **FR-011:** Direct source/concept removal MUST be public, path-safe, auditable, index-aware, and represented in `ChangeSet.deleted`.
- **FR-012:** Synchronization MUST preserve expected per-source failures without aborting independent valid sources.
- **FR-013:** Source provenance and derivation links MUST be queryable through public read APIs without requiring direct store access.

### Revision and indexing consistency

- **FR-014:** Every canonical Bundle state MUST expose a monotonically changing opaque `revision`; mutations MAY accept `expectedRevision` and MUST reject mismatches with a typed conflict error before writes.
- **FR-015:** A mutation commit MUST atomically advance canonical documents, audit record, and Bundle revision. Index publication occurs after that commit against the committed revision; until publication succeeds, the Bundle is explicitly `indexPending` and search MUST rebuild, serve the previous generation only under an explicit stale-read policy, or fail with a typed stale-index result. The SDK does not promise rollback of an already committed canonical mutation.
- **FR-016:** Search MUST detect an absent or stale active index relative to the current Bundle revision and rebuild or fail according to an explicit caller policy; it MUST NOT silently query a known-stale index.
- **FR-017:** `SearchAdapter` MUST evolve from `index/search/exists` to a revision-aware publication contract that stages a complete generation, activates it only after successful staging, exposes its active revision, and preserves the previous generation on failure. BigQuery owns the generation column/active-pointer schema; local search owns revision-stamped index artifacts. Delete-then-insert availability windows are forbidden.
- **FR-018:** Filesystem, SQLite, and Postgres stores MUST pass the same SDK-managed revision/conflict conformance suite. External filesystem edits MUST be detected by a content snapshot before search/mutation; direct out-of-band SQL changes are outside the supported write contract unless a store implementation installs an explicit trigger/revision mechanism.

### Reviewable wiki maintenance

- **FR-019:** Maintenance MUST be a separate application service (`WikiMaintainer` or equivalent), not a second Bundle owner and not shell access hidden inside `KnowledgeBase`.
- **FR-020:** `plan()` MUST produce a serializable `MaintenancePlan` containing base revision, evidence paths, proposed creates/updates/skips/stale resolutions, reasons, and policy limits without mutating the Bundle.
- **FR-021:** `apply()` MUST require the plan's base revision, validate all cited evidence, route writes through guarded SDK operations, reindex consistently, validate the result, and return an auditable outcome.
- **FR-022:** Init and update modes MUST be distinct. Update mode MUST support surgical changes, no-op, canonical concept ownership, impact limits, and preservation of accurate existing content.
- **FR-023:** LLM output MUST be advisory structured data. Deterministic code MUST enforce paths, citations, protected content, revision, and policy budgets.
- **FR-024:** Maintenance policy MUST remain domain-neutral. Enterprise/product/policy templates MAY be caller-supplied; OpenWiki personal-memory categories MUST NOT become closed SDK enums.
- **FR-025:** Plans and applied examples MUST be reproducible with fixture sources and fake providers; no live provider is required for acceptance.

### Retrieval and runtime control

- **FR-026:** Search/query MUST support optional filters for type, tags, source scope, and caller-supplied metadata while preserving backend compatibility.
- **FR-027:** Query context MUST have explicit document and content/token budgets; truncation/selection MUST be deterministic and exposed in the answer metadata.
- **FR-028:** LLM requests MUST support cancellation/deadline, output budget, and caller correlation metadata without persisting secrets.
- **FR-029:** Optional query decomposition and reranking MUST use the SearchAdapter seam, deduplicate retained documents, and filter final citations against only the final retained set.
- **FR-030:** Existing deterministic methods MUST continue to work without an LLM provider.

### Connector boundary

- **FR-031:** Connector support MUST live outside core as an optional package or consumer-owned implementation.
- **FR-032:** A connector run MUST return normalized source inputs plus cursor/status/warnings and MAY retain private raw evidence separately; raw evidence MUST NOT automatically become canonical OKF content.
- **FR-033:** SDK core MUST accept normalized source batches without knowing OAuth, MCP, scheduler, or vendor-client details.
- **FR-034:** Read-only MCP or external-tool integrations MUST require explicit allowlists/annotations; tool names or descriptions alone are not an authorization boundary.

## Acceptance Criteria

- **AC-001:** Traversal attempts against every exported store operation and export path fail without touching files outside the approved root/destination.
- **AC-002:** The canonical coverage command exits 0 only at >=90% line coverage, runs in CI, and does not require Postgres; a deliberate uncovered regression makes it fail.
- **AC-003:** `npm pack` installed in an isolated consumer completes create → sync → maintain-plan/apply with fake provider → search/query citation check → validate/export. Registry publication is a separate human-authorized release gate, not a prerequisite for tarball acceptance.
- **AC-004:** Syncing the same snapshot twice produces no writes on the second run; changing one source updates only that source and affected indexes/audit state.
- **AC-005:** Removing a source from a managed scope deletes it, marks dependent concepts stale, removes it from active retrieval, and never deletes derived concepts implicitly.
- **AC-006:** Two mutations using one expected revision cannot both commit; the loser receives a typed conflict with the current revision.
- **AC-007:** Filesystem manual/git-style content changes are detected by snapshot mismatch and invalidate the old index or cause explicit stale-index failure before search results are returned; SDK-managed SQLite/Postgres writes provide equivalent behavior through revision checks.
- **AC-008:** `SearchAdapter.activeRevision()` never reports a staged-but-incomplete generation; a failed BigQuery/local index stage leaves the previous generation active, and successful activation changes the active revision in one adapter-owned operation.
- **AC-009:** `plan()` is side-effect free and byte-stable for the same Bundle snapshot, policy, and fake-provider response.
- **AC-010:** `apply()` rejects a plan after Bundle revision changes and rejects fabricated/nonexistent evidence citations.
- **AC-011:** Update maintenance may return a true no-op and cannot exceed the configured change budget.
- **AC-012:** Filtered query excludes documents outside requested type/tag/scope/metadata filters and cannot cite them.
- **AC-013:** Cancellation/deadline reaches the provider boundary and produces a typed, non-partial failure.
- **AC-014:** Core package dependency graph contains no OpenWiki CLI, DeepAgents, LangChain, React/Ink, OAuth, telemetry, or scheduler runtime.
- **AC-015:** README, active PRD status, package metadata, generated declarations, release notes, and npm installation instructions agree.

## Edge Cases / Failure Handling

- Invalid/corrupted persisted paths: fail closed and report the offending logical path; never normalize it into a different valid document.
- Symlink under filesystem Bundle or export destination: reject any resolved path outside the approved real root.
- Empty sync scope: requires explicit `completeSnapshot: true`; otherwise it is a no-op to prevent accidental mass deletion.
- Partial connector failure: retain prior source for failed items and report failure; do not infer deletion from failed discovery.
- Source identity collision: retain distinct documents using stable identity suffixes and report a warning.
- Removed then restored source: restore the stable identity when provenance matches and allow maintenance to clear stale markers after evidence review.
- Revision conflict: no partial write; caller must re-read, re-plan, or retry with explicit policy.
- Index build failure: previous active generation remains readable; mutation result reports degraded indexing state.
- Invalid LLM JSON: bounded provider parsing failure, no plan/application writes.
- Maintenance budget exceeded: plan is rejected before apply, not silently truncated.
- Query with no retained documents: return a grounded empty/no-answer result or documented provider-independent outcome; do not ask the LLM to invent an answer.
- Unauthorized metadata filter: authorization is caller-owned, but the SDK must apply the supplied filter exactly and expose retained paths.

## Constraints

- Bundle, citation, frontmatter openness, ChangeSet, deterministic/LLM separation, and critical-path review invariants in `AGENTS.md` and `CONTEXT.md` remain binding.
- New production behavior follows TDD through public SDK or adapter conformance seams.
- PRs should remain <=400 changed lines unless explicitly exempted; implement issue slices separately.
- New dependencies require license and necessity review; prefer standard library and existing dependencies.
- Generated `dist/` changes follow the repository's established build/commit policy and must match source.
- Auth, tenant authorization, encryption/key management, and raw-data retention policy remain embedding-application responsibilities.

## Out of Scope

Hosted SaaS; web dashboard; browser SDK; realtime collaboration; mandatory vector database; semantic graph visualization; automatic external publishing; OpenWiki CLI/TUI; live provider calls in default CI; connector credentials; production deployment.

# Execution Spec

## Goal

Deliver the upgrade as sealed vertical milestones: first make current evidence and boundaries trustworthy, then add lifecycle and consistency, then reviewable maintenance, then retrieval improvements and optional connectors.

## Scope

### In scope

Core integrity/release truth; source sync/remove/reconciliation; Bundle revision and index generations; reviewable maintenance plan/apply; filtered/bounded query; connector contract in an optional package only.

### Out of scope

Any capability listed under Product Non-goals or Out of Scope, plus implementation of an HTTP gateway.

## Relevant Context

- Public facade: `sdk/src/application/knowledge-base.ts`
- Contracts: `sdk/src/domain/types.ts`, `sdk/src/domain/errors.ts`
- Stores: `sdk/src/infrastructure/*-store.ts`, `filesystem.ts`
- Search: `local-search.ts`, `bigquery-search.ts`
- Safety: `okf-write-guards.ts`, `query-answer.ts`, `markdown.ts`
- Composition/export: `sdk/src/index.ts`
- Existing validation: `just check`, `just test-coverage`, `just test-guardrails`, `just pack-e2e`, `cd sdk && npm run test:pg`
- Active completed-core record: `docs/google-okf-distillation-prd.md`
- OpenWiki reference: `https://github.com/langchain-ai/openwiki.git` at `d4e94ab513ab13908c6b61346b23dc17bbd59b1f` (MIT); the local checkout is convenient research input only and MUST NOT become a runtime/build prerequisite.

## Terms / Assumptions

- **Bundle revision:** Opaque canonical-state token used for optimistic conflict detection.
- **Source scope:** Caller-owned namespace whose complete snapshot can be reconciled safely.
- **Normalized source:** Existing `ParserSourceInput` plus stable scope/identity/provenance observations.
- **Stale concept:** Derived concept whose evidence was removed or superseded; still present but excluded or downgraded according to explicit query policy.
- **Maintenance plan:** Serializable, side-effect-free proposal bound to one Bundle revision.
- **Active index generation:** Complete search projection published for one Bundle revision.

Public interface names above are target names. Before implementation of the first public API slice, a human reviewer must approve exact signatures, invariants, and error modes. Internal representation remains implementation-owned.

## Affected Surfaces

- **Code:** domain contracts/errors; KnowledgeBase lifecycle; composition factory; all BundleStores; search adapters; maintenance service; optional connector package.
- **Data/schema:** source frontmatter provenance/scope; `.llm-wiki` revision/index-generation state; SQLite/Postgres tables; optional remote index generation columns.
- **API:** `syncSources`, remove operations, revision-aware mutations, `WikiMaintainer.plan/apply`, query filters/budgets/runtime controls.
- **Tests:** store conformance, lifecycle E2E, concurrency, stale index, maintenance fixtures, query contracts, packaged consumer, Postgres integration.
- **Docs/ops:** CONTEXT vocabulary, README/SKILL accuracy, PRD statuses, release process, migration/release notes.

## Technical Direction

1. Qualify validators before feature work: fix source-map coverage attribution, explicit file selection, threshold enforcement, and CI wiring.
2. Introduce one shared bundle-path validator and require each store method/export path to call it; test symlink/encoded/platform traversal at the public store boundary.
3. Move every concrete default construction/fetch/parse dependency out of application code while preserving injected custom stores, parsers, search adapters, and providers. Keep `KnowledgeBase` orchestration port-only and export a default Node composition factory from infrastructure/package root; qualify the cutover with a negative import-boundary fixture and the existing custom-adapter public test.
4. Add deletion to the BundleStore contract and conformance suite before exposing reconciliation.
5. Treat sync as a declared complete snapshot per source scope. Discovery failure is not absence; only successful complete snapshots may delete missing sources.
6. Track derivation through explicit source paths/provenance. Removal marks dependent concepts stale; `WikiMaintainer` decides evidence-backed repair.
7. Use optimistic revision checks for public mutations. Filesystem may use a lock/revision file; databases use transactional compare-and-swap. Prove behavior, not identical internals.
8. Build indexes under a generation keyed to Bundle revision, then switch the active pointer. Search checks active revision before reading.
9. Keep maintenance plan/apply separate. Plan may call an LLM; apply is deterministic except for no provider calls, and all writes pass revision, citation, budget, and guarded-update checks.
10. Extend SearchOptions instead of introducing a parallel retrieval API. Backends that cannot honor a requested filter must fail clearly, not silently ignore it.
11. Add AbortSignal/deadline/budget fields to the provider port and propagate them through official adapters.
12. Keep connectors optional. Reuse OpenWiki patterns for cursor/status/private evidence only after adapting names, licensing attribution, and stricter read-only authorization.

## Validation Plan

- **VAL-001:** Store path confinement. Surface: public store contract. Evidence: red-first conformance tests for traversal/symlink/corrupted export rows, then all stores green.
- **VAL-002:** Trustworthy coverage. Surface: the named non-Postgres test corpus in `sdk/package.json`, `just test-coverage`, and a blocking CI coverage job. Evidence: no glob can select `postgres-*.test.js`; the coverage script builds, runs c8 with source-map attribution and `--check-coverage --lines 90`, exits 0 at threshold, and exits nonzero when qualification temporarily lowers executed coverage below 90%.
- **VAL-003:** Package truth. Surface: isolated consumer. Evidence: `npm pack` install and public workflow stdout; human-verified npm metadata when publication is authorized.
- **VAL-004:** Source no-op/sync/remove. Surface: KnowledgeBase public API. Evidence: filesystem and SQLite E2E ChangeSets, revision values, files, search results, and audit state.
- **VAL-005:** Conflict safety. Surface: mutation boundary. Evidence: concurrent filesystem/SQLite/Postgres tests proving one expected-revision winner.
- **VAL-006:** Index generation. Surface: search boundary. Evidence: stale/manual edit test and failed-generation test preserving previous results.
- **VAL-007:** Maintenance planning. Surface: WikiMaintainer public API. Evidence: fixture/fake-provider plan snapshot, zero writes during plan, stale-plan rejection, budget/citation failures.
- **VAL-008:** Enterprise flow. Surface: packaged SDK consumer. Evidence: create → sync company/product/policy sources → plan/apply → filtered query → citation check → remove source → stale repair → validate/export.
- **VAL-009:** Runtime control. Surface: LLMProvider contract. Evidence: cancellation/deadline/output-budget tests for fake, OpenAI, and Anthropic client boundaries.
- **VAL-010:** Optional connector boundary. Surface: package contract. Evidence: fake connector raw evidence → normalized batch → sync, with no connector dependencies in core.
- **VAL-011:** Full gates per slice. Evidence: `just check`, corrected `just test-coverage`, `just test-guardrails`; `cd sdk && npm run test:pg` where store behavior changes; critical paths flagged for human review.

## Risks / Open Questions

- **Human gate:** Approve exact breaking public interfaces (`BundleStore.delete`, revision-bearing results/options, sync and maintenance types).
- **Human gate:** Decide npm scope ownership, starting published version, and whether changesets is the actual release mechanism. Until authorized publication occurs, docs MUST say the package is installable only from a built tarball/workspace and MUST NOT claim registry availability.
- **Deferred:** Whether BigQuery and heavy parsers split into separate packages; do not block core lifecycle work.
- **Deferred:** Connector package topology. This repository remains single-package during this mission; Issue 15 defines a core-adjacent connector contract and fake integration first. Creating a separately versioned package requires a later workspace/release ADR and human approval.
- Filesystem cannot provide database-level transactions against arbitrary external editors; revision/hash detection and documented cooperative locking are the minimum supported guarantee.
- Stale marking can over-propagate if derivation metadata is incomplete; migration must treat unknown provenance conservatively.
- Query filters may require adapter capability reporting to prevent silent partial support.

## Mission Handoff

**Suggested milestones:** M0 trustworthy foundation; M1 source lifecycle; M2 revisions/index generations; M3 maintenance plan/apply; M4 retrieval/runtime controls; M5 optional connector package.

**Required evidence:** Raw command exit codes and pass counts; public-boundary behavioral tests; packaged consumer output; Postgres evidence when touched; coverage threshold output; diff self-review; human approval for critical paths/public interfaces/release.

**Human gates:** Public API approval before M1; critical-path review on domain types, package exports, filesystem, query, and provider changes; npm/release authorization before publication; no production deployment is included.

# Vertical Issue Slices

## Issue 1: Enforce Bundle path confinement

**Type:** AFK
**Blocked by:** None
**Covers:** US-001

Build one shared path invariant used by every store read/write/delete/export operation, including symlink and corrupted-row cases. Prove no outside file is touched.

**Acceptance:** AC-001.
**Validation:** Store conformance tests + `just check`; evidence includes outside sentinel unchanged.
**Notes:** Critical filesystem path; human white-box review required.

## Issue 2: Make coverage and test tiers truthful

**Type:** AFK
**Blocked by:** None
**Covers:** US-007

Define one named non-Postgres corpus in `sdk/package.json`, reuse it for default tests and c8 coverage, prohibit `test/*.test.js` from coverage, add source-map attribution plus `--check-coverage --lines 90`, and keep Postgres E2E separate. Wire CI to that exact coverage script.

**Acceptance:** AC-002.
**Validation:** corrected `just test-coverage`, known-fault qualification, CI config review, `just test-guardrails`.

## Issue 3: Correct the application composition boundary

**Type:** HITL
**Blocked by:** None
**Covers:** US-007

Move all default filesystem/search/parser/URL/Markdown construction out of `application/`, preserve every custom-adapter injection path, remove or define `KnowledgeBaseOptions.metadata`, and make ESLint reject any application-to-infrastructure import.

**Acceptance:** Application imports domain ports only; existing default create/open behavior and custom injection behavior remain observable through public tests; AC-014.
**Validation:** ESLint negative fixture, default packaged workflow, custom-adapter regression test, `just check`.
**Human decision:** Public Node composition/factory interface and metadata clean cutover.

## Issue 4: Align planning, package, and release documentation

**Type:** HITL
**Blocked by:** None
**Covers:** US-007

Mark historical PRDs, correct README/SKILL claims, align package/tag/version documentation, and either configure the approved release mechanism or state that registry publication is not yet available. This slice does not publish externally.

**Acceptance:** AC-015 with truthful unpublished/install-from-tarball instructions; no document claims unavailable XLSX, CLI, npm, or changesets behavior.
**Validation:** Documentation/package comparison, `npm pack --dry-run`, link/command review.
**Human decision:** npm ownership, starting published version, and actual release mechanism.

## Issue 5: Skip byte-identical source updates

**Type:** AFK
**Blocked by:** Issues 1 and 3
**Covers:** US-002

Use existing content hashes so unchanged ingest/update returns `skipped` with no log, revision, file, or index churn.

**Acceptance:** AC-004 unchanged case.
**Validation:** Public KnowledgeBase E2E comparing bytes, audit, revision, and index calls.

## Issue 6: Remove sources safely and mark derivations stale

**Type:** HITL
**Blocked by:** Issue 5
**Covers:** US-002

Add store deletion and public source removal. Remove from retrieval, preserve derived concepts, and mark known dependents stale.

**Acceptance:** AC-005.
**Validation:** Store conformance + filesystem/SQLite E2E + Postgres E2E.
**Human decision:** Exact removal/stale public contract.

## Issue 7: Reconcile a complete source scope

**Type:** AFK
**Blocked by:** Issue 6
**Covers:** US-002, US-006

Implement `syncSources()` complete-snapshot semantics with scope, partial failures, mass-delete guard, and deterministic ChangeSet.

**Acceptance:** AC-004 and AC-005 for add/change/no-op/remove/empty/partial-discovery scenarios.
**Validation:** Public filesystem/SQLite workflow and Postgres integration when store contracts change.

## Issue 8: Reject conflicting Bundle mutations

**Type:** HITL
**Blocked by:** Issue 7
**Covers:** US-004

Expose Bundle revision and expected-revision mutation semantics. Atomically commit canonical documents, audit record, and revision; report `indexPending` until the committed revision is indexed.

**Acceptance:** AC-006 plus FR-015 canonical commit semantics.
**Validation:** Filesystem/SQLite/Postgres conflict tests and recovery from injected post-commit index failure.
**Human decision:** Exact revision/result API and cooperative filesystem locking contract.

## Issue 9: Publish revision-bound index generations

**Type:** HITL
**Blocked by:** Issue 8
**Covers:** US-004, US-005

Approve and implement the revision-aware SearchAdapter publication contract, then migrate MiniSearch and BigQuery to staged complete generations and active-revision switching.

**Acceptance:** AC-007 and AC-008.
**Validation:** Filesystem snapshot mismatch, SQLite/Postgres SDK revision, failed stage, activation, previous-generation recovery, and BigQuery fake-client tests.
**Human decision:** Exact SearchAdapter generation/capability interface and BigQuery active-pointer ownership.

## Issue 10: Produce side-effect-free maintenance plans

**Type:** HITL
**Blocked by:** Issue 9
**Covers:** US-003

Add domain-neutral `WikiMaintainer.plan()` for init/update with evidence, reasons, no-op, canonical ownership, and change budget.

**Acceptance:** AC-009 and AC-011.
**Validation:** Fake-provider fixture plan, byte-stability, and zero Bundle mutations.
**Human decision:** Maintenance public interface and policy defaults.

## Issue 11: Apply maintenance plans through SDK guards

**Type:** AFK
**Blocked by:** Issue 10
**Covers:** US-003, US-004

Implement revision-bound deterministic apply, evidence/citation validation, guarded writes, validation, index publication, and auditable result.

**Acceptance:** AC-010 and AC-011.
**Validation:** Successful apply, stale plan, fabricated evidence, budget overflow, partial guard rejection, and no-op.

## Issue 12: Add filtered and bounded query

**Type:** HITL
**Blocked by:** Issue 9
**Covers:** US-005

Extend search/query with type/tag/scope/metadata filters, deterministic context budget, explicit retained/truncated metadata, and adapter capability errors.

**Acceptance:** AC-012.
**Validation:** MiniSearch and BigQuery contract tests plus citation-negative tests.
**Human decision:** Filter and capability/error contract.

## Issue 13: Add cancellation, deadline, and model budgets

**Type:** AFK
**Blocked by:** Issues 10 and 12
**Covers:** US-005

Propagate runtime controls through `LLMRequest`, query, synthesis, maintenance planning, and official providers.

**Acceptance:** AC-013.
**Validation:** Fake/official-client boundary tests proving cancellation and no partial writes.

## Issue 14: Add optional decomposition and reranking

**Type:** AFK
**Blocked by:** Issues 11–13
**Covers:** US-005

Implement backend-neutral multi-intent search, deduplication, reranking, and final retained-set citation enforcement as opt-in behavior.

**Acceptance:** Final citations only from final retained paths; unchanged default query remains compatible.
**Validation:** Fake SearchAdapter with decoy/cross-intent results and deterministic reranker.

## Issue 15: Prove the consumer-owned connector boundary

**Type:** AFK
**Blocked by:** Issue 7
**Covers:** US-006

Without creating a new package, add a repository fixture/example in which a fake external connector returns cursor/status/warnings and normalized source inputs, retains raw evidence outside the Bundle, and calls `syncSources()`. Record OpenWiki attribution only if code/text is substantially reused.

**Acceptance:** FR-031–FR-034 and AC-014; core receives no connector/vendor/auth dependencies.
**Validation:** Fake connector → normalized sources → sync E2E and package dependency assertion.
**Notes:** A separately versioned `@llm-wiki/connectors` package is deferred until package topology/release decisions are approved.

## Issue 16: Seal the enterprise packaged-consumer workflow

**Type:** AFK
**Blocked by:** Issues 11–13
**Covers:** US-002, US-003, US-004, US-005, US-007

Extend packaged E2E through company/product/policy sync, maintenance plan/apply, filtered query, citation check, source removal/stale repair, validate, and export.

**Acceptance:** AC-003, AC-004, AC-005, AC-010, AC-012, and AC-013.
**Validation:** Isolated tarball consumer stdout plus `just check`, corrected `just test-coverage`, and `just test-guardrails`.

## Issue 17: Publish an authorized registry release

**Type:** HITL
**Blocked by:** Issues 4 and 16
**Covers:** US-007

Using the approved release mechanism and credentials, publish the authorized version and verify registry installation. This issue changes shared external state and is never implied by implementation completion.

**Acceptance:** Registry metadata, git tag, package version, release notes, tarball contents, and README install command agree.
**Validation:** Human-authorized `npm view`/clean install evidence and passing packaged consumer workflow.
**Human decision/action:** npm scope ownership, version, release approval, and publish execution.

## Slice Granularity Check

**Granularity:** Right-sized
**Reason:** Each slice proves one public contract or user-visible SDK behavior and has one dominant verification seam. Foundation slices are independently mergeable; lifecycle, consistency, maintenance, and query slices express real dependencies.
**Adjustments:** Architecture/API cutover (Issue 3), release truth (Issue 4), registry publication (Issue 17), revision commit (Issue 8), index generation (Issue 9), and maintenance plan/apply (Issues 10–11) stay separate because each has a distinct proof and human gate. Connector package creation is deferred; Issue 15 proves only the consumer-owned boundary in the existing single-package repository.

## Readiness

**Readiness:** Local implementation complete
**Reason:** Issues 1–16 have local implementation and passing fast-gate evidence. Issue 4 documents the unpublished workspace/tarball workflow truthfully; Issue 17 remains an intentionally separate shared-state operation requiring npm scope, version, credential, tag, release-note, and publish authorization. The environment-dependent PostgreSQL integration suite has also passed in the current local validation session.
**Next:** Obtain explicit authorization before performing Issue 17 registry publication. Until then, consume the SDK through the verified workspace or `npm pack` tarball workflow.
