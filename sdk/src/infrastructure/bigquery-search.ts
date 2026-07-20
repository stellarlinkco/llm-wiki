import { randomUUID } from "node:crypto";
import { extractSnippet } from "../application/search.js";
import {
  activateCurrentProjection,
  activeSearchContext,
  readActiveProjection,
} from "../application/search-projection.js";
import { ConfigurationError } from "../domain/errors.js";
import type {
  BundleStore,
  SearchAdapter,
  SearchFilters,
  SearchOptions,
  SearchPublication,
  SearchResult,
} from "../domain/types.js";
import { isBundleCitation } from "../domain/markdown.js";

export interface BigQuerySearchRow {
  bundle_id: string;
  revision: string;
  generation_id: string;
  path: string;
  title: string;
  type: string;
  score?: number;
  snippet?: string;
  tags?: string[];
  source_scope?: string;
  metadata?: Record<string, string | string[]>;
  content?: string;
}

export interface BigQuerySearchClient {
  execute(request: { query: string; params?: Record<string, unknown> }): Promise<void>;
  query(request: { query: string; params?: Record<string, unknown> }): Promise<BigQuerySearchRow[]>;
}

export interface BigQuerySearchAdapterOptions {
  bundleId: string;
  tableFqn: string;
  store: BundleStore;
  client: BigQuerySearchClient;
}

interface ActiveBigQueryGeneration {
  version: 1;
  bundleId: string;
  tableFqn: string;
  revision: string;
  generationId: string;
}

const ACTIVE_GENERATION_PATH = ".llm-wiki/search/bigquery-active.json";
const TABLE_FQN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function searchFilterSql(filters: SearchFilters | undefined): { clauses: string[]; params: Record<string, unknown> } {
  if (filters === undefined) return { clauses: [], params: {} };
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};
  if (filters.type !== undefined) {
    clauses.push("AND type = @filter_type");
    params.filter_type = filters.type;
  }
  if (filters.tags !== undefined) {
    clauses.push(
      "AND (SELECT COUNT(DISTINCT expected) FROM UNNEST(@filter_tags) AS expected WHERE expected IN UNNEST(IFNULL(tags, []))) = ARRAY_LENGTH(ARRAY(SELECT DISTINCT expected FROM UNNEST(@filter_tags) AS expected))",
    );
    params.filter_tags = filters.tags;
  }
  if (filters.sourceScope !== undefined) {
    clauses.push("AND source_scope = @filter_source_scope");
    params.filter_source_scope = filters.sourceScope;
  }
  for (const [index, [key, expected]] of Object.entries(filters.metadata ?? {})
    .sort(([left], [right]) => left.localeCompare(right))
    .entries()) {
    const pathParam = `filter_metadata_path_${String(index)}`;
    const valuesParam = `filter_metadata_values_${String(index)}`;
    clauses.push(
      `AND (SELECT COUNT(DISTINCT expected) FROM UNNEST(@${valuesParam}) AS expected WHERE expected IN UNNEST(ARRAY_CONCAT(IFNULL(JSON_VALUE_ARRAY(metadata, @${pathParam}), []), IF(JSON_VALUE(metadata, @${pathParam}) IS NULL, [], [JSON_VALUE(metadata, @${pathParam})])))) = ARRAY_LENGTH(ARRAY(SELECT DISTINCT expected FROM UNNEST(@${valuesParam}) AS expected))`,
    );
    params[pathParam] = jsonPathForMetadataKey(key);
    params[valuesParam] = Array.isArray(expected) ? expected : [expected];
  }
  return { clauses, params };
}

function jsonPathForMetadataKey(key: string): string {
  return `$.${JSON.stringify(key)}`;
}

export class BigQuerySearchAdapter implements SearchAdapter {
  readonly capabilities = { filters: ["type", "tags", "sourceScope", "metadata"] as const };

  private readonly bundleId: string;
  private readonly tableFqn: string;
  private readonly store: BundleStore;
  private readonly client: BigQuerySearchClient;

  constructor(options: BigQuerySearchAdapterOptions) {
    if (!TABLE_FQN_PATTERN.test(options.tableFqn)) {
      throw new ConfigurationError("BigQuerySearchAdapter requires tableFqn in project.dataset.table format.");
    }
    if (options.bundleId.trim() === "") {
      throw new ConfigurationError("BigQuerySearchAdapter requires a non-empty bundleId namespace.");
    }
    this.bundleId = options.bundleId;
    this.tableFqn = options.tableFqn;
    this.store = options.store;
    this.client = options.client;
  }

  async publish(publication: SearchPublication): Promise<void> {
    const generationId = randomUUID();
    const rows = publication.documents.map((document) => ({
      bundle_id: this.bundleId,
      revision: publication.revision,
      generation_id: generationId,
      path: document.path,
      title: document.title,
      type: document.type,
      tags: document.tags,
      ...(document.sourceScope === undefined ? {} : { source_scope: document.sourceScope }),
      ...(document.metadata === undefined ? {} : { metadata: document.metadata }),
      content: document.content,
    }));
    const insert =
      rows.length === 0
        ? ""
        : `INSERT INTO \`${this.tableFqn}\` (bundle_id, revision, generation_id, path, title, type, tags, source_scope, metadata, content) SELECT bundle_id, revision, generation_id, path, title, type, tags, source_scope, metadata, content FROM UNNEST(@rows);`;
    await this.client.execute({
      query: ["BEGIN TRANSACTION;", insert, "COMMIT TRANSACTION;"].filter(Boolean).join(" "),
      params: {
        bundle_id: this.bundleId,
        revision: publication.revision,
        generation_id: generationId,
        ...(rows.length === 0 ? {} : { rows }),
      },
    });

    const active: ActiveBigQueryGeneration = {
      version: 1,
      bundleId: this.bundleId,
      tableFqn: this.tableFqn,
      revision: publication.revision,
      generationId,
    };
    await activateCurrentProjection(
      this.store,
      ACTIVE_GENERATION_PATH,
      active,
      publication.revision,
      "BigQuery search",
    );
  }

  async activeRevision(): Promise<string | undefined> {
    return (await this.activeGeneration())?.revision;
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const context = await activeSearchContext(this.store, ACTIVE_GENERATION_PATH, query, options);
    if (context === undefined) return [];
    const active = context.active as ActiveBigQueryGeneration;
    if (!this.matchesNamespace(active)) return [];
    const filters = searchFilterSql(options.filters);
    return await this.readableSearchResults(active, context.queryTokens, context.limit, filters);
  }

  private async readableSearchResults(
    active: ActiveBigQueryGeneration,
    queryTokens: string[],
    limit: number,
    filters: { clauses: string[]; params: Record<string, unknown> },
  ): Promise<SearchResult[]> {
    const results: SearchResult[] = [];
    let offset = 0;
    while (results.length < limit) {
      const rows = await this.searchPage(active, queryTokens, limit, offset, filters);
      if (rows.length === 0) break;
      const readable = await this.readableResultsFromPage(rows, active, queryTokens);
      results.push(...readable);
      if (rows.length < limit) break;
      offset += rows.length;
    }
    return results.slice(0, limit);
  }

  private async searchPage(
    active: ActiveBigQueryGeneration,
    queryTokens: string[],
    limit: number,
    offset: number,
    filters: { clauses: string[]; params: Record<string, unknown> },
  ): Promise<BigQuerySearchRow[]> {
    return await this.client.query({
      query: [
        "SELECT bundle_id, revision, generation_id, path, title, type, tags, source_scope, metadata, content,",
        "(SELECT SUM(",
        "4 * IF(STRPOS(LOWER(COALESCE(title, '')), token) > 0, 1, 0) +",
        "3 * IF(EXISTS (SELECT 1 FROM UNNEST(IFNULL(tags, [])) AS tag WHERE STRPOS(LOWER(tag), token) > 0), 1, 0) +",
        "IF(STRPOS(LOWER(COALESCE(content, '')), token) > 0, 1, 0)",
        ") FROM UNNEST(@query_tokens) AS token) AS score",
        `FROM \`${this.tableFqn}\``,
        "WHERE bundle_id = @bundle_id",
        "AND revision = @revision",
        "AND generation_id = @generation_id",
        ...filters.clauses,
        "AND EXISTS (",
        "SELECT 1 FROM UNNEST(@query_tokens) AS token",
        "WHERE STRPOS(LOWER(COALESCE(title, '')), token) > 0",
        "OR STRPOS(LOWER(COALESCE(content, '')), token) > 0",
        "OR EXISTS (SELECT 1 FROM UNNEST(IFNULL(tags, [])) AS tag WHERE STRPOS(LOWER(tag), token) > 0)",
        ")",
        "ORDER BY score DESC, path ASC",
        "LIMIT @limit",
        "OFFSET @offset",
      ].join(" "),
      params: {
        bundle_id: this.bundleId,
        revision: active.revision,
        generation_id: active.generationId,
        query_text: queryTokens.join(" "),
        query_tokens: queryTokens,
        limit,
        offset,
        ...filters.params,
      },
    });
  }

  private async readableResultsFromPage(
    rows: BigQuerySearchRow[],
    active: ActiveBigQueryGeneration,
    queryTokens: string[],
  ): Promise<SearchResult[]> {
    const results: SearchResult[] = [];
    for (const row of rows) {
      const result = await this.toReadableSearchResult(row, active.revision, active.generationId, queryTokens);
      if (result !== undefined) results.push(result);
    }
    return results;
  }

  private async activeGeneration(): Promise<ActiveBigQueryGeneration | undefined> {
    const active = await readActiveProjection<ActiveBigQueryGeneration>(this.store, ACTIVE_GENERATION_PATH);
    return active !== undefined && this.matchesNamespace(active) ? active : undefined;
  }

  private matchesNamespace(active: ActiveBigQueryGeneration): boolean {
    return active.bundleId === this.bundleId && active.tableFqn === this.tableFqn;
  }

  private async toReadableSearchResult(
    row: BigQuerySearchRow,
    activeRevision: string,
    activeGenerationId: string,
    queryTokens: string[],
  ): Promise<SearchResult | undefined> {
    if (!this.matchesActiveRow(row, activeRevision, activeGenerationId) || !(await this.isReadableCitation(row.path))) {
      return undefined;
    }
    return {
      path: row.path,
      title: row.title,
      type: row.type,
      score: row.score ?? 0,
      snippet: row.snippet ?? extractSnippet(row.content ?? "", queryTokens),
      tags: row.tags ?? [],
    };
  }

  private matchesActiveRow(row: BigQuerySearchRow, activeRevision: string, activeGenerationId: string): boolean {
    return (
      row.bundle_id === this.bundleId &&
      row.revision === activeRevision &&
      row.generation_id === activeGenerationId &&
      isBundleCitation(row.path)
    );
  }

  private async isReadableCitation(path: string): Promise<boolean> {
    try {
      return await this.store.exists(path);
    } catch {
      return false;
    }
  }
}
