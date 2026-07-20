export interface BundleDocument {
  path: string;
  content: string;
}

export interface BundleSnapshot {
  /** Opaque optimistic-concurrency token for the canonical Bundle state. */
  revision: string;
  /** Canonical Markdown documents, sorted by bundle-relative path. */
  documents: BundleDocument[];
  /** True after canonical mutation until its matching search revision is published. */
  indexPending: boolean;
}

export interface BundleAuditEntry {
  operation: ChangeSet["operation"];
  lines: string[];
}

export interface BundleCommit {
  expectedRevision: string;
  writes: BundleDocument[];
  deletes: string[];
  audit?: BundleAuditEntry;
}

export interface BundleCommitResult {
  revision: string;
  indexPending: true;
}

export interface BundleStore {
  /** Logical root identifier. */
  readonly root: string;

  /** Initialize canonical Bundle and adapter-owned projection storage. */
  init(): Promise<void>;

  /** Read one coherent canonical Bundle state. */
  snapshot(): Promise<BundleSnapshot>;

  /** Read a canonical document by path. */
  read(bundleRelPath: string): Promise<string>;

  /** Check one canonical document by path. */
  exists(bundleRelPath: string): Promise<boolean>;

  /** List canonical Markdown paths. */
  listMarkdownPaths(): Promise<string[]>;

  /**
   * Atomically apply canonical writes, deletions, audit entry, and revision advance.
   * Throws RevisionConflictError before visibility when expectedRevision is stale.
   */
  commit(commit: BundleCommit): Promise<BundleCommitResult>;

  /** Mark the committed revision indexed only if it is still current. */
  markIndexPublished(revision: string): Promise<boolean>;

  /** Read an adapter-owned, non-canonical projection artifact. */
  readProjection(path: string): Promise<string>;

  /** Stage an adapter-owned, non-canonical projection artifact. */
  writeProjection(path: string, content: string): Promise<void>;

  /**
   * Atomically replace a projection only while the canonical Bundle remains at
   * expectedRevision. Returns false without changing the projection otherwise.
   */
  activateProjection(path: string, content: string, expectedRevision: string): Promise<boolean>;

  /** Check an adapter-owned, non-canonical projection artifact. */
  projectionExists(path: string): Promise<boolean>;

  /** Export bundle contents to a filesystem directory. Returns copied paths. */
  exportTo(absDestPath: string, includeCache: boolean): Promise<string[]>;
}
export interface KnowledgeBaseDependencies {
  store: BundleStore;
  parser: SourceParser;
  search: SearchAdapter;
  llm?: LLMProvider;
}

export type NodeKnowledgeBaseOptions = {
  parser?: SourceParser;
  search?: SearchAdapter;
  llm?: LLMProvider;
} & ({ root: string; store?: never } | { store: BundleStore; root?: never });

export interface MutationOptions {
  /** Opaque Bundle revision required for this canonical mutation. */
  expectedRevision?: string;
}

export interface IngestOptions extends MutationOptions {
  path: string | ParserSourceInput;
}

export interface IngestManyOptions extends MutationOptions {
  paths: (string | ParserSourceInput)[];
}

export interface SourceObservation {
  /** Stable identity assigned by the caller or connector. */
  identity: string;
  /** Parser input for this observed source. */
  input: string | ParserSourceInput;
  /** Sanitized public resource/provenance. Defaults to the input-derived resource. */
  resource?: string;
  /** ISO-8601 timestamp at which the source was observed. */
  observedAt?: string;
}

export interface SyncSourcesOptions extends MutationOptions {
  /** Caller-owned source namespace to reconcile. */
  scope: string;
  sources: SourceObservation[];
  /** Required before absence in this snapshot can delete an existing source. */
  completeSnapshot: boolean;
}

export interface CrawlOptions {
  sitemapUrl: string;
  limit?: number;
}

export interface RemoveDocumentOptions extends MutationOptions {
  path: string;
}

export interface WriteConceptOptions extends MutationOptions {
  path: string;
  title: string;
  description?: string;
  tags?: string[];
  body: string;
  sourcePaths?: string[];
  frontmatter?: Record<string, unknown>;
  /** Concept type. Defaults to "Concept". Override for domain-specific types. */
  type?: string;
  /**
   * When true and the target already exists, reject the update in ChangeSet.failed
   * if it would drop protected frontmatter for fields omitted from the request,
   * shrink tags to an empty list, drop top-level H1/H2 headings, or drop bundle citations.
   * Explicit frontmatter, title, description, type, tags, and sourcePaths changes are allowed.
   */
  guardedUpdate?: boolean;
}

export interface WriteIndexOptions extends MutationOptions {
  title: string;
  description?: string;
}

export interface LLMRuntimeControls {
  /** Cancels the complete LLM operation, including provider calls. */
  signal?: AbortSignal;
  /** Absolute Unix timestamp in milliseconds after which the request must fail. */
  deadline?: number;
  /** Positive per-request completion budget. */
  maxOutputTokens?: number;
  /** Opaque transient correlation identifier; never persisted in the Bundle. */
  correlationId?: string;
}

export interface SynthesizeOptions extends MutationOptions {
  query: string;
  instructions: string;
  limit?: number;
  /** Custom system prompt. Defaults to generic OKF concept generation prompt. */
  systemPrompt?: string;
  /** JSON schema description injected before the system prompt. */
  outputSchema?: string;
  runtime?: LLMRuntimeControls;
}

export type MaintenanceMode = "init" | "update";

export interface MaintenancePolicy {
  /** Maximum canonical concept changes in one plan. Defaults to 10. */
  maxChanges?: number;
  /** Exact concept paths that maintenance must report as skipped. */
  protectedPaths?: string[];
}

export interface WikiCatalogPolicy {
  title: string;
  description?: string;
  entryPointPath?: string;
}

/** Open structural controls for provider-proposed Wiki organization. */
export interface WikiOrganizationPolicy {
  allowedConceptPrefixes?: string[];
  maxConceptPathDepth?: number;
  maxPages?: number;
  requiredTopics?: string[];
  catalog?: WikiCatalogPolicy;
}

export interface NormalizedWikiOrganizationPolicy {
  allowedConceptPrefixes: string[];
  maxConceptPathDepth: number;
  maxPages: number;
  requiredTopics: string[];
  catalog?: WikiCatalogPolicy;
}

export interface WikiDiscoveryOptions {
  evidencePaths: string[];
  organization?: WikiOrganizationPolicy;
  runtime?: LLMRuntimeControls;
}

export interface WikiBlueprintPage {
  path: string;
  title: string;
  description: string;
  type: string;
  tags: string[];
  evidencePaths: string[];
  reason: string;
}

export interface WikiBlueprintRelationship {
  from: string;
  to: string;
  meaning: string;
  evidencePaths: string[];
}

export interface WikiBlueprintBacklogItem {
  topic: string;
  reason: string;
  evidencePaths: string[];
}

export interface WikiBlueprint {
  version: 1;
  baseRevision: string;
  evidencePaths: string[];
  organization: NormalizedWikiOrganizationPolicy;
  pages: WikiBlueprintPage[];
  relationships: WikiBlueprintRelationship[];
  backlog: WikiBlueprintBacklogItem[];
}

export interface WikiInitDescriptor {
  version: 1;
  blueprintDigest: string;
  blueprintBaseRevision: string;
  evidencePaths: string[];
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

export interface MaintenancePlanOptions {
  mode: MaintenanceMode;
  query: string;
  instructions: string;
  evidencePaths?: string[];
  policy?: MaintenancePolicy;
  blueprint?: WikiBlueprint;
  runtime?: LLMRuntimeControls;
}

export type MaintenanceChangeAction = "create" | "update" | "resolveReview" | "resolveStale" | "skip";

export interface MaintenanceChange {
  action: MaintenanceChangeAction;
  path: string;
  title?: string;
  description?: string;
  type?: string;
  tags?: string[];
  body?: string;
  sourcePaths?: string[];
  frontmatter?: Record<string, unknown>;
  evidencePaths: string[];
  reason: string;
}

export interface MaintenancePlan {
  version: 1;
  baseRevision: string;
  mode: MaintenanceMode;
  query: string;
  policy: Required<MaintenancePolicy>;
  evidencePaths: string[];
  initDescriptor?: WikiInitDescriptor;
  changes: MaintenanceChange[];
}

export interface MaintenanceActionResult {
  action: MaintenanceChangeAction;
  path: string;
  status: "applied" | "skipped" | "rejected";
  code?: string;
  message?: string;
}

export interface MaintenanceResult {
  status: "applied" | "partial" | "no-op" | "rejected";
  baseRevision: string;
  committedRevision?: string;
  currentRevision: string;
  changes: ChangeSet;
  actions: MaintenanceActionResult[];
  validation: ValidationReport;
}

export interface WikiMaintainer {
  discover(options: WikiDiscoveryOptions): Promise<WikiBlueprint>;
  plan(options: MaintenancePlanOptions): Promise<MaintenancePlan>;
  apply(plan: MaintenancePlan): Promise<MaintenanceResult>;
}

export interface SearchFilters {
  type?: string;
  tags?: string[];
  sourceScope?: string;
  metadata?: Record<string, string | string[]>;
}

export type SearchFilterCapability = "type" | "tags" | "sourceScope" | "metadata";

export interface SearchAdapterCapabilities {
  filters: readonly SearchFilterCapability[];
}

export interface QueryContextBudget {
  maxDocuments?: number;
  maxCharacters?: number;
}

export interface QueryRetrievalOptions {
  decomposition?: { maxIntents?: number };
  rerank?: boolean;
  candidatesPerIntent?: number;
}

export interface QueryOptions extends SearchOptions {
  context?: QueryContextBudget;
  runtime?: LLMRuntimeControls;
  retrieval?: QueryRetrievalOptions;
}

export interface SearchOptions {
  limit?: number;
  filters?: SearchFilters;
}

export interface ListConceptOptions {
  type?: string;
}

export interface ListSourceOptions {
  scope?: string;
}

export interface ExportOptions {
  path: string;
  includeCache?: boolean;
}

export interface OkfFrontmatter {
  type: string;
  title?: string;
  description?: string;
  resource?: string;
  tags?: string[];
  timestamp?: string;
  [key: string]: unknown;
}

export interface ConceptDocument {
  path: string;
  frontmatter: OkfFrontmatter;
  body: string;
}

export type EvidenceRelation = "frontmatter_source_paths" | "legacy_sources" | "markdown_citation";

/** A direct canonical source dependency projected from one concept document. */
export interface SourceDependency {
  path: string;
  relations: EvidenceRelation[];
}

export interface ConceptEvidence {
  conceptPath: string;
  sources: SourceDependency[];
}

export interface SourceDependent {
  conceptPath: string;
  relations: EvidenceRelation[];
  stale: boolean;
  reviewRequired: boolean;
}

export interface SourceImpactReport {
  revision: string;
  sources: { path: string; dependents: SourceDependent[] }[];
}

export interface SearchResult {
  path: string;
  title: string;
  type: string;
  score: number;
  snippet: string;
  tags: string[];
}

export interface QueryContextEntry {
  path: string;
  originalCharacters: number;
  includedCharacters: number;
  truncated: boolean;
}

export interface QueryMetadata {
  status: "answered" | "no_context";
  intents: string[];
  candidateCount: number;
  reranked: boolean;
  context: {
    maxDocuments: number;
    maxCharacters: number;
    usedCharacters: number;
    retained: QueryContextEntry[];
    omitted: { path: string; reason: "document_limit" | "content_limit" }[];
  };
  llmCalls: number;
  correlationId?: string;
}

export interface ValidationFinding {
  path: string;
  code: string;
  message: string;
}

export interface WikiEvaluationOptions {
  blueprint?: WikiBlueprint;
  organization?: WikiOrganizationPolicy;
  minimumBodyCharacters?: number;
  detectDuplicateTitles?: boolean;
  excludeOrphanPaths?: string[];
}

export interface WikiQualityFinding {
  severity: "error" | "warning" | "info";
  code: string;
  path?: string;
  message: string;
}

export interface WikiQualityReport {
  revision: string;
  findings: WikiQualityFinding[];
}

export interface ValidationReport {
  valid: boolean;
  errors: ValidationFinding[];
  warnings: ValidationFinding[];
}

export interface StatusReport {
  root: string;
  /** Opaque current Bundle revision for optimistic canonical mutations. */
  revision: string;
  concepts: number;
  sourceDocuments: number;
  documents: number;
  searchIndexExists: boolean;
}

export interface ChangeFailure {
  path: string;
  error: string;
  code?: string;
  source?: { path?: string; url?: string; contentType?: string };
}

export interface ChangeWarning {
  path?: string;
  code: string;
  message: string;
}

export interface ChangeSet {
  operation:
    | "create"
    | "crawl"
    | "ingest"
    | "update"
    | "removeSource"
    | "removeConcept"
    | "syncSources"
    | "writeConcept"
    | "writeIndex"
    | "synthesize"
    | "maintain"
    | "reindex"
    | "validate"
    | "export";
  created: string[];
  updated: string[];
  deleted: string[];
  stale: string[];
  reviewRequired: string[];
  skipped: string[];
  failed: ChangeFailure[];
  warnings: ChangeWarning[];
}

export interface ParsedSource {
  title: string;
  description: string;
  body: string;
  metadata?: Record<string, unknown>;
}

export type SourceKind = "file" | "text" | "buffer" | "url";

export type ParserSourceInput =
  | {
      kind: "file";
      path: string;
      contentType?: string;
      title?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      kind: "text";
      text: string;
      contentType?: string;
      title?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      kind: "buffer";
      buffer: Uint8Array;
      path?: string;
      contentType?: string;
      title?: string;
      metadata?: Record<string, unknown>;
    }
  | {
      kind: "url";
      url: string;
      contentType?: string;
      title?: string;
      metadata?: Record<string, unknown>;
    };

export interface SourceParser {
  parse(input: string | ParserSourceInput): Promise<ParsedSource>;
  read?(input: Extract<ParserSourceInput, { kind: "url" }>): Promise<string>;
}

export interface SearchPublication {
  revision: string;
  documents: IndexedDocument[];
}

export interface SearchAdapter {
  /** Declared filter support. Filtered calls fail when required capabilities are absent. */
  readonly capabilities?: SearchAdapterCapabilities;
  /** Stage a complete index generation and atomically make it active. */
  publish(publication: SearchPublication): Promise<void>;
  /** The revision for the complete, queryable active generation. */
  activeRevision(): Promise<string | undefined>;
  search(query: string, options?: SearchOptions): Promise<SearchResult[]>;
}

export interface LLMStructuredOutput {
  type: "json";
}

export interface LLMMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface LLMRequest {
  messages: LLMMessage[];
  structuredOutput?: LLMStructuredOutput;
  runtime?: LLMRuntimeControls;
}

export interface LLMResponse {
  text: string;
  citations?: string[];
  usage?: Record<string, number>;
  json?: unknown;
}

export interface LLMProvider {
  generate(request: LLMRequest): Promise<LLMResponse>;
}

export interface OpenAIProviderOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  client?: unknown;
}

export interface AnthropicProviderOptions {
  apiKey: string;
  model?: string;
  maxTokens?: number;
  client?: unknown;
}

export interface QueryAnswer {
  text: string;
  citations: string[];
  retrieved: SearchResult[];
  metadata: QueryMetadata;
  usage?: Record<string, number>;
}

export interface ParsedMarkdown {
  frontmatter: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
  frontmatterError?: string;
}

export interface IndexedDocument {
  path: string;
  title: string;
  type: string;
  tags: string[];
  /** Source lifecycle scope when this document originates from a synchronized source. */
  sourceScope?: string;
  /** Caller-provided searchable string metadata copied from canonical frontmatter. */
  metadata?: Record<string, string | string[]>;
  content: string;
  tokens: string[];
}
