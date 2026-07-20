import type {
  BundleSnapshot,
  QueryAnswer,
  QueryOptions,
  SearchFilterCapability,
  SearchOptions,
  SearchResult,
} from "../domain/types.js";
import { ConfigurationError, StaleIndexError } from "../domain/errors.js";
import { isBundleCitation } from "../domain/markdown.js";
import { documentAt } from "./bundle-documents.js";
import { filterQueryAnswerText } from "./query-answer.js";
import type { SearchExecution } from "./retrieval.js";

const CONTEXT_SEPARATOR = "\n\n---\n\n";

interface QueryContext {
  content: string;
  paths: Set<string>;
  metadata: QueryAnswer["metadata"]["context"];
}

export function queryContext(search: SearchExecution, budget: QueryOptions["context"]): QueryContext {
  const maxDocuments = positiveBudget(budget?.maxDocuments, 5);
  const maxCharacters = positiveBudget(budget?.maxCharacters, Number.MAX_SAFE_INTEGER);
  const selected = selectContextDocuments(search, maxDocuments, maxCharacters);
  return {
    content: selected.content,
    paths: new Set(selected.sections.map(({ result }) => result.path)),
    metadata: {
      maxDocuments,
      maxCharacters,
      usedCharacters: selected.usedCharacters,
      retained: selected.sections.map(({ result, originalCharacters, content }) => ({
        path: result.path,
        originalCharacters,
        includedCharacters: content.length,
        truncated: content.length < originalCharacters,
      })),
      omitted: selected.omitted,
    },
  };
}

export function requiredFilterCapabilities(filters: NonNullable<SearchOptions["filters"]>): SearchFilterCapability[] {
  return [
    ...(filters.type === undefined ? [] : ["type" as const]),
    ...(filters.tags === undefined ? [] : ["tags" as const]),
    ...(filters.sourceScope === undefined ? [] : ["sourceScope" as const]),
    ...(filters.metadata === undefined ? [] : ["metadata" as const]),
  ];
}

export function queryMessages(question: string, context: string) {
  return [
    {
      role: "system" as const,
      content:
        "Answer questions using only the supplied OKF bundle context. Include citations to bundle-relative paths.",
    },
    { role: "user" as const, content: `Question: ${question}\n\nContext:\n${context}` },
  ];
}

export function queryAnswer(
  question: string,
  options: QueryOptions,
  retrieval: QueryRetrieval,
  context: QueryContext,
  response: { text: string; citations?: string[]; usage?: Record<string, number> },
): QueryAnswer {
  const answer: QueryAnswer = {
    text: filterQueryAnswerText(response.text, context.paths),
    citations:
      response.citations?.filter((citation) => isBundleCitation(citation) && context.paths.has(citation)) ?? [],
    retrieved: retrieval.results,
    metadata: {
      status: retrieval.results.length === 0 ? "no_context" : "answered",
      intents: retrieval.intents,
      candidateCount: retrieval.candidateCount,
      reranked: retrieval.reranked,
      context: context.metadata,
      llmCalls: 1,
      ...(options.runtime?.correlationId === undefined ? {} : { correlationId: options.runtime.correlationId }),
    },
  };
  if (response.usage !== undefined) answer.usage = response.usage;
  return answer;
}

interface QueryRetrieval {
  results: SearchResult[];
  intents: string[];
  candidateCount: number;
  reranked: boolean;
}

function positiveBudget(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ConfigurationError("Query context budgets must be non-negative safe integers.");
  }
  return value;
}

function selectContextDocuments(search: SearchExecution, maxDocuments: number, maxCharacters: number) {
  const sections: { result: SearchResult; content: string; originalCharacters: number }[] = [];
  const omitted: QueryAnswer["metadata"]["context"]["omitted"] = [];
  let serialized = "";
  for (const result of search.results) {
    if (sections.length >= maxDocuments) {
      omitted.push({ path: result.path, reason: "document_limit" });
      continue;
    }
    const original = readSnapshotDocument(search.snapshot, result.path);
    const prefix = sections.length === 0 ? `# ${result.path}\n` : `${CONTEXT_SEPARATOR}# ${result.path}\n`;
    const remaining = maxCharacters - serialized.length - prefix.length;
    if (remaining <= 0) {
      omitted.push({ path: result.path, reason: "content_limit" });
      continue;
    }
    const content = original.slice(0, remaining);
    sections.push({ result, content, originalCharacters: original.length });
    serialized += `${prefix}${content}`;
  }
  return { sections, omitted, content: serialized, usedCharacters: serialized.length };
}

function readSnapshotDocument(snapshot: BundleSnapshot, path: string): string {
  const document = documentAt(snapshot, path);
  if (document === undefined) throw new StaleIndexError(snapshot.revision, undefined);
  return document.content;
}
