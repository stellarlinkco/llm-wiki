import { StaleIndexError } from "../domain/errors.js";
import type {
  BundleSnapshot,
  BundleStore,
  QueryOptions,
  SearchAdapter,
  SearchOptions,
  SearchResult,
} from "../domain/types.js";
import { publishSnapshot } from "./bundle-documents.js";

export interface SearchExecution {
  snapshot: BundleSnapshot;
  results: SearchResult[];
}

interface QueryRetrievalExecution extends SearchExecution {
  intents: string[];
  candidateCount: number;
  reranked: boolean;
}

export async function searchBundle(
  store: BundleStore,
  searchAdapter: SearchAdapter,
  query: string,
  options: SearchOptions,
): Promise<SearchExecution> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snapshot = await store.snapshot();
    await ensureCurrentSearchGeneration(store, searchAdapter, snapshot);
    const latest = await store.snapshot();
    assertCurrentSearchGeneration(latest, await searchAdapter.activeRevision());
    const results = await searchAdapter.search(query, options);
    const afterSearch = await store.snapshot();
    if (afterSearch.revision === latest.revision && !afterSearch.indexPending) return { snapshot: latest, results };
  }
  const current = await store.snapshot();
  throw new StaleIndexError(current.revision, await searchAdapter.activeRevision());
}

export async function retrieveForQuery(
  store: BundleStore,
  searchAdapter: SearchAdapter,
  question: string,
  options: QueryOptions,
): Promise<QueryRetrievalExecution> {
  const plan = retrievalPlan(question, options);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = await retrieveCurrentGeneration(store, searchAdapter, options, plan);
    if (current !== undefined) return current;
  }
  return await staleQueryRetrievalError(store, searchAdapter);
}

interface RetrievalPlan {
  intents: string[];
  candidateLimit: number;
  finalLimit: number;
  reranked: boolean;
}

function retrievalPlan(question: string, options: QueryOptions): RetrievalPlan {
  const intents = queryIntents(question, options.retrieval?.decomposition?.maxIntents);
  const candidateLimit = candidateLimitFor(options);
  validateCandidateLimit(candidateLimit);
  return { intents, candidateLimit, finalLimit: options.limit ?? 5, reranked: options.retrieval?.rerank === true };
}

function candidateLimitFor(options: QueryOptions): number {
  if (options.retrieval === undefined) return options.limit ?? 5;
  return options.retrieval.candidatesPerIntent ?? Math.max((options.limit ?? 5) * 3, 10);
}

async function retrieveCurrentGeneration(
  store: BundleStore,
  searchAdapter: SearchAdapter,
  options: QueryOptions,
  plan: RetrievalPlan,
): Promise<QueryRetrievalExecution | undefined> {
  const snapshot = await store.snapshot();
  await ensureCurrentSearchGeneration(store, searchAdapter, snapshot);
  const latest = await store.snapshot();
  assertCurrentSearchGeneration(latest, await searchAdapter.activeRevision());
  const candidates = await searchIntents(searchAdapter, plan.intents, options, plan.candidateLimit);
  const afterSearch = await store.snapshot();
  if (afterSearch.revision !== latest.revision || afterSearch.indexPending) return undefined;
  const unique = deduplicateCandidates(candidates);
  return {
    snapshot: latest,
    results: selectFinalResults(unique, plan.finalLimit, plan.reranked),
    intents: plan.intents,
    candidateCount: unique.length,
    reranked: plan.reranked,
  };
}

async function staleQueryRetrievalError(store: BundleStore, searchAdapter: SearchAdapter): Promise<never> {
  const current = await store.snapshot();
  throw new StaleIndexError(current.revision, await searchAdapter.activeRevision());
}

async function ensureCurrentSearchGeneration(
  store: BundleStore,
  searchAdapter: SearchAdapter,
  snapshot: BundleSnapshot,
): Promise<void> {
  const activeRevision = await searchAdapter.activeRevision();
  if (activeRevision !== snapshot.revision || snapshot.indexPending) {
    await publishSnapshot(store, searchAdapter, snapshot.revision);
  }
}

function assertCurrentSearchGeneration(snapshot: BundleSnapshot, activeRevision: string | undefined): void {
  if (activeRevision !== snapshot.revision || snapshot.indexPending) {
    throw new StaleIndexError(snapshot.revision, activeRevision);
  }
}

async function searchIntents(
  searchAdapter: SearchAdapter,
  intents: string[],
  options: QueryOptions,
  limit: number,
): Promise<SearchResult[][]> {
  return await Promise.all(
    intents.map(async (intent) => await searchAdapter.search(intent, searchOptions(options, limit))),
  );
}

function searchOptions(options: QueryOptions, limit: number): SearchOptions {
  return { limit, ...(options.filters === undefined ? {} : { filters: options.filters }) };
}

function deduplicateCandidates(candidateLists: SearchResult[][]): RankedCandidate[] {
  const candidates = new Map<string, RankedCandidate>();
  candidateLists.forEach((results, intentIndex) => {
    results.forEach((result, rankIndex) => {
      const existing = candidates.get(result.path);
      const rank = rankIndex + 1;
      if (existing === undefined) {
        candidates.set(result.path, { result, firstIntent: intentIndex, firstRank: rank, ranks: [rank] });
        return;
      }
      existing.ranks.push(rank);
      if (result.score > existing.result.score) existing.result = result;
    });
  });
  return [...candidates.values()];
}

interface RankedCandidate {
  result: SearchResult;
  firstIntent: number;
  firstRank: number;
  ranks: number[];
}

function selectFinalResults(candidates: RankedCandidate[], limit: number, rerank: boolean): SearchResult[] {
  const ordered = rerank ? rerankedCandidates(candidates) : candidates.sort(compareFirstSeenCandidates);
  return ordered.slice(0, limit).map((candidate) => candidate.result);
}

function rerankedCandidates(candidates: RankedCandidate[]): RankedCandidate[] {
  return candidates.sort((left, right) => {
    const scoreDelta = reciprocalRankScore(right) - reciprocalRankScore(left);
    if (scoreDelta !== 0) return scoreDelta;
    const relevanceDelta = right.result.score - left.result.score;
    if (relevanceDelta !== 0) return relevanceDelta;
    return left.result.path.localeCompare(right.result.path);
  });
}

function reciprocalRankScore(candidate: RankedCandidate): number {
  return candidate.ranks.reduce((score, rank) => score + 1 / (60 + rank), 0);
}

function compareFirstSeenCandidates(left: RankedCandidate, right: RankedCandidate): number {
  return (
    left.firstIntent - right.firstIntent ||
    left.firstRank - right.firstRank ||
    left.result.path.localeCompare(right.result.path)
  );
}

function queryIntents(question: string, maxIntents: number | undefined): string[] {
  const limit = maxIntents ?? 3;
  if (!Number.isSafeInteger(limit) || limit <= 0)
    throw new RangeError("Query decomposition maxIntents must be a positive safe integer.");
  if (maxIntents === undefined) return [question];
  const intents = question
    .split(/(?:\s+(?:and|or)\s+)|[?？;；\n]+/i)
    .map((intent) => intent.replace(/\s+/g, " ").trim())
    .filter((intent) => intent !== "");
  return [...new Set(intents)].slice(0, limit);
}

function validateCandidateLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError("Query candidatesPerIntent must be a non-negative safe integer.");
  }
}
