import { resolve } from "node:path";
import type {
  BundleDocument,
  BundleSnapshot,
  BundleStore,
  ChangeSet,
  ConceptDocument,
  ConceptEvidence,
  CrawlOptions,
  ExportOptions,
  IngestManyOptions,
  IngestOptions,
  KnowledgeBaseDependencies,
  ListConceptOptions,
  ListSourceOptions,
  LLMProvider,
  QueryAnswer,
  QueryOptions,
  RemoveDocumentOptions,
  SearchAdapter,
  SearchOptions,
  SearchResult,
  SourceDependent,
  SourceImpactReport,
  SourceParser,
  StatusReport,
  SynthesizeOptions,
  SyncSourcesOptions,
  ValidationReport,
  WikiEvaluationOptions,
  WikiMaintainer,
  WikiQualityReport,
  WriteConceptOptions,
  WriteIndexOptions,
} from "../domain/types.js";
import { ConfigurationError, errorMessage, RevisionConflictError, SearchCapabilityError } from "../domain/errors.js";
import {
  extractSourceDependencies,
  parseMarkdown,
  serializeMarkdown,
  titleFromPath,
  toOkfFrontmatter,
} from "../domain/markdown.js";
import { collectGuardedUpdateFailures, mergeWriteConceptFrontmatter } from "./okf-write-guards.js";
import { buildProgressiveIndexFiles, reconcileCatalog } from "./index-catalog.js";
import { validateBundleSnapshot } from "./validation.js";
import { evaluateWikiSnapshot } from "./wiki-evaluation.js";
import {
  changeFailure,
  conceptsFromSynthesis,
  emptyChangeSet,
  extractSitemapLocations,
  incompleteSnapshotWarning,
  sourceIdentity,
  synthesisSystemContent,
  toParserInput,
} from "./helpers.js";
import {
  changeSetLines,
  documentAt,
  documentOutputPath,
  hasDocument,
  initialIndex,
  publishSnapshot,
  readConcepts,
  safeLogValue,
} from "./bundle-documents.js";
import { prepareSourceWriteFromSnapshot, reviewWritesForSources, staleWritesForSource } from "./source-lifecycle.js";
import { planSourceSync, sourceSyncPrecondition } from "./sync-sources.js";
import { collectSynthesisWrites } from "./synthesis.js";
import { generateWithRuntime } from "./llm-runtime.js";
import { queryAnswer, queryContext, queryMessages, requiredFilterCapabilities } from "./query-workflow.js";
import { retrieveForQuery, searchBundle, type SearchExecution } from "./retrieval.js";
import { DefaultWikiMaintainer } from "./wiki-maintainer.js";
import type { SourceWriteOptions } from "./helpers.js";

const DEFAULT_SYNTHESIS_PROMPT =
  'Generate OKF concept documents as JSON. Return {"concepts":[{"path":"concepts/name.md","title":"...","description":"...","tags":["..."],"body":"...","sourcePaths":["sources/name.md"]}]} only.';

function readSnapshotDocument(snapshot: BundleSnapshot, path: string): string {
  const document = documentAt(snapshot, path);
  if (document === undefined) throw new ConfigurationError(`Bundle document is unavailable: '${path}'.`);
  return document.content;
}

function sourceDependents(snapshot: BundleSnapshot, sourcePath: string): SourceDependent[] {
  return readConcepts(snapshot)
    .filter((concept) => concept.frontmatter.type !== "Source Document")
    .flatMap((concept) => {
      const dependency = extractSourceDependencies(concept.path, concept.frontmatter, concept.body).find(
        (entry) => entry.path === sourcePath,
      );
      return dependency === undefined
        ? []
        : [
            {
              conceptPath: concept.path,
              relations: dependency.relations,
              stale: concept.frontmatter.stale === "true",
              reviewRequired: concept.frontmatter.review_required === "true",
            },
          ];
    })
    .sort((left, right) => left.conceptPath.localeCompare(right.conceptPath));
}

export class KnowledgeBase {
  private constructor(
    private readonly llm: LLMProvider | undefined,
    private readonly parser: SourceParser,
    private readonly searchAdapter: SearchAdapter,
    private readonly store: BundleStore,
  ) {}

  static async create(dependencies: KnowledgeBaseDependencies): Promise<KnowledgeBase> {
    await dependencies.store.init();
    const snapshot = await dependencies.store.snapshot();
    const writes: BundleDocument[] = [];
    if (!hasDocument(snapshot, "index.md")) {
      writes.push({ path: "index.md", content: initialIndex() });
    }
    if (!hasDocument(snapshot, "log.md")) {
      writes.push({ path: "log.md", content: "# Bundle Update Log\n" });
    }
    if (writes.length > 0) {
      const commit = await dependencies.store.commit({ expectedRevision: snapshot.revision, writes, deletes: [] });
      try {
        await publishSnapshot(dependencies.store, dependencies.search, commit.revision);
      } catch {
        // The canonical initialization is durable; the pending revision is retried by search().
      }
    }
    return KnowledgeBase.fromDependencies(dependencies);
  }

  static async open(dependencies: KnowledgeBaseDependencies): Promise<KnowledgeBase> {
    if (!(await dependencies.store.exists("index.md"))) {
      throw new ConfigurationError(`Bundle root does not exist: ${dependencies.store.root}`);
    }
    return KnowledgeBase.fromDependencies(dependencies);
  }

  private static fromDependencies(dependencies: KnowledgeBaseDependencies): KnowledgeBase {
    return new KnowledgeBase(dependencies.llm, dependencies.parser, dependencies.search, dependencies.store);
  }

  maintainer(): WikiMaintainer {
    return new DefaultWikiMaintainer(this.store, this.searchAdapter, this.llm);
  }

  async ingest(options: IngestOptions): Promise<ChangeSet> {
    return await this.writeSource(options, "ingest");
  }

  async ingestMany(options: IngestManyOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("ingest");
    const snapshot = await this.store.snapshot();
    if (!this.matchesExpectedRevision(snapshot, options.expectedRevision, changeSet)) return changeSet;
    if (options.paths.length === 0) {
      changeSet.warnings.push({
        path: "ingestMany",
        code: "empty_paths",
        message: "ingestMany received an empty paths array; no files were ingested.",
      });
      return changeSet;
    }
    const seen = new Set<string>();
    const writes: BundleDocument[] = [];
    const changedSourcePaths: string[] = [];
    const pendingPaths = new Set<string>();
    for (const path of options.paths) {
      const input = toParserInput(path);
      const identity = sourceIdentity(input);
      if (seen.has(identity)) continue;
      seen.add(identity);
      const prepared = await prepareSourceWriteFromSnapshot(
        this.parser,
        snapshot,
        { path },
        undefined,
        undefined,
        changeSet,
        pendingPaths,
      );
      if (prepared === undefined) continue;
      if (prepared.document === undefined) {
        changeSet.skipped.push(prepared.outputPath);
      } else {
        writes.push({ path: prepared.outputPath, content: prepared.document });
        if (prepared.materialChanged) changedSourcePaths.push(prepared.outputPath);
        pendingPaths.add(prepared.outputPath);
        (hasDocument(snapshot, prepared.outputPath) ? changeSet.updated : changeSet.created).push(prepared.outputPath);
      }
    }
    writes.push(...reviewWritesForSources(snapshot, changedSourcePaths, changeSet));
    await this.commitChangeSet(snapshot, writes, [], changeSet, "ingest", changeSetLines(changeSet));
    return changeSet;
  }

  async update(options: IngestOptions): Promise<ChangeSet> {
    return await this.writeSource(options, "update");
  }

  async crawl(options: CrawlOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("crawl");
    let sitemapUrl: URL;
    try {
      sitemapUrl = new URL(options.sitemapUrl);
      if (this.parser.read === undefined) throw new ConfigurationError("Source parser does not support crawl().");
      const content = await this.parser.read({ kind: "url", url: sitemapUrl.toString(), title: "Sitemap" });
      const limit = options.limit ?? Number.POSITIVE_INFINITY;
      const paths = extractSitemapLocations(content)
        .filter((url) => new URL(url).origin === sitemapUrl.origin)
        .slice(0, limit);
      for (const path of paths) {
        this.mergeChangeSet(changeSet, await this.ingest({ path }));
      }
      for (const url of extractSitemapLocations(content).filter((url) => new URL(url).origin !== sitemapUrl.origin)) {
        changeSet.skipped.push(url);
      }
    } catch (error) {
      changeSet.failed.push(changeFailure(options.sitemapUrl, error));
    }
    return changeSet;
  }

  async syncSources(options: SyncSourcesOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("syncSources");
    const snapshot = await this.store.snapshot();
    if (!this.matchesExpectedRevision(snapshot, options.expectedRevision, changeSet)) return changeSet;
    const scope = sourceSyncPrecondition(options, changeSet);
    if (scope === undefined) return changeSet;
    if (!options.completeSnapshot) {
      changeSet.warnings.push(incompleteSnapshotWarning(scope));
      return changeSet;
    }
    const plan = await planSourceSync(this.parser, snapshot, options, scope, changeSet);
    if (plan === undefined) return changeSet;
    await this.commitChangeSet(snapshot, plan.writes, plan.deletes, changeSet, "syncSources", [
      `Scope: ${safeLogValue(scope)}`,
      ...changeSetLines(changeSet),
    ]);
    return changeSet;
  }

  async removeSource(options: RemoveDocumentOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("removeSource");
    const removal = await this.removalTarget(options, "sources", changeSet);
    if (removal === undefined) return changeSet;
    const writes = staleWritesForSource(removal.snapshot, removal.path, changeSet);
    await this.commitChangeSet(
      removal.snapshot,
      writes,
      [removal.path],
      changeSet,
      "removeSource",
      changeSetLines(changeSet),
    );
    return changeSet;
  }

  async removeConcept(options: RemoveDocumentOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("removeConcept");
    const removal = await this.removalTarget(options, "concepts", changeSet);
    if (removal === undefined) return changeSet;
    await this.commitChangeSet(
      removal.snapshot,
      [],
      [removal.path],
      changeSet,
      "removeConcept",
      changeSetLines(changeSet),
    );
    return changeSet;
  }

  private async removalTarget(
    options: RemoveDocumentOptions,
    directory: "sources" | "concepts",
    changeSet: ChangeSet,
  ): Promise<{ snapshot: BundleSnapshot; path: string } | undefined> {
    const snapshot = await this.store.snapshot();
    if (!this.matchesExpectedRevision(snapshot, options.expectedRevision, changeSet)) return undefined;
    const path = documentOutputPath(options.path, directory);
    if (path === undefined) {
      changeSet.failed.push({
        path: options.path,
        code: "invalid_document_path",
        error: `${directory === "sources" ? "Source" : "Concept"} path must be canonical ${directory}/*.md.`,
      });
      return undefined;
    }
    const document = documentAt(snapshot, path);
    if (document === undefined) {
      changeSet.skipped.push(path);
      return undefined;
    }
    if (!this.isExpectedDocumentType(directory, document.content)) {
      changeSet.failed.push({
        path,
        code: "document_type_mismatch",
        error: `Expected a ${directory === "sources" ? "source" : "concept"} document at '${path}'.`,
      });
      return undefined;
    }
    changeSet.deleted.push(path);
    return { snapshot, path };
  }

  private isExpectedDocumentType(directory: "sources" | "concepts", content: string): boolean {
    const type = parseMarkdown(content).frontmatter.type;
    return directory === "sources"
      ? type === "Source Document"
      : typeof type === "string" && type.trim() !== "" && type !== "Source Document";
  }

  async writeConcept(options: WriteConceptOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("writeConcept");
    const snapshot = await this.store.snapshot();
    if (!this.matchesExpectedRevision(snapshot, options.expectedRevision, changeSet)) return changeSet;
    const path = documentOutputPath(options.path, "concepts");
    if (path === undefined) {
      changeSet.failed.push({
        path: options.path,
        code: "invalid_document_path",
        error: "Concept path must be canonical concepts/*.md.",
      });
      return changeSet;
    }
    const existing = documentAt(snapshot, path);
    const existingDocument = existing === undefined ? undefined : parseMarkdown(existing.content);
    const frontmatter = mergeWriteConceptFrontmatter(
      existingDocument === undefined
        ? { type: options.type ?? "Concept" }
        : toOkfFrontmatter(existingDocument.frontmatter),
      options,
      new Date().toISOString(),
    );
    const failures =
      options.guardedUpdate === true && existingDocument !== undefined
        ? collectGuardedUpdateFailures(
            existingDocument.frontmatter,
            existingDocument.body,
            frontmatter,
            options.body,
            options,
          )
        : [];
    if (failures.length > 0) {
      changeSet.failed.push({
        path,
        code: "guarded_update_rejected",
        error: `Guarded update rejected: ${failures.join("; ")}.`,
      });
      return changeSet;
    }
    const document = serializeMarkdown(frontmatter, options.body);
    (existing === undefined ? changeSet.created : changeSet.updated).push(path);
    await this.commitChangeSet(
      snapshot,
      [{ path, content: document }],
      [],
      changeSet,
      "writeConcept",
      changeSetLines(changeSet),
    );
    return changeSet;
  }

  async writeIndex(options: WriteIndexOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("writeIndex");
    const snapshot = await this.store.snapshot();
    if (!this.matchesExpectedRevision(snapshot, options.expectedRevision, changeSet)) return changeSet;
    const entries = readConcepts(snapshot).map((document) => ({
      path: document.path,
      title:
        typeof document.frontmatter.title === "string" && document.frontmatter.title.trim() !== ""
          ? document.frontmatter.title
          : titleFromPath(document.path),
      type: document.frontmatter.type,
    }));
    const reconciliation = reconcileCatalog(snapshot.documents, buildProgressiveIndexFiles(entries, options));
    const writes = reconciliation.writes;
    changeSet.created.push(...writes.filter((write) => !hasDocument(snapshot, write.path)).map((write) => write.path));
    changeSet.updated.push(...writes.filter((write) => hasDocument(snapshot, write.path)).map((write) => write.path));
    changeSet.deleted.push(...reconciliation.deletes);
    changeSet.warnings.push(
      ...reconciliation.conflicts.map((path) => ({
        path,
        code: "unowned_catalog_conflict",
        message: `Catalog index '${path}' is unowned and was not overwritten.`,
      })),
    );
    await this.commitChangeSet(
      snapshot,
      writes,
      reconciliation.deletes,
      changeSet,
      "writeIndex",
      changeSetLines(changeSet),
    );
    return changeSet;
  }

  async synthesize(options: SynthesizeOptions): Promise<ChangeSet> {
    if (this.llm === undefined) throw new ConfigurationError("LLM provider is required for synthesize().");
    const changeSet = emptyChangeSet("synthesize");
    const snapshot = await this.store.snapshot();
    if (!this.matchesExpectedRevision(snapshot, options.expectedRevision, changeSet)) return changeSet;
    const search = await this.searchExecution(options.query, { limit: (options.limit ?? 5) * 3 });
    if (search.snapshot.revision !== snapshot.revision) {
      changeSet.failed.push({
        path: "synthesize",
        code: "revision_conflict",
        error: new RevisionConflictError(snapshot.revision, search.snapshot.revision).message,
      });
      return changeSet;
    }
    const response = await this.synthesisResponse(options, this.llm, search);
    const writes = collectSynthesisWrites(snapshot, conceptsFromSynthesis(response.json ?? response.text), changeSet);
    await this.commitChangeSet(snapshot, writes, [], changeSet, "synthesize", [
      `Query: ${safeLogValue(options.query)}`,
      ...changeSetLines(changeSet),
    ]);
    return changeSet;
  }

  private async synthesisResponse(options: SynthesizeOptions, llm: LLMProvider, search: SearchExecution) {
    const retrieved = search.results.filter((result) => result.type === "Source Document").slice(0, options.limit ?? 5);
    const context = retrieved.map(
      (result) => `# ${result.path}\n${readSnapshotDocument(search.snapshot, result.path)}`,
    );
    return await generateWithRuntime(llm, {
      structuredOutput: { type: "json" },
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
      messages: [
        { role: "system", content: synthesisSystemContent(options, DEFAULT_SYNTHESIS_PROMPT) },
        {
          role: "user",
          content: `${options.instructions}\n\nUse only this bundle context:\n${context.join("\n\n---\n\n")}`,
        },
      ],
    });
  }

  async reindex(): Promise<ChangeSet> {
    const snapshot = await this.store.snapshot();
    const changeSet = emptyChangeSet("reindex");
    await publishSnapshot(this.store, this.searchAdapter, snapshot.revision);
    changeSet.updated.push(".llm-wiki/search/active.json");
    return changeSet;
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    this.assertSearchCapabilities(options);
    return (await this.searchExecution(query, options)).results;
  }

  private assertSearchCapabilities(options: SearchOptions): void {
    if (options.filters === undefined) return;
    const required = requiredFilterCapabilities(options.filters);
    const supported = new Set(this.searchAdapter.capabilities?.filters ?? []);
    const missing = required.filter((capability) => !supported.has(capability));
    if (missing.length > 0) throw new SearchCapabilityError(missing);
  }

  private async searchExecution(query: string, options: SearchOptions): Promise<SearchExecution> {
    return await searchBundle(this.store, this.searchAdapter, query, options);
  }

  async query(question: string, options: QueryOptions = {}): Promise<QueryAnswer> {
    if (this.llm === undefined) throw new ConfigurationError("LLM provider is required for query().");
    this.assertSearchCapabilities(options);
    const search = await retrieveForQuery(this.store, this.searchAdapter, question, options);
    const context = queryContext(search, options.context);
    if (context.paths.size === 0) {
      return {
        text: "",
        citations: [],
        retrieved: search.results,
        metadata: {
          status: "no_context",
          intents: search.intents,
          candidateCount: search.candidateCount,
          reranked: search.reranked,
          context: context.metadata,
          llmCalls: 0,
          ...(options.runtime?.correlationId === undefined ? {} : { correlationId: options.runtime.correlationId }),
        },
      };
    }
    const response = await generateWithRuntime(this.llm, {
      ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
      messages: queryMessages(question, context.content),
    });
    return queryAnswer(question, options, search, context, response);
  }

  async validate(): Promise<ValidationReport> {
    return validateBundleSnapshot(await this.store.snapshot());
  }

  async evaluate(options: WikiEvaluationOptions = {}): Promise<WikiQualityReport> {
    return evaluateWikiSnapshot(await this.store.snapshot(), options);
  }

  async status(): Promise<StatusReport> {
    const snapshot = await this.store.snapshot();
    const docs = readConcepts(snapshot);
    const sourceDocuments = docs.filter((document) => document.frontmatter.type === "Source Document").length;
    return {
      root: this.store.root,
      revision: snapshot.revision,
      concepts: docs.length - sourceDocuments,
      sourceDocuments,
      documents: docs.length,
      searchIndexExists: (await this.searchAdapter.activeRevision()) === snapshot.revision && !snapshot.indexPending,
    };
  }

  async listConcepts(options: ListConceptOptions = {}): Promise<ConceptDocument[]> {
    const docs = readConcepts(await this.store.snapshot());
    return options.type === undefined ? docs : docs.filter((document) => document.frontmatter.type === options.type);
  }

  async getConceptEvidence(path: string): Promise<ConceptEvidence | undefined> {
    const conceptPath = documentOutputPath(path, "concepts");
    if (conceptPath === undefined) return undefined;
    const concept = readConcepts(await this.store.snapshot()).find(
      (document) => document.path === conceptPath && document.frontmatter.type !== "Source Document",
    );
    if (concept === undefined) return undefined;
    return {
      conceptPath,
      sources: extractSourceDependencies(concept.path, concept.frontmatter, concept.body),
    };
  }

  async getSourceDependents(path: string): Promise<SourceDependent[]> {
    const sourcePath = documentOutputPath(path, "sources");
    const snapshot = await this.store.snapshot();
    const source = sourcePath === undefined ? undefined : documentAt(snapshot, sourcePath);
    if (source === undefined || parseMarkdown(source.content).frontmatter.type !== "Source Document") {
      throw new ConfigurationError(`Source path is unavailable: '${path}'.`);
    }
    return sourceDependents(snapshot, source.path);
  }

  async analyzeImpact(options: { sourcePaths: string[] }): Promise<SourceImpactReport> {
    const snapshot = await this.store.snapshot();
    const sourcePaths = [...new Set(options.sourcePaths)].sort((left, right) => left.localeCompare(right));
    for (const path of sourcePaths) {
      const sourcePath = documentOutputPath(path, "sources");
      const source = sourcePath === undefined ? undefined : documentAt(snapshot, sourcePath);
      if (source === undefined || parseMarkdown(source.content).frontmatter.type !== "Source Document") {
        throw new ConfigurationError(`Impact source path is unavailable: '${path}'.`);
      }
    }
    return {
      revision: snapshot.revision,
      sources: sourcePaths.map((path) => ({ path, dependents: sourceDependents(snapshot, path) })),
    };
  }

  async getSource(path: string): Promise<ConceptDocument | undefined> {
    const sourcePath = documentOutputPath(path, "sources");
    if (sourcePath === undefined) return undefined;
    const document = documentAt(await this.store.snapshot(), sourcePath);
    if (document === undefined) return undefined;
    const parsed = parseMarkdown(document.content);
    return parsed.frontmatter.type === "Source Document"
      ? { path: sourcePath, frontmatter: toOkfFrontmatter(parsed.frontmatter), body: parsed.body }
      : undefined;
  }

  async listSources(options: ListSourceOptions = {}): Promise<ConceptDocument[]> {
    return readConcepts(await this.store.snapshot()).filter(
      (document) =>
        document.path.startsWith("sources/") &&
        document.frontmatter.type === "Source Document" &&
        (options.scope === undefined || document.frontmatter.source_scope === options.scope),
    );
  }

  async export(options: ExportOptions): Promise<ChangeSet> {
    const changeSet = emptyChangeSet("export");
    try {
      changeSet.created.push(...(await this.store.exportTo(resolve(options.path), options.includeCache === true)));
    } catch (error) {
      if (error instanceof Error && error.message.includes("inside the bundle root")) {
        throw new ConfigurationError(error.message);
      }
      throw error;
    }
    return changeSet;
  }

  private async writeSource(
    options: IngestOptions,
    operation: "ingest" | "update",
    writeOptions?: SourceWriteOptions,
    existingPath?: string,
  ): Promise<ChangeSet> {
    const changeSet = emptyChangeSet(operation);
    const snapshot = await this.store.snapshot();
    if (!this.matchesExpectedRevision(snapshot, options.expectedRevision, changeSet)) return changeSet;
    const prepared = await prepareSourceWriteFromSnapshot(
      this.parser,
      snapshot,
      options,
      writeOptions,
      existingPath,
      changeSet,
    );
    if (prepared === undefined) return changeSet;
    if (prepared.document === undefined) {
      changeSet.skipped.push(prepared.outputPath);
      return changeSet;
    }
    (hasDocument(snapshot, prepared.outputPath) ? changeSet.updated : changeSet.created).push(prepared.outputPath);
    const writes = [
      { path: prepared.outputPath, content: prepared.document },
      ...reviewWritesForSources(snapshot, prepared.materialChanged ? [prepared.outputPath] : [], changeSet),
    ];
    await this.commitChangeSet(snapshot, writes, [], changeSet, operation, changeSetLines(changeSet));
    return changeSet;
  }

  private async commitChangeSet(
    snapshot: BundleSnapshot,
    writes: BundleDocument[],
    deletes: string[],
    changeSet: ChangeSet,
    operation: ChangeSet["operation"],
    lines: string[],
  ): Promise<void> {
    if (writes.length === 0 && deletes.length === 0) return;
    let result;
    try {
      result = await this.store.commit({
        expectedRevision: snapshot.revision,
        writes,
        deletes,
        audit: { operation, lines: lines.map(safeLogValue) },
      });
    } catch (error) {
      changeSet.failed.push({
        path: operation,
        code: error instanceof RevisionConflictError ? "revision_conflict" : "commit_failed",
        error: errorMessage(error),
      });
      changeSet.created = [];
      changeSet.updated = [];
      changeSet.deleted = [];
      changeSet.stale = [];
      changeSet.reviewRequired = [];
      return;
    }

    try {
      await publishSnapshot(this.store, this.searchAdapter, result.revision);
    } catch (error) {
      changeSet.warnings.push({ path: operation, code: "reindex_failed", message: errorMessage(error) });
    }
  }

  private matchesExpectedRevision(
    snapshot: BundleSnapshot,
    expectedRevision: string | undefined,
    changeSet: ChangeSet,
  ): boolean {
    if (expectedRevision === undefined || expectedRevision === snapshot.revision) return true;
    changeSet.failed.push({
      path: changeSet.operation,
      code: "revision_conflict",
      error: new RevisionConflictError(expectedRevision, snapshot.revision).message,
    });
    return false;
  }

  private mergeChangeSet(target: ChangeSet, source: ChangeSet): void {
    target.created.push(...source.created);
    target.updated.push(...source.updated);
    target.deleted.push(...source.deleted);
    target.stale.push(...source.stale);
    target.reviewRequired.push(...source.reviewRequired);
    target.skipped.push(...source.skipped);
    target.failed.push(...source.failed);
    target.warnings.push(...source.warnings);
  }
}
