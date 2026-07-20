import { randomUUID } from "node:crypto";
import MiniSearch, { type AsPlainObject, type SearchResult as MiniSearchResult } from "minisearch";
import type {
  BundleStore,
  IndexedDocument,
  SearchAdapter,
  SearchFilters,
  SearchOptions,
  SearchPublication,
  SearchResult,
} from "../domain/types.js";
import { extractSnippet, tokenize } from "../application/search.js";
import { activateCurrentProjection, readActiveProjection } from "../application/search-projection.js";

interface PersistedSearchGeneration {
  version: 1;
  documents: IndexedDocument[];
  miniSearch: AsPlainObject;
}

interface ActiveSearchGeneration {
  version: 1;
  revision: string;
  generationPath: string;
}
interface MiniSearchDocument {
  id: string;
  path: string;
  title: string;
  type: string;
  tags: string;
  content: string;
}

interface LoadedSearchGeneration {
  active: ActiveSearchGeneration;
  documents: IndexedDocument[];
  miniSearch: MiniSearch<MiniSearchDocument>;
}

const ACTIVE_GENERATION_PATH = ".llm-wiki/search/active.json";
const GENERATION_PATH_PREFIX = ".llm-wiki/search/generations/";

const miniSearchOptions = {
  idField: "id",
  fields: ["title", "tags", "content"],
  storeFields: ["path", "title", "type", "content"],
  tokenize,
  processTerm: (term: string) => term,
  searchOptions: {
    boost: { title: 4, tags: 3, content: 1 },
    prefix: true,
    fuzzy: (term: string, _index: number, _terms: string[]) => (term.length > 4 ? 0.1 : false),
  },
};

export class LocalSearchAdapter implements SearchAdapter {
  readonly capabilities = { filters: ["type", "tags", "sourceScope", "metadata"] as const };

  constructor(private readonly store: BundleStore) {}

  async publish(publication: SearchPublication): Promise<void> {
    const generationPath = `${GENERATION_PATH_PREFIX}${randomUUID()}.json`;
    const miniSearch = new MiniSearch<MiniSearchDocument>(miniSearchOptions);
    miniSearch.addAll(publication.documents.map(toMiniSearchDocument));
    const generation: PersistedSearchGeneration = {
      version: 1,
      documents: publication.documents,
      miniSearch: miniSearch.toJSON(),
    };
    await this.store.writeProjection(generationPath, JSON.stringify(generation));

    const active: ActiveSearchGeneration = { version: 1, revision: publication.revision, generationPath };
    await activateCurrentProjection(this.store, ACTIVE_GENERATION_PATH, active, publication.revision, "search");
  }

  async activeRevision(): Promise<string | undefined> {
    return (await this.loadActiveGeneration())?.active.revision;
  }

  async search(query: string, options: SearchOptions = {}): Promise<SearchResult[]> {
    const queryTokens = tokenize(query);
    if (queryTokens.length === 0) return [];
    const generation = await this.loadActiveGeneration();
    if (generation === undefined) return [];
    const documentsByPath = new Map(generation.documents.map((doc) => [doc.path, doc]));
    return generation.miniSearch
      .search(query)
      .flatMap((result) => toSearchResult(result, documentsByPath, queryTokens))
      .filter((result) => matchesFilters(documentsByPath.get(result.path), options.filters))
      .slice(0, options.limit ?? 10);
  }

  private async loadActiveGeneration(): Promise<LoadedSearchGeneration | undefined> {
    try {
      const active = await readActiveProjection<ActiveSearchGeneration>(this.store, ACTIVE_GENERATION_PATH);
      if (!isActiveGeneration(active) || !(await this.store.projectionExists(active.generationPath))) return undefined;
      const payload = JSON.parse(await this.store.readProjection(active.generationPath)) as unknown;
      if (!isPersistedSearchGeneration(payload)) return undefined;
      return {
        active,
        documents: payload.documents,
        miniSearch: MiniSearch.loadJS<MiniSearchDocument>(payload.miniSearch, miniSearchOptions),
      };
    } catch {
      return undefined;
    }
  }
}

function isActiveGeneration(value: unknown): value is ActiveSearchGeneration {
  if (typeof value !== "object" || value === null) return false;
  const active = value as Partial<ActiveSearchGeneration>;
  return active.version === 1 && typeof active.revision === "string" && typeof active.generationPath === "string";
}

function isPersistedSearchGeneration(value: unknown): value is PersistedSearchGeneration {
  if (typeof value !== "object" || value === null) return false;
  const generation = value as Partial<PersistedSearchGeneration>;
  return generation.version === 1 && Array.isArray(generation.documents) && typeof generation.miniSearch === "object";
}

function toSearchResult(
  result: MiniSearchResult,
  documentsByPath: ReadonlyMap<string, IndexedDocument>,
  queryTokens: string[],
): SearchResult[] {
  const path = String(result.path);
  const document = documentsByPath.get(path);
  if (document === undefined) return [];
  return [
    {
      path,
      title: String(result.title),
      type: String(result.type),
      score: result.score,
      snippet: extractSnippet(document.content, queryTokens),
      tags: document.tags,
    },
  ];
}

function matchesFilters(document: IndexedDocument | undefined, filters: SearchFilters | undefined): boolean {
  if (document === undefined || filters === undefined) return document !== undefined;
  if (filters.type !== undefined && document.type !== filters.type) return false;
  if (filters.tags !== undefined && !filters.tags.every((tag) => document.tags.includes(tag))) return false;
  if (filters.sourceScope !== undefined && document.sourceScope !== filters.sourceScope) return false;
  return Object.entries(filters.metadata ?? {}).every(([key, expected]) =>
    metadataMatches(document.metadata?.[key], expected),
  );
}

function metadataMatches(actual: string | string[] | undefined, expected: string | string[]): boolean {
  const expectedValues = Array.isArray(expected) ? expected : [expected];
  const actualValues = actual === undefined ? [] : Array.isArray(actual) ? actual : [actual];
  return expectedValues.every((value) => actualValues.includes(value));
}

function toMiniSearchDocument(doc: IndexedDocument): MiniSearchDocument {
  return {
    id: doc.path,
    path: doc.path,
    title: doc.title,
    type: doc.type,
    tags: doc.tags.join(" "),
    content: doc.content,
  };
}
