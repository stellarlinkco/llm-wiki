import { basename } from "node:path";
import type {
  BundleDocument,
  BundleSnapshot,
  ChangeSet,
  ConceptDocument,
  IndexedDocument,
  SearchAdapter,
  BundleStore,
} from "../domain/types.js";
import { StaleIndexError } from "../domain/errors.js";
import { parseMarkdown, toOkfFrontmatter } from "../domain/markdown.js";
import { titleFromPath } from "../domain/markdown.js";
import { tokenize } from "./search.js";

export function initialIndex(): string {
  return '---\nokf_version: "0.1"\n---\n\n<!-- llm-wiki-sdk:catalog -->\n\n# Knowledge Bundle\n\n- [Sources](sources/) - Ingested source documents.\n- [Concepts](concepts/) - Synthesized concepts.\n- [References](references/) - External references.\n';
}

export async function publishSnapshot(store: BundleStore, search: SearchAdapter, revision: string): Promise<void> {
  const snapshot = await store.snapshot();
  if (snapshot.revision !== revision) throw new StaleIndexError(snapshot.revision, await search.activeRevision());
  await search.publish({ revision, documents: readConcepts(snapshot).map(toIndexedDocument) });
  if (!(await store.markIndexPublished(revision))) throw new StaleIndexError(revision, await search.activeRevision());
}

export function readConcepts(snapshot: BundleSnapshot): ConceptDocument[] {
  return snapshot.documents
    .filter((document) => document.path.endsWith(".md") && !["index.md", "log.md"].includes(basename(document.path)))
    .map((document) => {
      const parsed = parseMarkdown(document.content);
      return { path: document.path, frontmatter: toOkfFrontmatter(parsed.frontmatter), body: parsed.body };
    })
    .filter((document) => typeof document.frontmatter.type === "string" && document.frontmatter.type.trim() !== "")
    .sort((left, right) => left.path.localeCompare(right.path));
}

function toIndexedDocument(document: ConceptDocument): IndexedDocument {
  const metadata = searchableMetadata(document.frontmatter);
  return {
    path: document.path,
    title: document.frontmatter.title ?? titleFromPath(document.path),
    type: document.frontmatter.type,
    tags: document.frontmatter.tags ?? [],
    ...(typeof document.frontmatter.source_scope === "string"
      ? { sourceScope: document.frontmatter.source_scope }
      : {}),
    ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
    content: document.body,
    tokens: tokenize(`${document.frontmatter.title ?? ""} ${document.frontmatter.description ?? ""} ${document.body}`),
  };
}

function searchableMetadata(frontmatter: ConceptDocument["frontmatter"]): Record<string, string | string[]> {
  const reserved = new Set(["type", "title", "description", "resource", "tags", "timestamp", "source_scope"]);
  const metadata: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(frontmatter)) {
    if (reserved.has(key)) continue;
    if (typeof value === "string") metadata[key] = value;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) metadata[key] = value;
  }
  return metadata;
}

export function documentAt(snapshot: BundleSnapshot, path: string): BundleDocument | undefined {
  return snapshot.documents.find((document) => document.path === path);
}

export function hasDocument(snapshot: BundleSnapshot, path: string): boolean {
  return documentAt(snapshot, path) !== undefined;
}

export function documentOutputPath(path: string, directory: "sources" | "concepts"): string | undefined {
  if (
    path.startsWith("/") ||
    path.includes("\\") ||
    path.includes("..") ||
    !path.startsWith(`${directory}/`) ||
    !path.endsWith(".md") ||
    ["index.md", "log.md"].includes(basename(path))
  ) {
    return undefined;
  }
  return path;
}

export function uniqueWrites(writes: BundleDocument[]): BundleDocument[] {
  return [...new Map(writes.map((write) => [write.path, write])).values()];
}

export function changeSetLines(changeSet: ChangeSet): string[] {
  return [
    ...changeSet.created.map((path) => `Created: ${path}`),
    ...changeSet.updated.map((path) => `Updated: ${path}`),
    ...changeSet.deleted.map((path) => `Deleted: ${path}`),
    ...changeSet.stale.map((path) => `Stale: ${path}`),
    ...changeSet.reviewRequired.map((path) => `Review required: ${path}`),
    ...changeSet.failed.map((failure) => `Failed: ${failure.path}`),
  ];
}

export function safeLogValue(value: string): string {
  let safe = "";
  for (const character of value) {
    safe += hasControlCharacter(character) ? " " : character;
  }
  return safe.replace(/\s+/g, " ").trim();
}

export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 31 || code === 127) return true;
  }
  return false;
}
